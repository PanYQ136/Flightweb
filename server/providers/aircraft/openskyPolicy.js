/**
 * OpenSky credit-governor policy: adaptive cache TTL, 429/5xx cooldown state,
 * cold-start/max-stale budgets, upstream spend limiter and response headers.
 */
import { clientNetworkKey, makeCostRateLimiter } from '../common/rate-limit.js';

/** TTL for the OpenSky response cache (ms). */
const OPENSKY_CACHE_MS = 9000;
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
/** Serverless OpenSky relay round-trips need more than the 2.5 s local race budget. */
const OPENSKY_COLD_START_BUDGET_VERCEL_MS = 12_000;

/**
 * Mutable credit-governor state shared by the refresh worker and the route.
 * @type {{ttlMs:number,cooldownUntil:number,cooldownStatus:number,cooldownKey:string}}
 */
export const openSkyPolicyState = {
  /** @type {number} Current adaptive TTL (ms) — starts at the base cache TTL. */
  ttlMs: OPENSKY_CACHE_MS,
  /** @type {number} Epoch-ms before which no upstream fetch is attempted. */
  cooldownUntil: 0,
  cooldownStatus: 429,
  /** Cooldown scope: `*` for rate limits, otherwise the view/cache key. */
  cooldownKey: 'global',
};

export function openSkyColdStartBudgetMs() {
  const raw = Number(process.env.OPENSKY_COLD_START_BUDGET_MS);
  if (Number.isFinite(raw) && raw >= 0) return raw;
  return process.env.VERCEL
    ? OPENSKY_COLD_START_BUDGET_VERCEL_MS
    : OPENSKY_COLD_START_BUDGET_DEFAULT_MS;
}

export function openSkyMaxStaleMs() {
  const raw = Number(process.env.OPENSKY_MAX_STALE_MS);
  return Number.isFinite(raw) && raw >= 60_000 ? raw : OPENSKY_MAX_STALE_MS;
}

/**
 * Picks the cache TTL from the remaining daily credit budget.
 * Client polls every 30 s, so tiers ≤30 s cost the same 480 credits/h; the
 * later tiers stretch the day: >2400 → ~3 h of full freshness, then 30 s
 * (~2.5 h), 90 s (~5 h), 300 s (~8 h) ≈ 18+ h of continuous use per day.
 * @param {number} remaining - X-Rate-Limit-Remaining header value.
 * @returns {number} TTL in ms.
 */
export function openskyAdaptiveTtlMs(remaining) {
  if (!Number.isFinite(remaining)) return OPENSKY_CACHE_MS;
  if (remaining > 2400) return OPENSKY_CACHE_MS;
  if (remaining > 1200) return 30_000;
  if (remaining > 400) return 90_000;
  return 300_000;
}

/** Check and consume one unit of the per-client upstream spend allowance. */
export function claimOpenSkyUpstreamAllowance(req) {
  return !_openskyUpstreamAllow || _openskyUpstreamAllow(clientNetworkKey(req));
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
export function buildOpenSkyHeaders({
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
