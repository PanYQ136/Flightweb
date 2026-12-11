/**
 * Open-Meteo current-weather proxy (keyless; MIT for the client libraries,
 * free non-commercial API). Keyless endpoint:
 *   https://api.open-meteo.com/v1/forecast?latitude=<lat>&longitude=<lon>&current=...
 *
 * The browser could call this directly, but it is mounted as a server proxy
 * for the same reasons as METAR: one shared cache for every client, descriptive
 * User-Agent, strict coordinate validation (SSRF), bounded memory and a
 * graceful `{ weather: null, unavailable: true }` with HTTP 200 so the detail
 * card never sees an exception or a 404. Upstream failure never invents data.
 *
 * Vite dev/preview and server.mjs both mount it at `/api/open-meteo`.
 */

import { readResponseJsonCapped } from '../common/http.js';
import { clientNetworkKey, makeRateLimiter } from '../common/rate-limit.js';
import { admitReadMethod } from '../common/method.js';
import { admitSameSiteKeyless } from '../common/same-site.js';
import { OPEN_METEO_TIMEOUT_MS } from '../common/timeouts.js';

const TTL_MS = 5 * 60 * 1000;
const NEG_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE = 512;
const WEATHER_MAX_BYTES = 1024 * 1024;
// B-10（同口径）：UA 不内嵌个人邮箱，改为项目名 + 项目联系 URL。
const UA = 'flight-web/1.0 (contact: https://github.com/local/flight-web)';
const CURRENT =
  'temperature_2m,precipitation,weather_code,wind_speed_10m,wind_direction_10m';

/** Strict geodetic pair: finite, within bounds, no strings/extra params. */
export function validLatLon(lat, lon) {
  const a = Number(lat);
  const b = Number(lon);
  return (
    Number.isFinite(a) &&
    Number.isFinite(b) &&
    a >= -90 &&
    a <= 90 &&
    b >= -180 &&
    b <= 180
  );
}

/** WMO weather code → short English label; unknown stays null (no invention). */
export function weatherCodeLabel(code) {
  if (!Number.isFinite(code)) return null;
  const c = Math.trunc(code);
  if (c === 0) return 'Clear';
  if (c === 1 || c === 2) return 'Partly cloudy';
  if (c === 3) return 'Overcast';
  if (c === 45 || c === 48) return 'Fog';
  if (c >= 51 && c <= 57) return 'Drizzle';
  if (c >= 61 && c <= 67) return 'Rain';
  if (c >= 71 && c <= 77) return 'Snow';
  if (c >= 80 && c <= 82) return 'Rain showers';
  if (c >= 85 && c <= 86) return 'Snow showers';
  if (c === 95 || c === 96 || c === 99) return 'Thunderstorm';
  return null;
}

/** Minimal honest projection; every absent field stays null. */
export function projectOpenMeteo(raw, fields = null) {
  if (!raw || typeof raw !== 'object') return null;
  const f = raw.current || {};
  const units = raw.current_units || {};
  return {
    lat: Number.isFinite(f.latitude ?? raw.latitude)
      ? (f.latitude ?? raw.latitude)
      : null,
    lon: Number.isFinite(f.longitude ?? raw.longitude)
      ? (f.longitude ?? raw.longitude)
      : null,
    observedAt: String(f.time || '').trim() || null,
    tempC: Number.isFinite(f.temperature_2m) ? f.temperature_2m : null,
    tempUnit: String(units.temperature_2m || '°C').slice(0, 8),
    precipitationMm: Number.isFinite(f.precipitation) ? f.precipitation : null,
    precipitationUnit: String(units.precipitation || 'mm').slice(0, 8),
    weatherCode: Number.isFinite(f.weather_code) ? f.weather_code : null,
    condition: weatherCodeLabel(f.weather_code),
    source: 'Open-Meteo',
    sourceUrl: 'https://open-meteo.com/',
    attributionUrl: 'https://open-meteo.com/en/license',
    windSpeedKmh: Number.isFinite(f.wind_speed_10m) ? f.wind_speed_10m : null,
    // P2-2：地表扬风箭头需要风向；与风速同一请求返回，缺失仍为 null。
    windDirectionDeg: Number.isFinite(f.wind_direction_10m)
      ? f.wind_direction_10m
      : null,
    fields: Array.isArray(fields) ? fields.slice(0, 16) : [],
  };
}

