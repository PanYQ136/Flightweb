/**
 * @module openskyView
 * @description OpenSky bbox quantization, view cache, rate-limit and small HTTP helpers.
 */

import { requiredFiniteQueryNumber } from '../common/query.js';

/**
 * C-8：响应缓存从单槽改为小型 LRU（按视图键）。单槽时代浏览器 bbox 键与
 * server/realtime.js 内部抓取的 global 键互相踢掉对方，两边都永远 MISS。
 * 容量 6 个视图键，Map 插入序淘汰（命中会重插到最新位）；TTL/信用治理逻辑
 * （自适应 TTL、429 冷却、serve-stale）保持不变。
 */
export const OPENSKY_CACHE_MAX_VIEWS = 6;
/**
 * @typedef {{body:string, status:number, at:number,
 *   meta:{requestedMode:string,usedMode:string,reason:string}|null,
 *   sourceEpochMs:number|null}} OpenSkyCacheEntry
 */
/**
 * 小型视图键 LRU。get 命中即刷新最近使用位；put 超容量按 Map 插入序淘汰最旧。
 * @param {number} [maxViews]
 */
export function createOpenSkyViewCache(maxViews = OPENSKY_CACHE_MAX_VIEWS) {
  /** @type {Map<string, OpenSkyCacheEntry>} */
  const map = new Map();
  return {
    /** @param {string} key */
    get(key) {
      const entry = map.get(key);
      if (entry) {
        map.delete(key);
        map.set(key, entry);
      }
      return entry;
    },
    /** @param {string} key @param {OpenSkyCacheEntry} entry */
    put(key, entry) {
      map.delete(key);
      map.set(key, entry);
      while (map.size > maxViews) {
        map.delete(map.keys().next().value);
      }
    },
    /** @param {string} key */
    has(key) {
      return map.has(key);
    },
    get size() {
      return map.size;
    },
  };
}

export const OPENSKY_STATES_URL =
  'https://opensky-network.org/api/states/all?extended=1';
/** states/all?extended=1 measures ~0.8 MB anonymously; bounded, not budgeted. */
export const OPENSKY_STATES_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
/**
 * OpenSky's official bbox query is the fast path for an app viewport. A 30°
 * box around a 25°N/51°E anchor measured 200/1.85 s/223 states on 2026-11-25,
 * while the global body was still incomplete after 65 s. Keep the bbox within
 * 2.5°–15° half-span and use the global request only above 2,000 km camera
 * height (world view), where a bounded regional box would misrepresent coverage.
 */
const OPENSKY_VIEW_MAX_HALF_SPAN_DEG = 15;
const OPENSKY_VIEW_MIN_HALF_SPAN_DEG = 2.5;
const OPENSKY_VIEW_MAX_HEIGHT_M = 2_000_000;
const OPENSKY_VIEW_EARTH_RADIUS_M = 6_371_000;
/**
 * View quantization: the camera anchor snaps to a 0.25° grid (~27 km) and the
 * half-span snaps to a coarse ladder.
 *
 * WHY: the upstream call costs 4 credits against a ~4000/day budget, and the
 * response cache is keyed by the requested bbox. Without quantization the key
 * changes on EVERY camera nudge — the client sends lat/lon with 4 decimals and
 * the camera height with 1 m resolution — so the cache never hits, the
 * adaptive-TTL governor never gets a chance to stretch the TTL, and every
 * camera move spends 4 credits. Quantizing turns "the camera moved a little"
 * into "the same view", which is what the cache and the governor were built
 * for.
 *
 * The half-span ladder rounds UP, so the requested box always still covers the
 * view it has to cover; the anchor grid costs at most half a step, and the
 * box grows by that much to compensate. The result is a bounded key space
 * (a few hundred live keys) instead of an unbounded one.
 */
const OPENSKY_VIEW_ANCHOR_GRID_DEG = 0.25;
const OPENSKY_VIEW_SPAN_LADDER_BASE_DEG = 2.5;
const OPENSKY_VIEW_SPAN_LADDER_RATIO = 1.25;
/**
 * Round a half-span UP to the next rung of the ladder.
 *
 * Rounding up is what keeps the requested box covering the view: a box that
 * came out smaller than the view would silently drop aircraft at the edge.
 * The ladder's worst case is one ratio of over-request (≤25 %).
 *
 * The ladder is CAPPED at the documented maximum half-span. When the anchor
 * grid's half-step pushes the needed span past that cap, the box is capped
 * too: the request then covers the original view everywhere except a sliver
 * of at most half a grid step (0.125°, ~14 km) on one edge — and only in the
 * band where the view already spans a third of the globe (camera above
 * ~214 km). Exceeding the cap instead would ask upstream for a wider box
 * than the bounded-regional contract allows.
 *
 * @param {number} spanDeg - Half-span that must be covered, in degrees.
 * @returns {number} The ladder rung ≥ spanDeg, never above the cap.
 */
