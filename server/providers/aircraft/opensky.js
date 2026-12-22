import fs from 'node:fs';
import os from 'node:os';
import { FEED_IDS } from '../../../src/state/feedChain.js';
import {
  coalesceProxyRequest,
  readResponseJsonCapped,
  readResponseTextCapped,
} from '../common/http.js';
import { clientNetworkKey, makeCostRateLimiter } from '../common/rate-limit.js';
import { admitSameSiteKeyless } from '../common/same-site.js';
import {
  ADSBLOL_POINT_RADIUS_NM,
  fetchAdsbLolPointFallback,
} from './adsbLolRegionalFallback.js';
import { trackedIcaoFromRequest, withTrackedTarget } from './trackedTarget.js';
import {
  OPENSKY_SNAPSHOT_TIMEOUT_MS,
  OPENSKY_TIMEOUT_COOLDOWN_MS,
  OPENSKY_TOKEN_TIMEOUT_MS,
} from '../common/timeouts.js';
/**
 * Per-client cap on upstream-bound requests (cache misses only — a cache hit
 * costs nothing and must not be throttled). The normal client polls every
 * 30 s (2/min) and the realtime socket ticks every 15 s (4/min), so 12/min
 * leaves headroom for a burst while bounding what a client that mints view
 * keys can spend. Set GEV_RATELIMIT_OPENSKY_PER_MIN=0 to disable explicitly.
 */
const OPENSKY_UPSTREAM_PER_MIN = 12;
/**
 * Per-client limiter on upstream-bound requests. Built once, at module load,
 * so its per-client window state persists across requests. `null` means the
 * explicit opt-out (GEV_RATELIMIT_OPENSKY_PER_MIN=0) — the caller then skips
 * the check entirely.
 */
const _openskyUpstreamAllow = makeCostRateLimiter(
  process.env.GEV_RATELIMIT_OPENSKY_PER_MIN,
  OPENSKY_UPSTREAM_PER_MIN,
);
// ---------------------------------------------------------------------------
// OpenSky OAuth2 token + response cache state
// ---------------------------------------------------------------------------
/** @type {string|null} Current OAuth2 bearer token. */
let _openskyToken = null;
/** @type {number} Epoch-ms when the current token expires. */
let _openskyTokenExpiry = 0;
/** @type {Promise<string|null>|null} In-flight token refresh promise (coalesces concurrent callers). */
let _openskyTokenPromise = null;
import {
  adsbLolFallbackAnchor,
  createOpenSkyViewCache,
  endBody,
  openSkyBboxForRequest,
  openSkyRateLimitCooldownMs,
  openSkySourceEpochMs,
  openSkySourceIsStale,
  OPENSKY_STATES_MAX_RESPONSE_BYTES,
  OPENSKY_STATES_URL,
} from './openskyView.js';
export {
  OPENSKY_CACHE_MAX_VIEWS,
  createOpenSkyViewCache,
  openSkyBboxForView,
  adsbLolFallbackAnchor,
  openSkySourceIsStale,
} from './openskyView.js';

/** @type {ReturnType<typeof createOpenSkyViewCache>} */
const _openskyCache = createOpenSkyViewCache();
/** TTL for the OpenSky response cache (ms). */
const OPENSKY_CACHE_MS = 9000;

/**
 * Fetch and read the global snapshot under one lifetime budget, retrying once
 * when the attempt fails. An oversized body is not retried: it would fail
 * again and spend more credits. A second failure throws, which the proxy
 * answers from its stale cache or the regional fallback.
 * @param {Record<string, string>} headers Request headers.
 * @param {string} [url] Global states URL or official OpenSky bbox URL.
 * @param {string} [cacheKey] Cache/view key used to scope non-rate cooldowns.
 * @returns {Promise<{upstream: Response, body: string}>}
 */