export function createOpenMeteo({ fetchImpl = globalThis.fetch } = {}) {
  const cache = new Map();
  const negative = new Map();

  function trim() {
    if (cache.size <= MAX_CACHE) return;
    const cutoff = Date.now() - TTL_MS;
    for (const [k, v] of cache) if (v.at < cutoff) cache.delete(k);
    if (cache.size > MAX_CACHE) cache.clear();
  }

  async function get(lat, lon) {
    if (!validLatLon(lat, lon))
      return { weather: null, unavailable: false, valid: false };
    // 0.1° 量化 ≈ 11 km，足够机场级天气且显著提高缓存命中。
    const key = `${Number(lat).toFixed(1)},${Number(lon).toFixed(1)}`;
    const now = Date.now();
    const hit = cache.get(key);
    if (hit && now - hit.at < TTL_MS)
      return {
        key,
        weather: hit.value,
        unavailable: false,
        valid: true,
        cached: true,
      };
    const missAt = negative.get(key);
    if (missAt && now - missAt < NEG_TTL_MS)
      return {
        key,
        weather: null,
        unavailable: true,
        valid: true,
        cached: true,
      };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), OPEN_METEO_TIMEOUT_MS);
    try {
      const url =
        `https://api.open-meteo.com/v1/forecast?latitude=${encodeURIComponent(Number(lat).toFixed(4))}` +
        `&longitude=${encodeURIComponent(Number(lon).toFixed(4))}` +
        `&current=${CURRENT}&timezone=UTC`;
      const res = await fetchImpl(url, {
        signal: controller.signal,
        headers: { 'user-agent': UA, accept: 'application/json' },
      });
      if (!res.ok) throw new Error(`Open-Meteo HTTP ${res.status}`);
      const body =
        res.headers && typeof res.headers.get === 'function'
          ? await readResponseJsonCapped(
              res,
              WEATHER_MAX_BYTES,
              controller.signal,
            )
          : await res.json();
      const value = projectOpenMeteo(body, CURRENT.split(','));
      if (!value) throw new Error('Open-Meteo empty');
      cache.set(key, { at: now, value });
      trim();
      return { key, weather: value, unavailable: false, valid: true };
    } catch {
      negative.set(key, now);
      if (negative.size > MAX_CACHE) negative.clear();
      return { key, weather: null, unavailable: true, valid: true };
    } finally {
      clearTimeout(timer);
    }
  }

  return { get };
}

/** Connect-compatible Vite/preview plugin. */
export function openMeteoProxy(options = {}) {
  const provider = createOpenMeteo(options);
  /**
   * Requests/min/client. Open-Meteo 是免费非商用接口，没有公布配额，限流保护
   * 的是上游的善意与本进程的共享缓存（坐标已量化到 0.1°，缓存命中率高）。
   * 实测只有选中一架飞机查一次、点风场图层再查一次（每分钟个位数），30/min
   * 留了数倍余量；全局 120/min 兜底，防止换 IP 的一台主机挤掉所有人。
   */
  const allow = makeRateLimiter({
    windowMs: 60_000,
    max: 30,
    globalMax: 120,
  });

  function install(server) {
    server.middlewares.use('/api/open-meteo', async (req, res) => {
      if (admitReadMethod(req, res)) return;
      // 同站校验：拒绝跨站浏览器请求，防止外站页面借访客的浏览器消耗
      // Open-Meteo 的免费额度、并占掉访客自己的限流额度。Keyless 路由，
      // 反向代理的转发头照常放行。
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
      let lat = null;
      let lon = null;
      try {
        const q = new URL(req.url || '/', 'http://localhost').searchParams;
        lat = q.get('lat');
        lon = q.get('lon');
      } catch {
        /* invalid URL → invalid coordinates */
      }
      const result = await provider.get(lat, lon);
      const body = JSON.stringify({
        ...result,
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
    name: 'open-meteo',
    configureServer: install,
    configurePreviewServer: install,
  };
}