function openSkySpanLadderDeg(spanDeg) {
  const base = OPENSKY_VIEW_SPAN_LADDER_BASE_DEG;
  const ratio = OPENSKY_VIEW_SPAN_LADDER_RATIO;
  const max = OPENSKY_VIEW_MAX_HALF_SPAN_DEG;
  if (!(spanDeg > base)) return base;
  if (spanDeg >= max) return max;
  // The epsilon keeps a span that already sits on a rung from being pushed to
  // the next one by floating-point noise in the logarithm.
  const steps = Math.ceil(Math.log(spanDeg / base) / Math.log(ratio) - 1e-9);
  return Math.min(max, Number((base * Math.pow(ratio, steps)).toPrecision(6)));
}
/**
 * Build the bounded OpenSky bbox for a camera view. Returns null when the
 * request has no usable anchor/height or the camera is high enough to need the
 * global snapshot. The bbox URL is the official `states/all` bbox form.
 *
 * The anchor and the half-span are quantized (see the view-quantization
 * constants above) so that the cache key — and therefore the upstream spend —
 * depends on the REGION being viewed, not on the camera's exact position.
 *
 * @param {{latitude:number,longitude:number,height:number}} view
 * @returns {{url:string,key:string,coverage:string}|null}
 */
export function openSkyBboxForView({ latitude, longitude, height }) {
  if (
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude) ||
    !Number.isFinite(height) ||
    latitude < -90 ||
    latitude > 90 ||
    longitude < -180 ||
    longitude > 180 ||
    height < 0 ||
    height > OPENSKY_VIEW_MAX_HEIGHT_M
  ) {
    return null;
  }
  // Distance to the horizon d = sqrt(2Rh); use it as the viewport half-span.
  // The lower bound keeps a city view from issuing a degenerate 1-pixel box.
  const horizonHalfSpanDeg =
    Math.sqrt(2 * OPENSKY_VIEW_EARTH_RADIUS_M * height) / 111_000;
  const halfSpanDeg = Math.min(
    OPENSKY_VIEW_MAX_HALF_SPAN_DEG,
    Math.max(OPENSKY_VIEW_MIN_HALF_SPAN_DEG, horizonHalfSpanDeg),
  );
  // Snap the anchor onto the grid. The anchor moves by at most half a step,
  // so the box grows by that much to keep covering the original view.
  const anchorLat =
    Math.round(latitude / OPENSKY_VIEW_ANCHOR_GRID_DEG) *
    OPENSKY_VIEW_ANCHOR_GRID_DEG;
  const anchorLon =
    Math.round(longitude / OPENSKY_VIEW_ANCHOR_GRID_DEG) *
    OPENSKY_VIEW_ANCHOR_GRID_DEG;
  const quantizedSpanDeg = openSkySpanLadderDeg(
    halfSpanDeg + OPENSKY_VIEW_ANCHOR_GRID_DEG / 2,
  );
  const south = Math.max(-90, anchorLat - quantizedSpanDeg);
  const north = Math.min(90, anchorLat + quantizedSpanDeg);
  const west = Math.max(-180, anchorLon - quantizedSpanDeg);
  const east = Math.min(180, anchorLon + quantizedSpanDeg);
  const bbox = [south, west, north, east].map((v) => Number(v.toFixed(4)));
  const bboxKey = `bbox:${bbox.map((v) => v.toFixed(2)).join(',')}`;
  const url =
    `${OPENSKY_STATES_URL}&lamin=${bbox[0]}&lomin=${bbox[1]}` +
    `&lamax=${bbox[2]}&lomax=${bbox[3]}`;
  return {
    url,
    key: bboxKey,
    coverage: `OpenSky view bbox ${quantizedSpanDeg.toFixed(1)}deg`,
  };
}
/**
 * Resolve the bbox from the incoming view request. `height` is optional for
 * API callers; a missing/oversized height keeps the existing global behavior.
 *
 * @param {import('node:http').IncomingMessage} req
 * @returns {{url:string,key:string,coverage:string}|null}
 */
export function openSkyBboxForRequest(req) {
  const incoming = new URL(req?.url || '', 'http://localhost');
  const anchor = adsbLolFallbackAnchor(req);
  const height = requiredFiniteQueryNumber(incoming.searchParams, 'height');
  if (!anchor || !Number.isFinite(height)) return null;
  return openSkyBboxForView({ ...anchor, height });
}

export function openSkyRateLimitCooldownMs(upstream) {
  // headers.get() gives null when absent, and Number(null) is 0, not NaN.
  const header = upstream.headers.get('x-rate-limit-retry-after-seconds');
  const retryAfterSec =
    header == null || header.trim() === '' ? NaN : Number(header);
  return Math.min(
    Math.max(
      Number.isFinite(retryAfterSec) ? retryAfterSec * 1000 : 120_000,
      30_000,
    ),
    30 * 60_000,
  );
}

export function adsbLolFallbackAnchor(req) {
  const incoming = new URL(req?.url || '', 'http://localhost');
  const latitude = requiredFiniteQueryNumber(incoming.searchParams, 'lat');
  const longitude = requiredFiniteQueryNumber(incoming.searchParams, 'lon');
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90)
    return null;
  if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180)
    return null;
  return { latitude, longitude };
}

export function endBody(req, res, body) {
  // HEAD must carry the same status/headers as GET but no response body.
  res.end(req.method === 'HEAD' ? undefined : body);
}

export function openSkySourceEpochMs(body) {
  try {
    const seconds = Number(JSON.parse(body)?.time);
    return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
  } catch {
    return null;
  }
}

export const OPENSKY_SOURCE_STALE_MS = 120_000;

export function openSkySourceIsStale(sourceEpochMs, now = Date.now()) {
  return (
    Number.isFinite(sourceEpochMs) &&
    now - sourceEpochMs > OPENSKY_SOURCE_STALE_MS
  );
}