async function fetchOpenSkyStates(
  headers,
  url = OPENSKY_STATES_URL,
  cacheKey = 'global',
) {
  for (let attempt = 1; ; attempt++) {
    try {
      const signal = AbortSignal.timeout(OPENSKY_SNAPSHOT_TIMEOUT_MS);
      const upstream = await fetch(url, { headers, signal });
      if (upstream.status === 429 || upstream.status >= 500) {
        // Start the cooldown from the headers and drop the rejected body
        // unread, so a stalled or oversized 429 body cannot skip it.
        _openskyCooldownUntil =
          Date.now() +
          (upstream.status === 429
            ? openSkyRateLimitCooldownMs(upstream)
            : 15000);
        _openskyCooldownStatus = upstream.status;
        // A 429 applies to every OpenSky call; a single 5xx only to its view.
        _openskyCooldownKey = upstream.status === 429 ? '*' : cacheKey;
        void upstream.body?.cancel().catch(() => {});
        return {
          upstream,
          body: JSON.stringify({
            error:
              upstream.status === 429
                ? 'OpenSky rate limited.'
                : 'OpenSky upstream unavailable.',
          }),
        };
      }
      const body = await readResponseTextCapped(
        upstream,
        OPENSKY_STATES_MAX_RESPONSE_BYTES,
        signal,
      );
      return { upstream, body };
    } catch (error) {
      const timedOut = error?.name === 'TimeoutError';
      // A timeout is a slow-body failure, not a transient blip: retrying it
      // only doubles the cold-start wait. Other transport errors may retry once.
      const maxAttempts = process.env.VERCEL || timedOut ? 1 : 2;
      if (attempt >= maxAttempts || error?.code === 'RESPONSE_TOO_LARGE') {
        if (timedOut) {
          // Route subsequent polls around the upstream until the cooldown ends,
          // so one slow cold start does not repeat on every 9 s poll.
          _openskyCooldownUntil = Date.now() + OPENSKY_TIMEOUT_COOLDOWN_MS;
          _openskyCooldownStatus = 504;
          _openskyCooldownKey = cacheKey;
        }
        throw error;
      }
      console.warn(
        '[OpenSky] global snapshot attempt failed, retrying:',
        error?.message || error,
      );
    }
  }
}
// --- OpenSky credit governor (field-test fix 2026-07-06) -------------------
// The global /states/all this proxy fetches costs 4 CREDITS per call against
// OpenSky's ~4000/day authenticated budget — a day with the app open burned
// the whole quota in ~8h and the layer then hard-died until the daily reset
// ("rate limited for 48h" owner report; auth itself was fine). Three levers:
//  1. Adaptive TTL: OpenSky returns X-Rate-Limit-Remaining on success; as the
//     budget thins, the proxy stretches its cache TTL so a full day of
//     continuous use never exhausts it.
//  2. 429 cooldown: honor X-Rate-Limit-Retry-After-Seconds — no upstream
//     attempts until it passes (bounded 30 s … 30 min).
//  3. Serve-stale: while rate-limited/cooling, serve the last-good body (200 +
//     X-OpenSky-Stale) so the layer keeps rendering instead of dying.
/** @type {number} Current adaptive TTL (ms) — starts at the base cache TTL. */
let _openskyTtlMs = OPENSKY_CACHE_MS;
/** @type {number} Epoch-ms before which no upstream fetch is attempted. */
let _openskyCooldownUntil = 0;
let _openskyCooldownStatus = 429;
/** Cooldown scope: `*` for rate limits, otherwise the view/cache key. */
let _openskyCooldownKey = 'global';
const _openskySnapshotInFlight = new Map();
/**
 * Upper bound for serving a cached OpenSky body while revalidating in the
 * background. Beyond this (e.g. a tab left asleep for hours), the snapshot is
 * too old to show as real-time traffic, so the route waits for a fresh fetch
 * or the regional fallback instead.
 */
const OPENSKY_MAX_STALE_MS = 10 * 60_000;
/**
 * Cold-start first-frame budget: when a viewport request has an anchor and no
 * cached snapshot, wait at most this long for OpenSky before racing in the
 * regional fallback. The OpenSky request keeps running and warms the cache.
 * Overridable for tuning/tests.
 */
const OPENSKY_COLD_START_BUDGET_DEFAULT_MS = 2_500;
function openSkyColdStartBudgetMs() {
  const raw = Number(process.env.OPENSKY_COLD_START_BUDGET_MS);
  return Number.isFinite(raw) && raw >= 0
    ? raw
    : OPENSKY_COLD_START_BUDGET_DEFAULT_MS;
}
function openSkyMaxStaleMs() {
  const raw = Number(process.env.OPENSKY_MAX_STALE_MS);
  return Number.isFinite(raw) && raw >= 60_000 ? raw : OPENSKY_MAX_STALE_MS;
}
/**
 * Wait for a promise up to budgetMs without cancelling it. The timer is
 * cleared on every outcome and unref'd so a pending race never keeps the
 * process/test runner alive.
 * @template T
 * @param {Promise<T>} promise
 * @param {number} budgetMs
 * @returns {Promise<{type:'ok',value:T}|{type:'timeout'}|{type:'error',error:unknown}>}
 */
