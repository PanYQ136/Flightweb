/**
 * OpenSky Network proxy route (multi-mode auth, response cache, credit
 * governor and regional fallback). Split into auth / policy / snapshot-state /
 * snapshot-refresh modules (R27); public exports are preserved here.
 */
import { FEED_IDS } from '../../../src/state/feedChain.js';
import { admitSameSiteKeyless } from '../common/same-site.js';
import {
  ADSBLOL_POINT_RADIUS_NM,
  fetchAdsbLolPointFallback,
} from './adsbLolRegionalFallback.js';
import { trackedIcaoFromRequest, withTrackedTarget } from './trackedTarget.js';
import {
  OPENSKY_AUTH_MODE_DEFAULT,
  normalizeOpenSkyAuthMode,
} from './openskyAuth.js';
import {
  buildOpenSkyHeaders,
  claimOpenSkyUpstreamAllowance,
  openSkyColdStartBudgetMs,
  openSkyMaxStaleMs,
  openSkyPolicyState,
} from './openskyPolicy.js';
import { openSkySnapshotState } from './openskySnapshotState.js';
import {
  raceWithBudget,
  startOpenSkySnapshotRefresh,
} from './openskySnapshotRefresh.js';
import {
  adsbLolFallbackAnchor,
  endBody,
  openSkyBboxForRequest,
  openSkySourceIsStale,
} from './openskyView.js';
import { openSkySnapshotRelayEnabled } from './openskyUpstream.js';

export { openSkyClientCredentials, getOpenSkyToken } from './openskyAuth.js';
export {
  OPENSKY_CACHE_MAX_VIEWS,
  createOpenSkyViewCache,
  openSkyBboxForView,
  adsbLolFallbackAnchor,
  openSkySourceIsStale,
} from './openskyView.js';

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
        // height keep the existing global snapshot semantics. When serving the
        // cached global snapshot relay, all views share the worldwide key so
        // the page shows the full OpenSky global snapshot (not a 250 nm region).
        const view = openSkySnapshotRelayEnabled()
          ? null
          : openSkyBboxForRequest(req);
        cacheKey = view?.key || 'global';
        res.setHeader(
          'X-Flight-Coverage',
          view?.coverage || 'worldwide upstream snapshot',
        );
        const now = Date.now();
        const inCooldown =
          now < openSkyPolicyState.cooldownUntil &&
          (openSkyPolicyState.cooldownKey === '*' ||
            openSkyPolicyState.cooldownKey === cacheKey);
        // Fresh-enough cache (adaptive TTL) OR a not-too-old cache during a
        // 429 cooldown: serve it without touching upstream. Stale-during-
        // cooldown is deliberate (credit governor): last-good planes beat a
        // dead layer, but the max-stale cap stops hours-old ghost traffic.
        const cached = openSkySnapshotState.cache.get(cacheKey);
        const cacheAgeMs = cached ? now - cached.at : Infinity;
        if (
          cached &&
          (cacheAgeMs < openSkyPolicyState.ttlMs ||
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
          const isStale = cacheAgeMs >= openSkyPolicyState.ttlMs;
          const tracked = await withTrackedTarget(cached.body, trackedIcao);
          res.writeHead(cached.status || 200, {
            ...buildOpenSkyHeaders({
              cacheStatus: isStale ? 'STALE' : 'HIT',
              requestedMode: cachedMeta.requestedMode || requestedMode,
              usedMode: cachedMeta.usedMode || 'unknown',
              reason: isStale
                ? openSkyPolicyState.cooldownStatus === 429
                  ? 'rate_limited_serving_stale'
                  : `upstream_http_${openSkyPolicyState.cooldownStatus}_serving_stale`
                : cachedMeta.reason || 'cached',
              staleSeconds: isStale ? cacheAgeMs / 1000 : undefined,
              retryAfterSeconds: inCooldown
                ? (openSkyPolicyState.cooldownUntil - now) / 1000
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
          if (!openSkySnapshotState.inFlight.has(cacheKey)) {
            const allowed = claimOpenSkyUpstreamAllowance(req);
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
            openSkyPolicyState.cooldownStatus,
            buildOpenSkyHeaders({
              cacheStatus: 'COOLDOWN',
              requestedMode,
              usedMode: 'none',
              reason:
                openSkyPolicyState.cooldownStatus === 429
                  ? 'rate_limited'
                  : `upstream_http_${openSkyPolicyState.cooldownStatus}`,
              retryAfterSeconds:
                (openSkyPolicyState.cooldownUntil - now) / 1000,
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
        const inFlightExisting = openSkySnapshotState.inFlight.get(cacheKey);
        if (!inFlightExisting && !claimOpenSkyUpstreamAllowance(req)) {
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
          const cooldownMs = Math.max(
            0,
            openSkyPolicyState.cooldownUntil - Date.now(),
          );
          // Serve the last-good body instead of the 429 when we have one —
          // the layer keeps rendering (STALE-cued) instead of dying.
          const lastGood = openSkySnapshotState.cache.get(cacheKey);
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

        if (!upstream.ok && !openSkySnapshotState.cache.has(cacheKey)) {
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
        const cachedOnError = openSkySnapshotState.cache.get(cacheKey);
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
