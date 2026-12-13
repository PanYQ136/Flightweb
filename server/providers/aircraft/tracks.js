import { getOpenSkyToken } from './opensky.js';
import { queryLocalTrack } from './history.js';
import { readCappedResponseText, sendJsonText } from '../common/http.js';
import { clientNetworkKey, makeRateLimiter } from '../common/rate-limit.js';
import { admitSameSiteKeyless } from '../common/same-site.js';
import { reportSourceResult } from '../common/source-chain.js';
import { OPENSKY_TRACK_TIMEOUT_MS } from '../common/timeouts.js';

/**
 * Vite plugin: aircraft track-history backfill proxies (PRD WS-F F1/F2).
 *
 * /api/flights/track?icao24=<hex6> — primary OpenSky GET /tracks/all
 *   (experimental; own credit bucket, 4 credits per call on the free tier).
 *   OAuth via the shared coalesced token. 60s per-icao cache.
 *
 *   Fallback chain when the primary is unavailable or returns no path:
 *     1. last good OpenSky body kept in memory (up to 2h, 200 aircraft);
 *     2. local 30-day SQLite archive via history.queryLocalTrack().
 *   This keeps follow-mode backfill usable during an OpenSky 429/502 while the
 *   client contract stays identical: a 200 response with `path` rows.
 *
 * /api/military/track?hex=<hex> — compatibility refusal for the retired,
 *   undocumented ADSB.lol trace route. The standalone military source uses
 *   locally accumulated trails; provider-supplied history remains optional.
 */

/**
 * Keep only the last continuous flight segment. The local archive can contain
 * several flights by the same airframe within the queried window; stitching
 * them together would draw a straight line through the ground stop.
 *
 * @param {any[]} path
 * @param {number} [maxGapSec]
 * @returns {any[]}
 */
export function lastContinuousTrack(path, maxGapSec = 1800) {
  if (!Array.isArray(path) || path.length < 2) return [];
  let start = 0;
  // A 30-minute rule is right for a ground stop, wrong for an oceanic/ polar
  // ADS-B hole: cruise fixes routinely go 35-90 minutes without a receiver.
  // Keep the current flight when both ends are high and airborne; a gap over
  // two hours (or any low-altitude/ground end) still starts a new segment.
  const HARD_GAP_SEC = Math.max(maxGapSec, 7200);
  const CRUISE_GAP_ALT_M = 1500;
  for (let i = 1; i < path.length; i++) {
    const previous = Number(path[i - 1]?.[0]);
    const current = Number(path[i]?.[0]);
    if (!Number.isFinite(previous) || !Number.isFinite(current)) continue;
    const gap = current - previous;
    if (gap <= maxGapSec) continue;
    const prevAlt = Number(path[i - 1]?.[3]);
    const currAlt = Number(path[i]?.[3]);
    const prevGround = Boolean(path[i - 1]?.[5]);
    const currGround = Boolean(path[i]?.[5]);
    const bothHighCruise =
      Number.isFinite(prevAlt) &&
      Number.isFinite(currAlt) &&
      prevAlt >= CRUISE_GAP_ALT_M &&
      currAlt >= CRUISE_GAP_ALT_M &&
      !prevGround &&
      !currGround;
    if (gap > HARD_GAP_SEC || !bothHighCruise) {
      start = i;
    }
  }
  return path.slice(start);
}

/**
 * @param {string} icao24
 * @param {{path?:any[]}} local
 * @returns {object|null}
 */
function localTrackBody(icao24, local) {
  const path = lastContinuousTrack(local?.path);
  if (path.length < 2) return null;
  return {
    icao24,
    startTime: path[0][0],
    endTime: path[path.length - 1][0],
    callsign: null,
    path,
    source: 'local-sqlite',
  };
}