async function raceWithBudget(promise, budgetMs) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ type: 'timeout' }), budgetMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([
      promise.then(
        (value) => ({ type: 'ok', value }),
        (error) => ({ type: 'error', error }),
      ),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}
/**
 * Picks the cache TTL from the remaining daily credit budget.
 * Client polls every 30 s, so tiers ≤30 s cost the same 480 credits/h; the
 * later tiers stretch the day: >2400 → ~3 h of full freshness, then 30 s
 * (~2.5 h), 90 s (~5 h), 300 s (~8 h) ≈ 18+ h of continuous use per day.
 * @param {number} remaining - X-Rate-Limit-Remaining header value.
 * @returns {number} TTL in ms.
 */
function openskyAdaptiveTtlMs(remaining) {
  if (!Number.isFinite(remaining)) return OPENSKY_CACHE_MS;
  if (remaining > 2400) return OPENSKY_CACHE_MS;
  if (remaining > 1200) return 30_000;
  if (remaining > 400) return 90_000;
  return 300_000;
}
/** @type {boolean} Guards duplicate auth-failure warnings in logs. */
let _openskyAuthWarned = false;
/** One warning per process when OPENSKY_CREDENTIALS_FILE cannot be read. */
let _openskyCredentialsFileWarned = false;
/** One warning per process when OPENSKY_AUTH_MODE=basic is requested. */
let _openskyBasicRetiredWarned = false;
/** @type {boolean} Guards duplicate invalid-auth-mode warnings. */
let _openskyAuthModeWarned = false;
/** Default auth mode when OPENSKY_AUTH_MODE env is unset. */
const OPENSKY_AUTH_MODE_DEFAULT = 'oauth';
/** Set of valid OPENSKY_AUTH_MODE values. */
const OPENSKY_AUTH_MODE_SET = new Set(['basic', 'oauth', 'auto', 'anon']);
// D-3：adsb.fi 区域点 URL 统一由 adsbfi.js 导出（默认半径同为 250nm，
// 逐位一致）；超时预算见 common/timeouts.js（E-6）。

/**
 * The OpenSky API client for OAuth: OPENSKY_CLIENT_ID and
 * OPENSKY_CLIENT_SECRET, or else the credentials.json that OpenSky's account
 * page downloads, named by OPENSKY_CREDENTIALS_FILE ("~" is the home
 * directory). The file is read on each token refresh, so a replaced file is
 * picked up without a restart.
 *
 * @param {Record<string, string|undefined>} [env]
 * @param {(path: string) => string} [readFile]
 * @returns {{ clientId: string, clientSecret: string } | null}
 */
export function openSkyClientCredentials(
  env = process.env,
  readFile = (path) => fs.readFileSync(path, 'utf8'),
) {
  const clientId = String(env.OPENSKY_CLIENT_ID || '').trim();
  const clientSecret = String(env.OPENSKY_CLIENT_SECRET || '').trim();
  if (clientId && clientSecret) return { clientId, clientSecret };
  const file = String(env.OPENSKY_CREDENTIALS_FILE || '').trim();
  if (!file) return null;
  const path = file.replace(/^~(?=$|[\\/])/, os.homedir());
  let raw;
  try {
    raw = JSON.parse(readFile(path));
  } catch {
    if (!_openskyCredentialsFileWarned) {
      console.warn(
        '[OpenSky] OPENSKY_CREDENTIALS_FILE could not be read or parsed as JSON.',
      );
      _openskyCredentialsFileWarned = true;
    }
    return null;
  }
  const fileId = String(raw?.clientId ?? raw?.client_id ?? '').trim();
  const fileSecret = String(
    raw?.clientSecret ?? raw?.client_secret ?? '',
  ).trim();
  return fileId && fileSecret
    ? { clientId: fileId, clientSecret: fileSecret }
    : null;
}

/**
 * Obtain a valid OpenSky OAuth2 bearer token, refreshing if needed.
 *
 * Uses the client_credentials grant against the OpenSky Keycloak realm.
 * Concurrent callers share a single in-flight refresh promise so only
 * one token request is issued at a time.
 *
 * @returns {Promise<string|null>} Bearer token string, or null if unavailable.
 */
export async function getOpenSkyToken(options = {}) {
  // P1-5：调用方可传入自己的预算 signal（如 tracks 的 8s 契约），token 往返
  // 不再独立烧 15s；共享刷新 promise 不被单个调用方的 abort 污染。
  const callerSignal = options.signal;
  const withCallerBudget = (job) => {
    if (!callerSignal) return job;
    return new Promise((resolve, reject) => {
      const onAbort = () =>
        reject(callerSignal.reason ?? new Error('token budget aborted'));
      if (callerSignal.aborted) return onAbort();
      callerSignal.addEventListener('abort', onAbort, { once: true });
      job.then(
        (v) => {
          callerSignal.removeEventListener('abort', onAbort);
          resolve(v);
        },
        (e) => {
          callerSignal.removeEventListener('abort', onAbort);
          reject(e);
        },
      );
    });
  };
  const now = Date.now();
  // Return cached token if still valid (with 60 s safety margin)
  if (_openskyToken && now < _openskyTokenExpiry - 60000) return _openskyToken;

  // Coalesce concurrent refresh requests — if a refresh is already in-flight,
  // return the same promise instead of issuing a duplicate token request
  if (_openskyTokenPromise) return withCallerBudget(_openskyTokenPromise);

  const credentials = openSkyClientCredentials();
  if (!credentials) return null;
  const { clientId, clientSecret } = credentials;

  // Wrap the async token fetch in a shared promise stored in _openskyTokenPromise
  const TOKEN_MAX_BYTES = 64 * 1024;
  _openskyTokenPromise = (async () => {
    try {
      const signal = AbortSignal.timeout(OPENSKY_TOKEN_TIMEOUT_MS);
      const res = await fetch(
        'https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          signal,
          body: `grant_type=client_credentials&client_id=${encodeURIComponent(clientId)}&client_secret=${encodeURIComponent(clientSecret)}`,
        },
      );

      let data = null;
      try {
        data = await readResponseJsonCapped(res, TOKEN_MAX_BYTES, signal);
      } catch {
        data = null;
      }

      const accessToken = data?.access_token;
      const expiresIn = Number(data?.expires_in);
      if (!res.ok || !accessToken) {
        if (!_openskyAuthWarned) {
          const detail =
            data?.error_description || data?.error || `HTTP ${res.status}`;
          console.warn('[OpenSky] OAuth client_credentials failed:', detail);
          _openskyAuthWarned = true;
        }
        _openskyToken = null;
        _openskyTokenExpiry = 0;
        return null;
      }

      _openskyToken = accessToken;
      // Default to 1800 s (30 min) if expires_in is missing or non-finite
      _openskyTokenExpiry =
        Date.now() + (Number.isFinite(expiresIn) ? expiresIn : 1800) * 1000;
      console.log(
        '[OpenSky] OAuth token refreshed, expires in',
        Number.isFinite(expiresIn) ? expiresIn : 1800,
        's',
      );
      _openskyAuthWarned = false;
      return _openskyToken;
    } catch (err) {
      if (!_openskyAuthWarned) {
        console.warn(
          '[OpenSky] OAuth token request failed:',
          err?.message || String(err),
        );
        _openskyAuthWarned = true;
      }
      _openskyToken = null;
      _openskyTokenExpiry = 0;
      return null;
    } finally {
      // Clear the shared promise so the next caller can start a fresh refresh
      _openskyTokenPromise = null;
    }
  })();

  return withCallerBudget(_openskyTokenPromise);
}

