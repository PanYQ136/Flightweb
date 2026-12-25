/**
 * Live cloud mosaic tiles — NOAA nowCOAST GMGSI (WMS, keyless).
 *
 * Upstream:
 *   https://nowcoast.noaa.gov/geoserver/satellite/wms?SERVICE=WMS&REQUEST=GetMap…
 *   layers: ir  -> global_longwave_imagery_mosaic (cloud day and night)
 *           vis -> global_visible_imagery_mosaic  (day side only)
 * One hourly frame, Web Mercator tiles z0–z6 (the mosaic is ~3 km/px).
 *
 *   GET /api/clouds/tile?band=ir|vis&z=&x=&y=&time=YYYY-MM-DDTHH:00:00Z
 *
 * `time` is optional and defaults to the newest published hourly frame. The
 * proxy only ever talks to the fixed NOAA WMS endpoint — no caller-supplied URL.
 * Mounted at /api/clouds/tile.
 */

import { makeRateLimiter, clientNetworkKey } from '../common/rate-limit.js';
import { admitReadMethod } from '../common/method.js';
import { admitSameSiteKeyless } from '../common/same-site.js';
import { reportSourceResult } from '../common/source-chain.js';
import { CLOUD_TILE_TIMEOUT_MS } from '../common/timeouts.js';

const SOURCE = 'noaa-nowcoast-gmgsi';
const CAPABILITY = 'cloud-imagery';
const UA =
  'FlightWeb/0.1 (GMGSI cloud tiles; https://github.com/PanYQ136/Flightweb)';

export const WMS_URL = 'https://nowcoast.noaa.gov/geoserver/satellite/wms';
export const BANDS = Object.freeze({
  ir: 'global_longwave_imagery_mosaic',
  vis: 'global_visible_imagery_mosaic',
});
export const TILE = 256;
export const CLOUDS_MAX_ZOOM = 6;
const HALF = 20037508.342789244;
const PUBLISH_DELAY_MS = 20 * 60_000;
const TIME_RE = /^\d{4}-\d\d-\d\dT\d\d:00:00Z$/;
const MAX_TILE_BYTES = 2 * 1024 * 1024;
const TTL_MS = 15 * 60_000;
const STALE_MS = 2 * 60 * 60_000;
const MAX_ENTRIES = 600;

const isoHour = (t) => `${new Date(t).toISOString().slice(0, 13)}:00:00Z`;

/** Newest hourly frame NOAA should have published by `now`, as a WMS TIME. */
export function frameTime(now = Date.now()) {
  return isoHour(now - PUBLISH_DELAY_MS);
}

/** A tile's Web Mercator bounds: [minx, miny, maxx, maxy]. */
export function tileBbox(z, x, y) {
  const size = (2 * HALF) / 2 ** z;
  const minx = -HALF + x * size;
  const maxy = HALF - y * size;
  return [minx, maxy - size, minx + size, maxy];
}

/**
 * Validate tile query params.
 * @param {URLSearchParams} params
 * @param {number} nowMs
 * @returns {{ key: string, band: 'ir'|'vis', z: number, x: number, y: number, time: string, url: string }|{ error: string }}
 */
export function parseTileQuery(params, nowMs) {
  const band = params.get('band') || 'ir';
  if (band !== 'ir' && band !== 'vis') return { error: 'invalid band' };
  const readInt = (name) => {
    const raw = params.get(name);
    if (raw === null || !/^\d{1,7}$/.test(raw)) return NaN;
    return Number(raw);
  };
  const z = readInt('z');
  const x = readInt('x');
  const y = readInt('y');
  if (!Number.isInteger(z) || z < 0 || z > CLOUDS_MAX_ZOOM) {
    return { error: 'invalid z' };
  }
  const limit = 2 ** z;
  if (
    !Number.isInteger(x) ||
    !Number.isInteger(y) ||
    x < 0 ||
    y < 0 ||
    x >= limit ||
    y >= limit
  ) {
    return { error: 'invalid x/y' };
  }
  const newest = frameTime(nowMs);
  const time = params.get('time') || newest;
  if (!TIME_RE.test(time)) return { error: 'invalid time' };
  const t = Date.parse(time);
  const newestMs = Date.parse(newest);
  if (!Number.isFinite(t) || t > newestMs || t < newestMs - 48 * 3_600_000) {
    return { error: 'time out of range' };
  }
  const query = new URLSearchParams({
    SERVICE: 'WMS',
    REQUEST: 'GetMap',
    VERSION: '1.3.0',
    LAYERS: BANDS[band],
    STYLES: '',
    FORMAT: 'image/png',
    TRANSPARENT: 'true',
    BGCOLOR: '0x000000',
    CRS: 'EPSG:3857',
    BBOX: tileBbox(z, x, y).join(','),
    WIDTH: String(TILE),
    HEIGHT: String(TILE),
    TIME: time,
  });
  return {
    key: `${band}/${z}/${x}/${y}/${time}`,
    band,
    z,
    x,
    y,
    time,
    url: `${WMS_URL}?${query.toString()}`,
  };
}

