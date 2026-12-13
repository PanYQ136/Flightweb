/**
 * NOAA Aviation Weather Center METAR proxy (keyless, public domain).
 *
 * Upstream: https://aviationweather.gov/api/data/metar?ids=<ICAO>&format=json
 * Browser CORS is not enabled there, so this server-side provider is the only
 * legal path. Design rules copied from the other keyless providers in this
 * project: strict ICAO validation (SSRF), descriptive User-Agent, short
 * timeout, bounded in-memory cache, negative cache and graceful degradation —
 * an upstream failure returns `{ metar: null, unavailable: true }` with HTTP
 * 200 so the detail card never sees a JS exception or a 404.
 *
 * Vite `configureServer` / `configurePreviewServer` + server.mjs both mount it
 * at `/api/metar`.
 */

import {
  coalesceProxyRequest,
  readResponseJsonCapped,
} from '../common/http.js';
import { clientNetworkKey, makeRateLimiter } from '../common/rate-limit.js';
import { admitReadMethod } from '../common/method.js';
import { admitSameSiteKeyless } from '../common/same-site.js';
import { METAR_TIMEOUT_MS } from '../common/timeouts.js';

const TTL_MS = 5 * 60 * 1000; // METAR observations update roughly hourly
const NEG_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE = 512;
const WEATHER_MAX_BYTES = 1024 * 1024;
// B-10（同口径）：UA 不内嵌个人邮箱，改为项目名 + 项目联系 URL。
const UA = 'flight-web/1.0 (contact: https://github.com/local/flight-web)';

/** Strict ICAO station code: 4 letters/digits, nothing else (SSRF boundary). */
export function validIcao(value) {
  return /^[A-Z0-9]{4}$/i.test(
    String(value || '')
      .trim()
      .toUpperCase(),
  );
}

/**
 * Minimal, honest projection of NOAA's decoded METAR. Only fields the UI may
 * show are copied; absent fields stay null (card prints "—", never invents).
 */
export function projectMetar(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const cat = String(raw.fltCat || '')
    .trim()
    .toUpperCase();
  return {
    icao:
      String(raw.icaoId || '')
        .trim()
        .toUpperCase() || null,
    raw: String(raw.rawOb || '').trim() || null,
    category: /^(VFR|MVFR|IFR|LIFR)$/.test(cat) ? cat : null,
    tempC: Number.isFinite(raw.temp) ? raw.temp : null,
    dewpointC: Number.isFinite(raw.dewp) ? raw.dewp : null,
    windDirDeg: Number.isFinite(raw.wdir) ? raw.wdir : null,
    windSpeedKt: Number.isFinite(raw.wspd) ? raw.wspd : null,
    visibilityMi:
      typeof raw.visib === 'string' || Number.isFinite(raw.visib)
        ? String(raw.visib)
        : null,
    cloudLayers: Array.isArray(raw.clouds)
      ? raw.clouds.slice(0, 4).map((c) => ({
          cover: String(c?.cover || '').trim() || null,
          altitudeFt: Number.isFinite(c?.base) ? c.base : null,
        }))
      : [],
    observedAt: String(raw.reportTime || '').trim() || null,
  };
}