/**
 * Validate and normalize the OPENSKY_AUTH_MODE env value.
 *
 * @param {string} value - Raw env value (e.g. 'basic', 'oauth', 'auto', 'anon').
 * @returns {string} One of the valid mode strings, or the default ('oauth').
 */
function normalizeOpenSkyAuthMode(value) {
  const raw = String(value || '')
    .trim()
    .toLowerCase();
  if (!raw) return OPENSKY_AUTH_MODE_DEFAULT;
  if (OPENSKY_AUTH_MODE_SET.has(raw)) return raw;
  if (!_openskyAuthModeWarned) {
    console.warn(
      `[OpenSky] Invalid OPENSKY_AUTH_MODE="${raw}", defaulting to "${OPENSKY_AUTH_MODE_DEFAULT}"`,
    );
    _openskyAuthModeWarned = true;
  }
  return OPENSKY_AUTH_MODE_DEFAULT;
}

/**
 * Build standard response headers for OpenSky proxy responses.
 *
 * Includes diagnostic X-OpenSky-* headers so the client can inspect
 * cache hit/miss status and which auth mode was actually used.
 *
 * @param {object} opts
 * @param {string} opts.cacheStatus - 'HIT', 'MISS', or 'STALE'.
 * @param {string} opts.requestedMode - The auth mode the config requested.
 * @param {string} opts.usedMode - The auth mode actually used for the upstream call.
 * @param {string} opts.reason - Human-readable reason string for diagnostics.
 * @param {number} [opts.upstreamMs] - Wall time of the upstream snapshot attempt.
 * @returns {Record<string,string>} Header object.
 */
function buildOpenSkyHeaders({
  cacheStatus,
  requestedMode,
  usedMode,
  reason,
  staleSeconds,
  retryAfterSeconds,
  upstreamMs,
}) {
  const headers = {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'X-OpenSky-Cache': cacheStatus,
    'X-OpenSky-Auth': usedMode,
    'X-OpenSky-Auth-Mode-Requested': requestedMode,
    'X-OpenSky-Auth-Mode-Used': usedMode,
    'X-OpenSky-Auth-Reason': reason,
  };
  // Credit-governor extras (field-test fix 2026-07-06): the client can show a
  // STALE cue / countdown without parsing the body.
  if (Number.isFinite(staleSeconds))
    headers['X-OpenSky-Stale-Seconds'] = String(Math.round(staleSeconds));
  if (Number.isFinite(retryAfterSeconds))
    headers['X-OpenSky-Retry-After-Seconds'] = String(
      Math.round(retryAfterSeconds),
    );
  if (Number.isFinite(upstreamMs)) {
    const rounded = Math.max(0, Math.round(upstreamMs));
    headers['X-OpenSky-Upstream-Ms'] = String(rounded);
    headers['Server-Timing'] = `opensky;dur=${rounded}`;
  }
  return headers;
}

/**
 * Single-flight OpenSky snapshot refresh. Extracted so both foreground
 * requests and background stale-while-revalidate refreshes share the same
 * coalescing, adaptive-TTL and cache-writeback path.
 * @param {string} cacheKey
 * @param {{url?:string}|null} view
 * @param {string} requestedMode
 */