/**
 * @param {object} [options]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {() => number} [options.now]
 */
export function createCloudTiles({
  fetchImpl = globalThis.fetch,
  now = Date.now,
} = {}) {
  /** @type {Map<string, { data: { body: Buffer, type: string }, at: number }>} */
  const cache = new Map();
  const inflight = new Map();

  function remember(key, data) {
    cache.delete(key);
    cache.set(key, { data, at: now() });
    while (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value);
  }

  function loadTile(query) {
    const hit = cache.get(query.key);
    if (hit && now() - hit.at < TTL_MS) {
      cache.delete(query.key);
      cache.set(query.key, hit);
      return Promise.resolve({ ...hit.data, stale: false });
    }
    const pending = inflight.get(query.key);
    if (pending) return pending;
    const startedAt = now();
    const job = (async () => {
      const signal = AbortSignal.timeout(CLOUD_TILE_TIMEOUT_MS);
      const res = await fetchImpl(query.url, {
        signal,
        headers: { 'user-agent': UA, accept: 'image/png,image/*' },
      });
      const type = String(res.headers.get('content-type') || '')
        .split(';')[0]
        .trim();
      if (!res.ok || !type.startsWith('image/')) {
        res.body?.cancel?.().catch(() => {});
        throw new Error(`GMGSI ${res.status}${type ? ` ${type}` : ''}`);
      }
      const declared = Number(res.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > MAX_TILE_BYTES) {
        res.body?.cancel?.().catch(() => {});
        throw new Error('GMGSI tile too large');
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (!buf.length || buf.length > MAX_TILE_BYTES) {
        throw new Error('GMGSI tile invalid size');
      }
      reportSourceResult(CAPABILITY, SOURCE, {
        ok: true,
        ms: now() - startedAt,
      });
      const data = { body: buf, type };
      remember(query.key, data);
      return { ...data, stale: false };
    })()
      .catch((error) => {
        reportSourceResult(CAPABILITY, SOURCE, {
          ok: false,
          error: error?.message || String(error),
          ms: now() - startedAt,
          cooldownMs: 60_000,
        });
        const good = cache.get(query.key);
        if (good && now() - good.at < STALE_MS) {
          return { ...good.data, stale: true };
        }
        return null;
      })
      .finally(() => inflight.delete(query.key));
    inflight.set(query.key, job);
    return job;
  }

  return { loadTile, _reset: () => (cache.clear(), inflight.clear()) };
}

export function cloudTilesProxy(options = {}) {
  const tiles = createCloudTiles(options);
  const allow = makeRateLimiter({
    windowMs: 60_000,
    max: 600,
    globalMax: 3000,
  });

  async function handler(req, res) {
    if (admitReadMethod(req, res)) return;
    if (admitSameSiteKeyless(req, res)) return;
    if (!allow(clientNetworkKey(req))) {
      res.writeHead(429, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'retry-after': '10',
      });
      res.end(
        req.method === 'HEAD'
          ? undefined
          : JSON.stringify({ ok: false, error: 'Rate limit exceeded' }),
      );
      return;
    }
    req.resume?.();
    let params;
    try {
      params = new URL(req.url || '/', 'http://localhost').searchParams;
    } catch {
      params = new URLSearchParams();
    }
    const parsed = parseTileQuery(params, Date.now());
    if (parsed.error) {
      res.writeHead(400, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'x-source': SOURCE,
      });
      res.end(
        req.method === 'HEAD'
          ? undefined
          : JSON.stringify({ ok: false, error: parsed.error }),
      );
      return;
    }
    const tile = await tiles.loadTile(parsed);
    if (!tile) {
      res.writeHead(502, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'x-source': SOURCE,
      });
      res.end(
        req.method === 'HEAD'
          ? undefined
          : JSON.stringify({ ok: false, error: 'tile_unavailable' }),
      );
      return;
    }
    res.writeHead(200, {
      'content-type': tile.type,
      'content-length': String(tile.body.length),
      'cache-control': tile.stale ? 'no-store' : 'private, max-age=600',
      'x-content-type-options': 'nosniff',
      'x-source': SOURCE,
      'x-frame-time': parsed.time,
    });
    res.end(req.method === 'HEAD' ? undefined : tile.body);
  }

  function install(server) {
    server.middlewares.use('/api/clouds/tile', handler);
  }

  return {
    name: 'cloud-tiles',
    configureServer: install,
    configurePreviewServer: install,
  };
}