export function createMetar({ fetchImpl = globalThis.fetch } = {}) {
  const cache = new Map();
  const negative = new Map();
  const inFlight = new Map();

  function trim() {
    const now = Date.now();
    const cutoff = now - TTL_MS;
    for (const [k, v] of cache) if (v.at < cutoff) cache.delete(k);
    while (cache.size > MAX_CACHE) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    const negCutoff = now - NEG_TTL_MS;
    for (const [k, at] of negative) if (at < negCutoff) negative.delete(k);
    while (negative.size > MAX_CACHE) {
      const oldest = negative.keys().next().value;
      if (oldest === undefined) break;
      negative.delete(oldest);
    }
  }

  async function fetchMetar(id) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), METAR_TIMEOUT_MS);
    try {
      const url = `https://aviationweather.gov/api/data/metar?ids=${id}&format=json`;
      const res = await fetchImpl(url, {
        signal: controller.signal,
        headers: { 'user-agent': UA, accept: 'application/json' },
      });
      if (!res.ok) throw new Error(`NOAA HTTP ${res.status}`);
      const body =
        res.headers && typeof res.headers.get === 'function'
          ? await readResponseJsonCapped(
              res,
              WEATHER_MAX_BYTES,
              controller.signal,
            )
          : await res.json();
      const value = projectMetar(Array.isArray(body) ? body[0] : body);
      if (!value) throw new Error('NOAA empty');
      cache.delete(id);
      cache.set(id, { at: Date.now(), value });
      trim();
      return { icao: id, metar: value, unavailable: false };
    } catch {
      negative.delete(id);
      negative.set(id, Date.now());
      trim();
      return { icao: id, metar: null, unavailable: true };
    } finally {
      clearTimeout(timer);
    }
  }

  async function get(icao) {
    const id = String(icao || '')
      .trim()
      .toUpperCase();
    if (!validIcao(id)) return { icao: null, metar: null, unavailable: false };

    const now = Date.now();
    const hit = cache.get(id);
    if (hit && now - hit.at < TTL_MS) {
      cache.delete(id);
      cache.set(id, hit);
      return { icao: id, metar: hit.value, unavailable: false, cached: true };
    }
    if (hit) cache.delete(id);
    const missAt = negative.get(id);
    if (missAt && now - missAt < NEG_TTL_MS) {
      negative.delete(id);
      negative.set(id, missAt);
      return { icao: id, metar: null, unavailable: true, cached: true };
    }
    if (missAt) negative.delete(id);

    const { promise } = coalesceProxyRequest(inFlight, id, () =>
      fetchMetar(id),
    );
    return promise;
  }

  return { get };
}

/** Connect-compatible Vite/preview plugin. */
export function metarProxy(options = {}) {
  const metar = createMetar(options);
  /**
   * Requests/min/client. NOAA AWC 是公共域免费服务，没有公布配额，所以限流
   * 保护的不是账单而是上游的善意与本进程共享的缓存：被暴露的服务器不能替
   * 别人无限打 NOAA。实测只有选中机场时才查一次（每分钟个位数），30/min
   * 已是数倍余量；全局 120/min 兜底，防止换 IP 的一台主机把所有人一起挤掉。
   */
  const allow = makeRateLimiter({
    windowMs: 60_000,
    max: 30,
    globalMax: 120,
  });

  function install(server) {
    server.middlewares.use('/api/metar', async (req, res) => {
      if (admitReadMethod(req, res)) return;
      // 同站校验：跨站浏览器请求一律拒绝，防止外站页面借访客的浏览器打爆
      // NOAA 上游、并占掉访客自己的限流额度。Keyless 路由，反向代理的转发
      // 头照常放行（与 terrain/adsbdb 同一口径）。
      if (admitSameSiteKeyless(req, res)) return;
      // 限流：按网络地址计桶（IPv6 隐私地址轮换也逃不掉），超限直接 429。
      if (!allow(clientNetworkKey(req))) {
        res.writeHead(429, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'retry-after': '10',
        });
        res.end(
          req.method === 'HEAD'
            ? undefined
            : JSON.stringify({ error: 'Rate limit exceeded' }),
        );
        return;
      }
      req.resume?.();
      let icao = null;
      try {
        icao = new URL(req.url || '/', 'http://localhost').searchParams.get(
          'icao',
        );
      } catch {
        /* invalid URL → invalid icao */
      }
      const result = await metar.get(icao);
      const body = JSON.stringify({
        ...result,
        valid: validIcao(icao),
        generatedAt: new Date().toISOString(),
      });
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(req.method === 'HEAD' ? undefined : body);
    });
  }

  return {
    name: 'aviation-metar',
    configureServer: install,
    configurePreviewServer: install,
  };
}