function startOpenSkySnapshotRefresh(cacheKey, view, requestedMode) {
  const refresh = coalesceProxyRequest(
    _openskySnapshotInFlight,
    cacheKey,
    async () => {
      const startedAt = Date.now();
      const headers = { Accept: 'application/json' };
      let usedMode = 'anon';
      let reason = 'forced_anonymous';

      if (requestedMode === 'basic') {
        // OpenSky no longer accepts a Basic header, so sending
        // OPENSKY_USERNAME / OPENSKY_PASSWORD would only fail; ask
        // anonymously and say once what to configure instead.
        if (!_openskyBasicRetiredWarned) {
          console.warn(
            '[OpenSky] OPENSKY_AUTH_MODE=basic: OpenSky retired username/password sign-in on 2026-03-18, so flights load anonymously (rate-limited). Use OAuth client credentials: OPENSKY_CLIENT_ID and OPENSKY_CLIENT_SECRET, or OPENSKY_CREDENTIALS_FILE.',
          );
          _openskyBasicRetiredWarned = true;
        }
        reason = 'basic_retired';
      } else if (requestedMode === 'oauth') {
        const token = await getOpenSkyToken();
        if (token) {
          headers.Authorization = `Bearer ${token}`;
          usedMode = 'oauth';
          reason = 'oauth_token';
        } else {
          reason = 'oauth_invalid_or_missing';
        }
      } else if (requestedMode === 'auto') {
        const token = await getOpenSkyToken();
        if (token) {
          headers.Authorization = `Bearer ${token}`;
          usedMode = 'oauth';
          reason = 'oauth_token';
        } else {
          reason = 'missing_oauth_creds';
        }
      }

      const { upstream, body } = await fetchOpenSkyStates(
        headers,
        view?.url,
        cacheKey,
      );
      const upstreamMs = Date.now() - startedAt;

      const sourceEpochMs = upstream.ok ? openSkySourceEpochMs(body) : null;
      // Refine the reason string to reflect the actual outcome
      if (upstream.ok && reason === 'forced_anonymous') {
        reason = 'anonymous_ok';
      } else if (
        upstream.ok &&
        usedMode === 'oauth' &&
        reason === 'oauth_token'
      ) {
        reason = 'oauth_ok';
      }

      // Only cache successful responses — error responses (401/403/429/5xx)
      // should not be served from cache on subsequent requests
      if (upstream.ok) {
        _openskyCache.put(cacheKey, {
          body,
          status: upstream.status,
          // Age the cache from when the body landed, not from when the
          // request entered the handler: a slow attempt would otherwise be
          // born older than it is, and one that outlives its own TTL would
          // be stored already stale and force the next poll upstream too.
          at: Date.now(),
          sourceEpochMs,
          meta: {
            requestedMode,
            usedMode,
            reason,
            upstreamMs,
          },
        });
        // Credit governor: adapt the cache TTL to the remaining daily
        // budget so a continuously-open app stretches its polls instead of
        // exhausting the quota mid-day. Success also clears any cooldown.
        const remainingRaw = upstream.headers.get('x-rate-limit-remaining');
        // Number(null) === 0 would clamp the TTL to the 300 s tier just
        // because the header was absent; treat missing as unknown instead.
        const remaining =
          remainingRaw == null || remainingRaw === ''
            ? NaN
            : Number(remainingRaw);
        _openskyTtlMs = openskyAdaptiveTtlMs(remaining);
        _openskyCooldownUntil = 0;
        _openskyCooldownKey = 'global';
      }

      return {
        upstream,
        body,
        usedMode,
        reason,
        sourceEpochMs,
        upstreamMs,
      };
    },
  );
  // SWR / cold-start race callers may stop awaiting after a timeout; mark
  // rejections handled so a late timeout never becomes an unhandled rejection.
  refresh.promise.catch(() => {});
  return refresh;
}

async function serveAdsbLolPointFallback(
  req,
  res,
  requestedMode,
  reason,
  { prefer = null, requested = null } = {},
) {
  const requestedFeed =
    requested ||
    (() => {
      try {
        const srcRaw = String(
          new URL(req.url || '/', 'http://localhost').searchParams.get('src') ||
            '',
        ).toLowerCase();
        return FEED_IDS.includes(srcRaw) ? srcRaw : 'opensky';
      } catch {
        return 'opensky';
      }
    })();
  const fallback = await fetchAdsbLolPointFallback(req, prefer);
  if (!fallback) return false;
  // 区域兜底只覆盖 250 nm：被跟踪目标可能在圈外，补一次单机查询再发。
  const tracked = await withTrackedTarget(
    fallback.body,
    trackedIcaoFromRequest(req),
  );
  res.writeHead(200, {
    ...buildOpenSkyHeaders({
      cacheStatus: fallback.cacheStatus,
      requestedMode,
      usedMode: 'adsblol-regional',
      reason,
    }),
    'X-Flight-Source': fallback.source || 'adsb.lol',
    'X-Flight-Requested': requestedFeed,
    'X-Flight-Coverage': `${ADSBLOL_POINT_RADIUS_NM}nm regional fallback`,
    'X-Flight-Count': String(fallback.count),
    'X-Feed-Age-Ms': String(Math.max(0, Date.now() - fallback.cachedAt)),
    ...tracked.headers,
  });
  endBody(req, res, tracked.body);
  return true;
}

/**
 * Vite plugin: OpenSky Network proxy with multi-mode auth and response caching.
 *
 * Supports four auth modes controlled by OPENSKY_AUTH_MODE env:
 *   - 'oauth'  (default) — client_credentials bearer token
 *   - 'basic'  — retired: OpenSky stopped accepting HTTP Basic (username and
 *                password) on 2026-03-18, so this requests anonymously and
 *                warns once
 *   - 'auto'   — try OAuth first, then anon
 *   - 'anon'   — no credentials
 *
 * Successful responses are cached for OPENSKY_CACHE_MS (~9 s). On
 * upstream failure the proxy serves a stale cached response if available, or
 * a bounded 250 nm adsb.lol point snapshot around the current view anchor.
 *
 * @returns {import('vite').Plugin}
 */
