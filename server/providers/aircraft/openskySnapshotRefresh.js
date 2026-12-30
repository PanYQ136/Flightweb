/**
 * OpenSky snapshot fetch + single-flight refresh worker.
 */
import {
  coalesceProxyRequest,
  readResponseTextCapped,
} from '../common/http.js';
import {
  OPENSKY_SNAPSHOT_TIMEOUT_MS,
  OPENSKY_TIMEOUT_COOLDOWN_MS,
} from '../common/timeouts.js';
import { getOpenSkyToken, warnOpenSkyBasicRetiredOnce } from './openskyAuth.js';
import {
  OPENSKY_PROXY_HEADER,
  OPENSKY_PROXY_HEADER_VALUE,
  fetchOpenSkyRelay,
  isOpenSkyRelayUrl,
  openSkySnapshotUrl,
  openSkyStatesFetchUrl,
} from './openskyUpstream.js';
import { openskyAdaptiveTtlMs, openSkyPolicyState } from './openskyPolicy.js';
import { openSkySnapshotState } from './openskySnapshotState.js';
import {
  openSkyRateLimitCooldownMs,
  openSkySourceEpochMs,
  OPENSKY_STATES_MAX_RESPONSE_BYTES,
  OPENSKY_STATES_URL,
} from './openskyView.js';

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
      const targetUrl = openSkyStatesFetchUrl(url);
      const relayed = isOpenSkyRelayUrl(targetUrl);
      const requestHeaders = { ...headers };
      if (relayed) {
        requestHeaders[OPENSKY_PROXY_HEADER] = OPENSKY_PROXY_HEADER_VALUE;
      }
      const upstream = relayed
        ? await fetchOpenSkyRelay(targetUrl, {
            headers: requestHeaders,
            signal,
          })
        : await fetch(targetUrl, {
            headers: requestHeaders,
            signal,
          });
      if (upstream.status === 429 || upstream.status >= 500) {
        // Start the cooldown from the headers and drop the rejected body
        // unread, so a stalled or oversized 429 body cannot skip it.
        openSkyPolicyState.cooldownUntil =
          Date.now() +
          (upstream.status === 429
            ? openSkyRateLimitCooldownMs(upstream)
            : 15000);
        openSkyPolicyState.cooldownStatus = upstream.status;
        // A 429 applies to every OpenSky call; a single 5xx only to its view.
        openSkyPolicyState.cooldownKey =
          upstream.status === 429 ? '*' : cacheKey;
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
          openSkyPolicyState.cooldownUntil =
            Date.now() + OPENSKY_TIMEOUT_COOLDOWN_MS;
          openSkyPolicyState.cooldownStatus = 504;
          openSkyPolicyState.cooldownKey = cacheKey;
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

/**
 * Wait for a promise up to budgetMs without cancelling it. The timer is
 * cleared on every outcome and unref'd so a pending race never keeps the
 * process/test runner alive.
 * @template T
 * @param {Promise<T>} promise
 * @param {number} budgetMs
 * @returns {Promise<{type:'ok',value:T}|{type:'timeout'}|{type:'error',error:unknown}>}
 */
export async function raceWithBudget(promise, budgetMs) {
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
 * Single-flight OpenSky snapshot refresh. Extracted so both foreground
 * requests and background stale-while-revalidate refreshes share the same
 * coalescing, adaptive-TTL and cache-writeback path.
 * @param {string} cacheKey
 * @param {{url?:string}|null} view
 * @param {string} requestedMode
 */
export function startOpenSkySnapshotRefresh(cacheKey, view, requestedMode) {
  const refresh = coalesceProxyRequest(
    openSkySnapshotState.inFlight,
    cacheKey,
    async () => {
      const startedAt = Date.now();
      const headers = { Accept: 'application/json' };
      let usedMode = 'anon';
      let reason = 'forced_anonymous';
      const snapshotUrl = openSkySnapshotUrl();
      let upstream;
      let body;

      if (snapshotUrl) {
        // Vercel/Cloudflare cannot reach OpenSky directly; read the global
        // snapshot that the GitHub Actions relay refreshes into D1. Retry once
        // so a transient 503/cold edge does not immediately degrade the page.
        let lastError = null;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            upstream = await fetchOpenSkyRelay(snapshotUrl, {
              headers: { Accept: 'application/json' },
            });
            body = await upstream.text();
            if (!upstream.ok) {
              throw new Error(
                `OpenSky snapshot relay HTTP ${upstream.status}: ${body.slice(0, 120)}`,
              );
            }
            lastError = null;
            break;
          } catch (error) {
            lastError = error;
            upstream = null;
            body = null;
            if (attempt === 0) {
              await new Promise((resolve) => setTimeout(resolve, 300));
            }
          }
        }
        if (lastError) throw lastError;
        usedMode = 'relay-snapshot';
        reason = 'relay_snapshot_ok';
      } else {
        if (requestedMode === 'basic') {
          // OpenSky no longer accepts a Basic header, so sending
          // OPENSKY_USERNAME / OPENSKY_PASSWORD would only fail; ask
          // anonymously and say once what to configure instead.
          warnOpenSkyBasicRetiredOnce();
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
        const direct = await fetchOpenSkyStates(headers, view?.url, cacheKey);
        upstream = direct.upstream;
        body = direct.body;
      }
      const upstreamMs = Date.now() - startedAt;

      const sourceEpochMs = upstream.ok ? openSkySourceEpochMs(body) : null;
      // Refine the reason string to reflect the actual outcome
      if (upstream.ok && !snapshotUrl && reason === 'forced_anonymous') {
        reason = 'anonymous_ok';
      } else if (
        upstream.ok &&
        !snapshotUrl &&
        usedMode === 'oauth' &&
        reason === 'oauth_token'
      ) {
        reason = 'oauth_ok';
      }

      // Only cache successful responses — error responses (401/403/429/5xx)
      // should not be served from cache on subsequent requests
      if (upstream.ok) {
        openSkySnapshotState.cache.put(cacheKey, {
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
        openSkyPolicyState.ttlMs = openskyAdaptiveTtlMs(remaining);
        openSkyPolicyState.cooldownUntil = 0;
        openSkyPolicyState.cooldownKey = 'global';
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