export function trackBackfillProxies({
  fetchImpl = globalThis.fetch,
  tokenProvider = getOpenSkyToken,
  trackTimeoutMs = OPENSKY_TRACK_TIMEOUT_MS,
  localTrackProvider = queryLocalTrack,
  localTrackHours = 720,
  localTrackTimeoutMs = 4_000,
} = {}) {
  const TRACK_CACHE_MS = 60000;
  const TRACK_CACHE_MAX = 200;
  const RESPONSE_CAP_BYTES = 5 * 1024 * 1024;
  const LAST_GOOD_TTL_MS = 2 * 3600_000;
  const LAST_GOOD_MAX = 200;
  /**
   * Requests/min/client for /api/flights/track. Every cache miss spends 4 of
   * OpenSky's ~4,000 daily credits and the cache key is the aircraft, so a
   * caller walking the 24-bit hex space costs 4 credits per call and nothing
   * else in the app throttles it. Sized from use: selecting aircraft back to
   * back peaks below 10/min, and the 60 s per-icao cache absorbs repeats.
   */
  const TRACK_RATE_PER_MIN = 30;
  const allow = makeRateLimiter({
    windowMs: 60_000,
    max: TRACK_RATE_PER_MIN,
    globalMax: TRACK_RATE_PER_MIN * 4,
  });
  /**
   * Cooldown after an upstream 429, shared by the whole process. A rate limit
   * applies to the credential, not to the one icao24 that tripped it, so without
   * a global pause a client enumerating hexes keeps paying 4 credits per
   * rejection and keeps the limit in force for everyone (the credit-governor
   * failure documented in opensky.js). Bounded so a far-off Retry-After cannot
   * disable backfill until a restart.
   */
  const COOLDOWN_DEFAULT_MS = 60_000;
  const COOLDOWN_MAX_MS = 15 * 60_000;
  let cooldownUntil = 0;
  /** @type {Map<string, {at:number,status:number,body:string,source?:string,fallback?:string}>} */
  const cache = new Map();
  /** @type {Map<string, {at:number,body:string}>} */
  const lastGoodTracks = new Map();
  /** @type {Map<string, { promise: Promise<{ ok: boolean, status: number, headers: Headers, tooLarge: boolean, text: string }>, waiters: Set<symbol>, upstreamAbort: AbortController, timeoutSignal: AbortSignal, reported: boolean }>} */
  const sharedFetches = new Map();

  /**
   * Cooldown length requested by an upstream 429, clamped to the bounds above.
   * @param {Response} upstream
   * @returns {number}
   */
  function upstreamCooldownMs(upstream) {
    const header = upstream.headers.get('x-rate-limit-retry-after-seconds');
    const seconds = Number(header ?? upstream.headers.get('retry-after'));
    const requested =
      Number.isFinite(seconds) && seconds > 0
        ? seconds * 1000
        : COOLDOWN_DEFAULT_MS;
    return Math.min(Math.max(requested, 30_000), COOLDOWN_MAX_MS);
  }

  function cachePut(key, entry) {
    cache.set(key, entry);
    if (cache.size > TRACK_CACHE_MAX) {
      const oldest = [...cache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) cache.delete(oldest[0]);
    }
  }

  function rememberLastGood(icao24, body) {
    lastGoodTracks.set(icao24, { at: Date.now(), body });
    if (lastGoodTracks.size > LAST_GOOD_MAX) {
      const oldest = [...lastGoodTracks.entries()].sort(
        (a, b) => a[1].at - b[1].at,
      )[0];
      if (oldest) lastGoodTracks.delete(oldest[0]);
    }
  }

  function sendCached(res, cached) {
    sendJsonText(res, cached.status, cached.body, {
      'X-Track-Source': cached.source,
      'X-Track-Fallback': cached.fallback,
    });
  }

  function methodAllowed(req, res) {
    const method = req.method || 'GET';
    if (method === 'GET' || method === 'HEAD') return true;
    res.writeHead(405, {
      Allow: 'GET, HEAD',
      'Cache-Control': 'no-store',
      'Content-Type': 'text/plain; charset=utf-8',
    });
    res.end('Method Not Allowed');
    return false;
  }

  /** Serve the most recent successful OpenSky body for this aircraft. */
  function serveLastGoodTrack(res, icao24, reason) {
    const good = lastGoodTracks.get(icao24);
    if (!good || Date.now() - good.at > LAST_GOOD_TTL_MS) return false;
    sendJsonText(res, 200, good.body, {
      'X-Track-Source': 'opensky-cache',
      'X-Track-Fallback': reason,
      'X-Track-Cache-Age': Math.round((Date.now() - good.at) / 1000),
    });
    return true;
  }

  /** Serve the local SQLite archive, trimmed to its last continuous segment. */
  async function serveLocalTrack(res, icao24, reason, cacheKey) {
    const started = Date.now();
    try {
      const local = await localTrackProvider(icao24, {
        hours: localTrackHours,
        timeoutMs: localTrackTimeoutMs,
      });
      const body = localTrackBody(icao24, local);
      if (!body) {
        // Reachable but no row for this airframe in the archive window.
        reportSourceResult('track', 'local-sqlite', {
          ok: true,
          ms: Date.now() - started,
        });
        return false;
      }
      const serialized = JSON.stringify(body);
      reportSourceResult('track', 'local-sqlite', {
        ok: true,
        ms: Date.now() - started,
      });
      cachePut(cacheKey, {
        at: Date.now(),
        status: 200,
        body: serialized,
        source: 'local-sqlite',
        fallback: reason,
      });
      sendJsonText(res, 200, serialized, {
        'X-Track-Source': 'local-sqlite',
        'X-Track-Fallback': reason,
      });
      return true;
    } catch (error) {
      reportSourceResult('track', 'local-sqlite', {
        ok: false,
        error: error?.message || error,
        ms: Date.now() - started,
      });
      return false;
    }
  }

  async function serveTrackFallback(res, icao24, reason, cacheKey) {
    if (serveLastGoodTrack(res, icao24, reason)) return true;
    return serveLocalTrack(res, icao24, reason, cacheKey);
  }

  function combineSignals(a, b) {
    if (!a) return b;
    if (!b) return a;
    if (typeof AbortSignal.any === 'function') return AbortSignal.any([a, b]);
    const controller = new AbortController();
    if (a.aborted) {
      controller.abort(a.reason);
    } else if (b.aborted) {
      controller.abort(b.reason);
    } else {
      const onA = () => {
        b.removeEventListener('abort', onB);
        controller.abort(a.reason);
      };
      const onB = () => {
        a.removeEventListener('abort', onA);
        controller.abort(b.reason);
      };
      a.addEventListener('abort', onA, { once: true });
      b.addEventListener('abort', onB, { once: true });
    }
    return controller.signal;
  }

  function watchClientDisconnect(res) {
    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) {
        controller.abort(new DOMException('Client disconnected', 'AbortError'));
      }
    };
    res.on?.('close', onClose);
    const cleanup = () => {
      if (typeof res.off === 'function') res.off('close', onClose);
      else res.removeListener?.('close', onClose);
    };
    return { signal: controller.signal, cleanup };
  }

  function raceWithAbort(promise, signal) {
    if (!signal) return promise;
    if (signal.aborted) {
      return Promise.reject(
        signal.reason ?? new DOMException('Client disconnected', 'AbortError'),
      );
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        reject(
          signal.reason ??
            new DOMException('Client disconnected', 'AbortError'),
        );
      };
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (val) => {
          signal.removeEventListener('abort', onAbort);
          resolve(val);
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
  }

  async function proxyJson(
    res,
    key,
    icao24,
    upstreamUrl,
    headers = {},
    clientSignal,
    deadlineSignal = null,
  ) {
    const cached = cache.get(key);
    if (cached && Date.now() - cached.at < TRACK_CACHE_MS) {
      sendCached(res, cached);
      return;
    }
    const cooling = cooldownUntil - Date.now();
    if (cooling > 0) {
      // Answer locally instead of spending another 4 credits on a call the
      // upstream is already refusing; fall back to the local archive if the
      // process has not seen a good OpenSky body yet.
      if (await serveTrackFallback(res, icao24, 'cooldown', key)) return;
      sendJsonText(
        res,
        429,
        JSON.stringify({
          error: 'OpenSky rate limited; track backfill cooling down',
          code: 'upstream_cooldown',
        }),
        { 'Retry-After': Math.ceil(cooling / 1000) },
      );
      return;
    }

    const started = Date.now();
    let upstream;
    let entry = sharedFetches.get(key);
    if (
      entry &&
      (entry.upstreamAbort.signal.aborted || entry.timeoutSignal.aborted)
    ) {
      sharedFetches.delete(key);
      entry = null;
    }
    if (!entry) {
      const upstreamAbort = new AbortController();
      // P1-5：与 token 往返共享同一个绝对截止时间；deadlineSignal 在 token
      // 请求前创建，避免 token 耗时把上游预算悄悄拉长。
      const timeoutSignal =
        deadlineSignal ?? AbortSignal.timeout(trackTimeoutMs);
      const sharedSignal = combineSignals(timeoutSignal, upstreamAbort.signal);
      const waiters = new Set();
      const entryRef = {
        promise: null,
        waiters,
        upstreamAbort,
        timeoutSignal,
        reported: false,
      };
      entryRef.promise = (async () => {
        const response = await fetchImpl(upstreamUrl, {
          headers,
          signal: sharedSignal,
        });
        const { tooLarge, text } = await readCappedResponseText(
          response,
          RESPONSE_CAP_BYTES,
          sharedSignal,
        );
        return {
          ok: Boolean(response.ok),
          status: response.status,
          headers: response.headers,
          tooLarge: Boolean(tooLarge),
          text,
        };
      })().finally(() => {
        if (sharedFetches.get(key) === entryRef) sharedFetches.delete(key);
      });
      entryRef.promise.catch(() => {});
      entry = entryRef;
      sharedFetches.set(key, entry);
    }
    const waiterToken = Symbol('track-waiter');
    entry.waiters.add(waiterToken);
    const onClientAbort = () => {
      entry.waiters.delete(waiterToken);
      if (entry.waiters.size === 0) {
        if (sharedFetches.get(key) === entry) sharedFetches.delete(key);
        entry.upstreamAbort.abort(
          clientSignal?.reason ??
            new DOMException('Client disconnected', 'AbortError'),
        );
      }
    };
    if (clientSignal?.aborted) onClientAbort();
    else
      clientSignal?.addEventListener?.('abort', onClientAbort, { once: true });

    try {
      upstream = await raceWithAbort(entry.promise, clientSignal);
    } catch (error) {
      if (clientSignal?.aborted) return;
      if (!entry.reported) {
        entry.reported = true;
        reportSourceResult('track', 'opensky', {
          ok: false,
          error:
            error?.name === 'TimeoutError'
              ? 'timeout'
              : error?.message || error,
          ms: Date.now() - started,
        });
      }
      if (await serveTrackFallback(res, icao24, 'network_error', key)) return;
      sendJsonText(
        res,
        502,
        JSON.stringify({ error: 'OpenSky track fetch failed' }),
      );
      return;
    } finally {
      clientSignal?.removeEventListener?.('abort', onClientAbort);
      entry.waiters.delete(waiterToken);
    }

    if (clientSignal?.aborted) return;
    if (upstream.status === 429) {
      cooldownUntil = Date.now() + upstreamCooldownMs(upstream);
    }
    const { tooLarge, text } = upstream;
    const elapsed = Date.now() - started;

    if (tooLarge) {
      if (!entry.reported) {
        entry.reported = true;
        reportSourceResult('track', 'opensky', {
          ok: false,
          error: 'response too large',
          ms: elapsed,
        });
      }
      if (await serveTrackFallback(res, icao24, 'response_too_large', key))
        return;
      sendJsonText(
        res,
        502,
        JSON.stringify({ error: 'Upstream track response too large' }),
      );
      return;
    }

    if (!upstream.ok) {
      // 404 is a normal “no current track”, not an outage; 4xx client errors
      // are also not worth cooling the source down. 429/5xx are.
      const reachable =
        upstream.status === 404 ||
        (upstream.status >= 400 &&
          upstream.status < 500 &&
          upstream.status !== 429);
      if (!entry.reported) {
        entry.reported = true;
        reportSourceResult('track', 'opensky', {
          ok: reachable,
          error: reachable ? null : `HTTP ${upstream.status}`,
          ms: elapsed,
          cooldownMs:
            upstream.status === 429 ? upstreamCooldownMs(upstream) : undefined,
        });
      }
      if (await serveTrackFallback(res, icao24, `http_${upstream.status}`, key))
        return;
      sendJsonText(
        res,
        upstream.status === 429
          ? 429
          : upstream.status >= 500
            ? 502
            : upstream.status,
        JSON.stringify({ error: `Track source HTTP ${upstream.status}` }),
        upstream.status === 429
          ? {
              'Retry-After': Math.max(
                1,
                Math.ceil((cooldownUntil - Date.now()) / 1000),
              ),
            }
          : {},
      );
      return;
    }

    let payload = null;
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
    const path = Array.isArray(payload?.path) ? payload.path : [];
    if (path.length < 2) {
      // OpenSky answered successfully but has not accumulated a usable track
      // yet (or reports an empty current flight). Prefer a remembered body or
      // the local archive rather than forcing the client to restart its trail.
      if (!entry.reported) {
        entry.reported = true;
        reportSourceResult('track', 'opensky', { ok: true, ms: elapsed });
      }
      if (await serveTrackFallback(res, icao24, 'empty_path', key)) return;
      sendJsonText(res, 200, text, { 'X-Track-Source': 'opensky' });
      return;
    }

    if (!entry.reported) {
      entry.reported = true;
      reportSourceResult('track', 'opensky', { ok: true, ms: elapsed });
      rememberLastGood(icao24, text);
      cachePut(key, {
        at: Date.now(),
        status: 200,
        body: text,
        source: 'opensky',
      });
    }
    sendJsonText(res, 200, text, { 'X-Track-Source': 'opensky' });
  }

  function install(middlewares) {
    middlewares.use('/api/flights/track', async (req, res) => {
      try {
        res.requestMethod = req.method || 'GET';
        if (!methodAllowed(req, res)) return;
        if (admitSameSiteKeyless(req, res)) return;
        const incoming = new URL(req.url || '', 'http://localhost');
        const icao24 = String(incoming.searchParams.get('icao24') || '')
          .trim()
          .toLowerCase();
        if (!/^[0-9a-f]{6}$/.test(icao24)) {
          sendJsonText(
            res,
            400,
            JSON.stringify({ error: 'icao24 must be a 6-char hex string' }),
          );
          return;
        }
        // Throttle before the token round-trip and the 4-credit upstream call;
        // the icao24 check above stays first because it is free and rejects the
        // malformed traffic that dominates a scan.
        if (!allow(clientNetworkKey(req))) {
          sendJsonText(
            res,
            429,
            JSON.stringify({ error: 'Rate limit exceeded' }),
            {
              'Retry-After': 10,
            },
          );
          return;
        }
        // P1-5：token + 上游共用一个 8s 预算，并与客户端断开联动，放弃后不再烧信用。
        const disconnect = watchClientDisconnect(res);
        try {
          const deadline = AbortSignal.timeout(trackTimeoutMs);
          const budget = combineSignals(deadline, disconnect.signal);
          let token = null;
          try {
            token = await tokenProvider({ signal: budget });
          } catch (error) {
            if (disconnect.signal.aborted) return;
            // OAuth 端点失败也属于主源不可用：先用 last-good / 本地库兜底，
            // 不要因为拿不到 token 就把整条航迹链断掉。
            reportSourceResult('track', 'opensky', {
              ok: false,
              error: `token ${error?.name === 'TimeoutError' ? 'timeout' : error?.message || error}`,
              ms: 0,
            });
            if (
              await serveTrackFallback(
                res,
                icao24,
                'token_error',
                `osky:${icao24}`,
              )
            )
              return;
            throw error;
          }
          if (disconnect.signal.aborted) return;
          await proxyJson(
            res,
            `osky:${icao24}`,
            icao24,
            `https://opensky-network.org/api/tracks/all?icao24=${icao24}&time=0`,
            token ? { Authorization: `Bearer ${token}` } : {},
            disconnect.signal,
            deadline,
          );
        } finally {
          disconnect.cleanup();
        }
      } catch (error) {
        if (res.writableEnded) return;
        sendJsonText(
          res,
          502,
          JSON.stringify({ error: 'OpenSky track fetch failed' }),
        );
      }
    });

    middlewares.use('/api/military/track', async (req, res) => {
      try {
        res.requestMethod = req.method || 'GET';
        if (!methodAllowed(req, res)) return;
        if (admitSameSiteKeyless(req, res)) return;
        const incoming = new URL(req.url || '', 'http://localhost');
        const hex = String(incoming.searchParams.get('hex') || '')
          .trim()
          .toLowerCase();
        if (!/^[0-9a-f~]{6,7}$/.test(hex)) {
          sendJsonText(
            res,
            400,
            JSON.stringify({ error: 'hex must be a 6-7 char hex string' }),
          );
          return;
        }
        sendJsonText(
          res,
          503,
          JSON.stringify({
            error:
              'Military history unavailable; locally accumulated trails remain available',
            code: 'history_unavailable',
          }),
          { 'Retry-After': 1800 },
        );
      } catch (error) {
        sendJsonText(
          res,
          502,
          JSON.stringify({ error: 'adsb.lol trace fetch failed' }),
        );
      }
    });
  }

  return {
    name: 'track-backfill-proxies',
    configureServer(server) {
      install(server.middlewares);
    },
    configurePreviewServer(server) {
      install(server.middlewares);
    },
  };
}