export function openSkyProxy() {
  const installMiddleware = (server) => {
    server.middlewares.use('/api/flights', async (req, res, next) => {
      let cacheKey = 'global';
      // ?track=<icao24>：被跟踪的那一架走免费区域直连补数（trackedTarget.js），
      // 主链 TTL 拉到 90/300 s 时它仍然按拍刷新。放在 try 外，兜底分支也要用。
      const trackedIcao = trackedIcaoFromRequest(req);
      try {
        // This mount also matches its /track route, served by its own handler.
        if (new URL(req.url || '/', 'http://localhost').pathname !== '/')
          return next();
        // HEAD is allowed (headers only); everything else is rejected before
        // touching upstream or spending OpenSky credits.
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          req.resume?.();
          res.writeHead(405, {
            'content-type': 'text/plain; charset=utf-8',
            allow: 'GET, HEAD',
            'cache-control': 'no-store',
          });
          res.end('Method Not Allowed');
          return;
        }
        // A foreign web page must not be able to drive the victim's browser
        // into this proxy and spend the account's OpenSky credits. Same-origin
        // app requests, loopback tools and the realtime socket's internal
        // fetch all pass.
        if (admitSameSiteKeyless(req, res)) return;
        // R1：?src=opensky|adsblol|adsbfi 手动选源；非法值回落 opensky。
        const srcRaw = String(
          new URL(req.url || '/', 'http://localhost').searchParams.get('src') ||
            '',
        ).toLowerCase();
        const requested = FEED_IDS.includes(srcRaw) ? srcRaw : 'opensky';
        res.setHeader('X-Feed-Source', 'OpenSky Network');
        res.setHeader('X-Flight-Source', 'opensky');
        res.setHeader('X-Flight-Requested', requested);
        if (requested !== 'opensky') {
          // 所选区域源优先；失败落回 OpenSky 主链（客户端据 requested/actual 标降级）。
          // 失败原因用正交头显式告知前端，避免“选了 adsb.lol 却悄悄返回 OpenSky”。
          const manualAnchor = adsbLolFallbackAnchor(req);
          if (!manualAnchor) {
            res.setHeader(
              'X-Flight-Fallback-Reason',
              `manual_${requested}_missing_bounds`,
            );
          } else if (
            await serveAdsbLolPointFallback(
              req,
              res,
              normalizeOpenSkyAuthMode(process.env.OPENSKY_AUTH_MODE),
              `manual_${requested}`,
              { prefer: requested, requested },
            )
          ) {
            return;
          } else {
            res.setHeader(
              'X-Flight-Fallback-Reason',
              `manual_${requested}_upstream_unavailable`,
            );
          }
        }
        const requestedMode = normalizeOpenSkyAuthMode(
          process.env.OPENSKY_AUTH_MODE,
        );
        // App viewport requests use OpenSky's official bbox; API callers without
        // height keep the existing global snapshot semantics.
        const view = openSkyBboxForRequest(req);
        cacheKey = view?.key || 'global';
        res.setHeader(
          'X-Flight-Coverage',
          view?.coverage || 'worldwide upstream snapshot',
        );
        const now = Date.now();
        const inCooldown =
          now < _openskyCooldownUntil &&
          (_openskyCooldownKey === '*' || _openskyCooldownKey === cacheKey);
        // Fresh-enough cache (adaptive TTL) OR a not-too-old cache during a
        // 429 cooldown: serve it without touching upstream. Stale-during-
        // cooldown is deliberate (credit governor): last-good planes beat a
        // dead layer, but the max-stale cap stops hours-old ghost traffic.
        const cached = _openskyCache.get(cacheKey);
        const cacheAgeMs = cached ? now - cached.at : Infinity;
        if (
          cached &&
          (cacheAgeMs < _openskyTtlMs ||
            (inCooldown && cacheAgeMs < openSkyMaxStaleMs()))
        ) {
          if (
            openSkySourceIsStale(cached.sourceEpochMs, now) &&
            (await serveAdsbLolPointFallback(
              req,
              res,
              requestedMode,
              'opensky_snapshot_stale_regional_fallback',
            ))
          ) {
            return;
          }
          const cachedMeta = cached.meta || {
            requestedMode,
            usedMode: 'unknown',
            reason: 'cached',
          };
          const isStale = cacheAgeMs >= _openskyTtlMs;
          const tracked = await withTrackedTarget(cached.body, trackedIcao);
          res.writeHead(cached.status || 200, {
            ...buildOpenSkyHeaders({
              cacheStatus: isStale ? 'STALE' : 'HIT',
              requestedMode: cachedMeta.requestedMode || requestedMode,
              usedMode: cachedMeta.usedMode || 'unknown',
              reason: isStale
                ? _openskyCooldownStatus === 429
                  ? 'rate_limited_serving_stale'
                  : `upstream_http_${_openskyCooldownStatus}_serving_stale`
                : cachedMeta.reason || 'cached',
              staleSeconds: isStale ? cacheAgeMs / 1000 : undefined,
              retryAfterSeconds: inCooldown
                ? (_openskyCooldownUntil - now) / 1000
                : undefined,
              upstreamMs: cachedMeta.upstreamMs,
            }),
            'X-Feed-Age-Ms': String(Math.max(0, cacheAgeMs)),
            ...tracked.headers,
          });
          endBody(req, res, tracked.body);
          return;
        }
        // Stale-while-revalidate: TTL expired but the snapshot is still within
        // the max-stale window and upstream is not cooling down. Serve the
        // cached body immediately (STALE-cued) and refresh in the background
        // so the first frame never blocks on OpenSky's cold-start latency.
        if (cached && !inCooldown && cacheAgeMs < openSkyMaxStaleMs()) {
          if (!_openskySnapshotInFlight.has(cacheKey)) {
            const allowed =
              !_openskyUpstreamAllow ||
              _openskyUpstreamAllow(clientNetworkKey(req));
            if (allowed) {
              startOpenSkySnapshotRefresh(cacheKey, view, requestedMode);
              res.setHeader('X-OpenSky-Refresh', 'background');
            } else {
              res.setHeader('X-OpenSky-Refresh', 'rate_capped');
            }
          } else {
            res.setHeader('X-OpenSky-Refresh', 'in_flight');
          }
          const cachedMeta = cached.meta || {
            requestedMode,
            usedMode: 'unknown',
            reason: 'cached_stale',
          };
          const tracked = await withTrackedTarget(cached.body, trackedIcao);
          res.writeHead(cached.status || 200, {
            ...buildOpenSkyHeaders({
              cacheStatus: 'STALE',
              requestedMode: cachedMeta.requestedMode || requestedMode,
              usedMode: cachedMeta.usedMode || 'unknown',
              reason: 'stale_while_revalidate',
              staleSeconds: cacheAgeMs / 1000,
              upstreamMs: cachedMeta.upstreamMs,
            }),
            'X-Feed-Age-Ms': String(Math.max(0, cacheAgeMs)),
            ...tracked.headers,
          });
          endBody(req, res, tracked.body);
          return;
        }
        // Cooling down with nothing cached (cold start into a rate limit):
        // synthesize the 429 locally — hammering upstream mid-cooldown can't
        // succeed and just burns goodwill.
        if (inCooldown) {
          if (
            await serveAdsbLolPointFallback(
              req,
              res,
              requestedMode,
              'opensky_cooldown_regional_fallback',
            )
          )
            return;
          res.writeHead(
            _openskyCooldownStatus,
            buildOpenSkyHeaders({
              cacheStatus: 'COOLDOWN',
              requestedMode,
              usedMode: 'none',
              reason:
                _openskyCooldownStatus === 429
                  ? 'rate_limited'
                  : `upstream_http_${_openskyCooldownStatus}`,
              retryAfterSeconds: (_openskyCooldownUntil - now) / 1000,
            }),
          );
          endBody(
            req,
            res,
            JSON.stringify({
              error: 'OpenSky upstream unavailable; proxy cooling down.',
            }),
          );
          return;
        }

        // Spend guard. Only requests that would actually START a new upstream
        // fetch count. A request coalesced onto an already in-flight refresh
        // (background SWR or a parallel tab) must not be charged again, and a
        // cache hit above costs no credit. A client that mints view keys
        // faster than the cap gets the free regional source instead.
        const inFlightExisting = _openskySnapshotInFlight.get(cacheKey);
        if (
          !inFlightExisting &&
          _openskyUpstreamAllow &&
          !_openskyUpstreamAllow(clientNetworkKey(req))
        ) {
          if (
            await serveAdsbLolPointFallback(
              req,
              res,
              requestedMode,
              'opensky_upstream_cap_regional_fallback',
            )
          )
            return;
          res.writeHead(429, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
            'retry-after': '10',
          });
          endBody(
            req,
            res,
            JSON.stringify({
              error: 'OpenSky request rate limit exceeded; retry shortly.',
            }),
          );
          return;
        }

        const refresh = inFlightExisting
          ? { promise: inFlightExisting, shared: true }
          : startOpenSkySnapshotRefresh(cacheKey, view, requestedMode);
        let refreshResult;
        const budgetMs = openSkyColdStartBudgetMs();
        // First-frame budget: only on a cache miss with a regional anchor.
        // The OpenSky promise keeps running and warms the cache if the
        // regional fallback wins the race.
        if (!cached && adsbLolFallbackAnchor(req) && budgetMs > 0) {
          const winner = await raceWithBudget(refresh.promise, budgetMs);
          if (winner.type === 'ok') {
            refreshResult = winner.value;
          } else if (winner.type === 'timeout') {
            if (
              await serveAdsbLolPointFallback(
                req,
                res,
                requestedMode,
                'opensky_cold_start_budget_regional_fallback',
              )
            ) {
              return;
            }
            refreshResult = await refresh.promise;
          } else {
            // Surface the original error through the route catch below.
            refreshResult = await refresh.promise;
          }
        } else {
          refreshResult = await refresh.promise;
        }
        let { upstream, body, usedMode, reason, sourceEpochMs, upstreamMs } =
          refreshResult;
        if (
          upstream.ok &&
          // P2-4：慢请求下 now 是请求开始的旧时刻，判 stale 必须用当前时刻。
          openSkySourceIsStale(sourceEpochMs, Date.now()) &&
          (await serveAdsbLolPointFallback(
            req,
            res,
            requestedMode,
            'opensky_snapshot_stale_regional_fallback',
          ))
        ) {
          return;
        }
        if (upstream.status === 429 || upstream.status >= 500) {
          reason =
            upstream.status === 429
              ? 'rate_limited'
              : `upstream_http_${upstream.status}`;
          // Credit governor: fetchOpenSkyStates already started the cooldown
          // from OpenSky's retry-after — no upstream attempts until then.
          const cooldownMs = Math.max(0, _openskyCooldownUntil - Date.now());
          // Serve the last-good body instead of the 429 when we have one —
          // the layer keeps rendering (STALE-cued) instead of dying.
          const lastGood = _openskyCache.get(cacheKey);
          if (lastGood && lastGood.status === 200) {
            const tracked = await withTrackedTarget(lastGood.body, trackedIcao);
            res.writeHead(200, {
              ...buildOpenSkyHeaders({
                cacheStatus: 'STALE',
                requestedMode,
                usedMode,
                reason: `${reason}_serving_stale`,
                staleSeconds: (now - lastGood.at) / 1000,
                retryAfterSeconds: cooldownMs / 1000,
                upstreamMs: lastGood.meta?.upstreamMs,
              }),
              ...tracked.headers,
            });
            endBody(req, res, tracked.body);
            return;
          }
        }

        if (!upstream.ok && !_openskyCache.has(cacheKey)) {
          const servedFallback = await serveAdsbLolPointFallback(
            req,
            res,
            requestedMode,
            `opensky_http_${upstream.status}_regional_fallback`,
          );
          if (servedFallback) return;
        }

        if (upstream.status === 401 || upstream.status === 403) {
          if (requestedMode === 'oauth' && usedMode !== 'oauth') {
            body = JSON.stringify({
              error:
                'OpenSky auth invalid. OAuth mode requires valid OPENSKY_CLIENT_ID and OPENSKY_CLIENT_SECRET, or OPENSKY_CREDENTIALS_FILE.',
            });
            reason = 'oauth_invalid_or_missing';
          } else if (usedMode === 'oauth') {
            body = JSON.stringify({
              error:
                'OpenSky auth invalid. OAuth client credentials were rejected.',
            });
            reason = 'oauth_invalid_credentials';
          } else if (requestedMode === 'auto') {
            body = JSON.stringify({
              error:
                'OpenSky auth missing. Provide OAuth client credentials: OPENSKY_CLIENT_ID and OPENSKY_CLIENT_SECRET, or OPENSKY_CREDENTIALS_FILE.',
            });
            reason = 'missing_oauth_creds';
          } else {
            body = JSON.stringify({
              error: 'OpenSky auth required.',
            });
            reason = 'auth_required';
          }
        }

        const tracked = await withTrackedTarget(body, trackedIcao);
        res.writeHead(upstream.status, {
          ...buildOpenSkyHeaders({
            cacheStatus: 'MISS',
            requestedMode,
            usedMode,
            reason,
            upstreamMs,
          }),
          ...tracked.headers,
        });
        endBody(req, res, tracked.body);
      } catch (e) {
        console.error('[OpenSky Proxy]', e.message);
        const cachedOnError = _openskyCache.get(cacheKey);
        if (cachedOnError) {
          const cachedMeta = cachedOnError.meta || {
            requestedMode: normalizeOpenSkyAuthMode(
              process.env.OPENSKY_AUTH_MODE,
            ),
            usedMode: 'unknown',
            reason: 'cached_stale',
          };
          const tracked = await withTrackedTarget(
            cachedOnError.body,
            trackedIcao,
          );
          res.writeHead(cachedOnError.status || 200, {
            ...buildOpenSkyHeaders({
              cacheStatus: 'STALE',
              requestedMode:
                cachedMeta.requestedMode || OPENSKY_AUTH_MODE_DEFAULT,
              usedMode: cachedMeta.usedMode || 'unknown',
              reason: cachedMeta.reason || 'cached_stale',
              staleSeconds: (Date.now() - cachedOnError.at) / 1000,
              upstreamMs: cachedMeta.upstreamMs,
            }),
            ...tracked.headers,
          });
          endBody(req, res, tracked.body);
          return;
        }
        const requestedMode = normalizeOpenSkyAuthMode(
          process.env.OPENSKY_AUTH_MODE,
        );
        if (
          await serveAdsbLolPointFallback(
            req,
            res,
            requestedMode,
            'opensky_proxy_error_regional_fallback',
          )
        )
          return;
        res.writeHead(
          502,
          buildOpenSkyHeaders({
            cacheStatus: 'MISS',
            requestedMode,
            usedMode: 'error',
            reason: 'proxy_error',
          }),
        );
        endBody(req, res, JSON.stringify({ error: 'OpenSky proxy error' }));
      }
    });
  };
  return {
    name: 'opensky-proxy',
    configureServer: installMiddleware,
    configurePreviewServer: installMiddleware,
  };
}
