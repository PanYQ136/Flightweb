/**
 * Current airport weather, domestic-first.
 *
 * Provider order: QWeather (dedicated API Host + API Key) → WeatherCN
 * (华风爱科 OpenAPI) → Seniverse free account (arbitrary lat/lon `now`) →
 * Open-Meteo (last-resort keyless).
 *
 * The card asks one question — "what is the weather at this airport right
 * now?" — so this proxy always returns the same additive shape the existing
 * Open-Meteo route returns. A source that is not configured or fails is skipped;
 * if every source fails the response is `{ weather: null, unavailable: true }`
 * with HTTP 200, never a fabricated observation.
 *
 * Keys live in the server process only (`QWEATHER_API_HOST`,
 * `QWEATHER_API_KEY`, `WEATHERCN_OPENAPI_KEY`, `SENIVERSE_API_KEY`); no
 * `VITE_` prefix, no frontend bundle exposure.
 */

import { clientNetworkKey, makeRateLimiter } from '../common/rate-limit.js';
import { admitReadMethod } from '../common/method.js';
import { admitSameSiteKeyless } from '../common/same-site.js';
import { readResponseJsonCapped } from '../common/http.js';
import {
  QWEATHER_TIMEOUT_MS,
  SENIVERSE_TIMEOUT_MS,
  WEATHERCN_TIMEOUT_MS,
} from '../common/timeouts.js';
import { createOpenMeteo, validLatLon } from './openMeteo.js';

const TTL_MS = 5 * 60 * 1000;
const NEG_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE = 512;
const WEATHER_MAX_BYTES = 1024 * 1024;
const UA = 'flight-web/1.0 (contact: https://github.com/local/flight-web)';

/** Bounded JSON read shared by every weather upstream (test fakes may omit headers). */
function readJson(res, signal) {
  return res.headers && typeof res.headers.get === 'function'
    ? readResponseJsonCapped(res, WEATHER_MAX_BYTES, signal)
    : res.json();
}

/** QWeather dedicated API Host: lowercase DNS label + `.qweatherapi.com`. */
export function validQWeatherHost(value) {
  const host = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '');
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+\.qweatherapi\.com$/.test(host);
}

function quantKey(lat, lon) {
  // 0.1° ≈ 11 km, the same airport-weather quantization as Open-Meteo.
  return `${Number(lat).toFixed(1)},${Number(lon).toFixed(1)}`;
}

function round1(value) {
  return Number.isFinite(value) ? Math.round(value * 10) / 10 : null;
}

/**
 * QWeather `/weather/v1/current/{lat}/{lon}` projection. Only fields the card
 * renders are copied; missing values remain null.
 */
export function projectQWeather(raw, lat, lon) {
  if (!raw || typeof raw !== 'object') return null;
  const condition = String(raw.condition?.text || '').trim() || null;
  const tempC = Number.isFinite(raw.temperature?.value)
    ? raw.temperature.value
    : null;
  if (!condition && tempC == null) return null;
  const speedMps = Number.isFinite(raw.wind?.speed?.value)
    ? raw.wind.speed.value
    : null;
  const attribution = Array.isArray(raw.metadata?.attributions)
    ? String(raw.metadata.attributions[0] || '').trim() || null
    : null;
  return {
    lat: Number(lat),
    lon: Number(lon),
    observedAt: String(raw.validTime || '').trim() || null,
    condition,
    tempC,
    tempUnit: String(raw.temperature?.unit || '°C').slice(0, 8),
    precipitationMm: Number.isFinite(raw.precipitation?.amount?.value)
      ? raw.precipitation.amount.value
      : null,
    precipitationUnit: String(raw.precipitation?.amount?.unit || 'mm').slice(
      0,
      8,
    ),
    windSpeedKmh: round1(speedMps == null ? null : speedMps * 3.6),
    windDirectionDeg: Number.isFinite(raw.wind?.direction?.degree)
      ? raw.wind.direction.degree
      : null,
    source: '和风天气',
    sourceUrl: 'https://www.qweather.com',
    attributionUrl: attribution,
    fields: ['current'],
  };
}

/**
 * WeatherCN (华风爱科) `/currentconditions/v1/{locationKey}.json` projection.
 * The upstream returns a single object; older mirrors wrap it in an array, so
 * both shapes are accepted. Only card-owned fields are copied.
 */
export function projectWeatherCN(raw, lat, lon) {
  const row = Array.isArray(raw) ? raw[0] : raw;
  if (!row || typeof row !== 'object') return null;
  const condition = String(row.WeatherText || '').trim() || null;
  const tempC = Number.isFinite(row.Temperature?.Metric?.Value)
    ? row.Temperature.Metric.Value
    : null;
  if (!condition && tempC == null) return null;
  const windKmh = row.Wind?.Speed?.Metric?.Value;
  const rawUnit = String(row.Temperature?.Metric?.Unit || '').trim();
  const tempUnit =
    !rawUnit || rawUnit === 'C'
      ? '°C'
      : rawUnit === 'F'
        ? '°F'
        : rawUnit.slice(0, 8);
  return {
    lat: Number(lat),
    lon: Number(lon),
    observedAt: String(row.LocalObservationDateTime || '').trim() || null,
    condition,
    tempC,
    tempUnit,
    precipitationMm: Number.isFinite(row.Precip1hr?.Metric?.Value)
      ? row.Precip1hr.Metric.Value
      : null,
    precipitationUnit: String(row.Precip1hr?.Metric?.Unit || 'mm').slice(0, 8),
    windSpeedKmh: Number.isFinite(windKmh) ? windKmh : null,
    windDirectionDeg: Number.isFinite(row.Wind?.Direction?.Degrees)
      ? row.Wind.Direction.Degrees
      : null,
    source: '华风爱科',
    sourceUrl: 'https://www.weathercn.com',
    attributionUrl: String(row.Link || row.MobileLink || '').trim() || null,
    fields: ['current'],
  };
}

/** Seniverse `now` projection; the free plan has no wind field. */
export function projectSeniverse(raw, lat, lon) {
  const result = Array.isArray(raw?.results) ? raw.results[0] : null;
  const now = result?.now;
  if (!now || typeof now !== 'object') return null;
  const tempC = Number(now.temperature);
  return {
    lat: Number(lat),
    lon: Number(lon),
    observedAt: String(result.last_update || '').trim() || null,
    condition: String(now.text || '').trim() || null,
    tempC: Number.isFinite(tempC) ? tempC : null,
    tempUnit: '°C',
    precipitationMm: null,
    precipitationUnit: 'mm',
    windSpeedKmh: null,
    windDirectionDeg: null,
    source: '心知天气',
    sourceUrl: 'https://www.seniverse.com',
    attributionUrl: null,
    fields: ['now'],
  };
}

export function createQWeather({
  fetchImpl = globalThis.fetch,
  host = process.env.QWEATHER_API_HOST,
  key = process.env.QWEATHER_API_KEY,
  timeoutMs = QWEATHER_TIMEOUT_MS,
} = {}) {
  const apiHost = String(host || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '');
  const apiKey = String(key || '').trim();
  const configured = validQWeatherHost(apiHost) && apiKey.length > 0;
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
      return {
        weather: null,
        unavailable: false,
        valid: false,
        configured,
        provider: '和风天气',
      };
    if (!configured)
      return {
        weather: null,
        unavailable: true,
        valid: true,
        configured: false,
        provider: '和风天气',
      };
    const a = Number(lat);
    const b = Number(lon);
    const cacheKey = quantKey(a, b);
    const now = Date.now();
    const hit = cache.get(cacheKey);
    if (hit && now - hit.at < TTL_MS)
      return {
        key: cacheKey,
        weather: hit.value,
        unavailable: false,
        valid: true,
        configured: true,
        cached: true,
        provider: '和风天气',
      };
    const missAt = negative.get(cacheKey);
    if (missAt && now - missAt < NEG_TTL_MS)
      return {
        key: cacheKey,
        weather: null,
        unavailable: true,
        valid: true,
        configured: true,
        cached: true,
        provider: '和风天气',
      };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const url = `https://${apiHost}/weather/v1/current/${a.toFixed(4)}/${b.toFixed(4)}`;
      const res = await fetchImpl(url, {
        signal: controller.signal,
        headers: {
          'user-agent': UA,
          accept: 'application/json',
          'x-qw-api-key': apiKey,
        },
      });
      if (!res.ok) throw new Error(`QWeather HTTP ${res.status}`);
      const body = await readJson(res, controller.signal);
      const value = projectQWeather(body, a, b);
      if (!value) throw new Error('QWeather empty');
      cache.set(cacheKey, { at: now, value });
      trim();
      return {
        key: cacheKey,
        weather: value,
        unavailable: false,
        valid: true,
        configured: true,
        provider: '和风天气',
      };
    } catch {
      negative.set(cacheKey, now);
      if (negative.size > MAX_CACHE) negative.clear();
      return {
        key: cacheKey,
        weather: null,
        unavailable: true,
        valid: true,
        configured: true,
        provider: '和风天气',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return { get, configured };
}

export function createSeniverse({
  fetchImpl = globalThis.fetch,
  key = process.env.SENIVERSE_API_KEY,
  timeoutMs = SENIVERSE_TIMEOUT_MS,
} = {}) {
  const apiKey = String(key || '').trim();
  const configured = apiKey.length > 0;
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
      return {
        weather: null,
        unavailable: false,
        valid: false,
        configured,
        provider: '心知天气',
      };
    if (!configured)
      return {
        weather: null,
        unavailable: true,
        valid: true,
        configured: false,
        provider: '心知天气',
      };
    const a = Number(lat);
    const b = Number(lon);
    const cacheKey = quantKey(a, b);
    const now = Date.now();
    const hit = cache.get(cacheKey);
    if (hit && now - hit.at < TTL_MS)
      return {
        key: cacheKey,
        weather: hit.value,
        unavailable: false,
        valid: true,
        configured: true,
        cached: true,
        provider: '心知天气',
      };
    const missAt = negative.get(cacheKey);
    if (missAt && now - missAt < NEG_TTL_MS)
      return {
        key: cacheKey,
        weather: null,
        unavailable: true,
        valid: true,
        configured: true,
        cached: true,
        provider: '心知天气',
      };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const location = encodeURIComponent(`${a.toFixed(4)}:${b.toFixed(4)}`);
      const url =
        `https://api.seniverse.com/v3/weather/now.json?key=${encodeURIComponent(apiKey)}` +
        `&location=${location}&language=zh-Hans&unit=c`;
      const res = await fetchImpl(url, {
        signal: controller.signal,
        headers: { 'user-agent': UA, accept: 'application/json' },
      });
      if (!res.ok) throw new Error(`Seniverse HTTP ${res.status}`);
      const body = await readJson(res, controller.signal);
      const value = projectSeniverse(body, a, b);
      if (!value) throw new Error('Seniverse empty');
      cache.set(cacheKey, { at: now, value });
      trim();
      return {
        key: cacheKey,
        weather: value,
        unavailable: false,
        valid: true,
        configured: true,
        provider: '心知天气',
      };
    } catch {
      negative.set(cacheKey, now);
      if (negative.size > MAX_CACHE) negative.clear();
      return {
        key: cacheKey,
        weather: null,
        unavailable: true,
        valid: true,
        configured: true,
        provider: '心知天气',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return { get, configured };
}

/**
 * WeatherCN (华风爱科) OpenAPI provider. A coordinate lookup first resolves a
 * stable `locationKey` (cached for 24 h), then the current-conditions endpoint
 * supplies the airport card fields. The key travels in the query string because
 * the official gateway rejects the documented `X-Gw-API-Key` header on this
 * host; it never reaches the browser.
 */
export function createWeatherCN({
  fetchImpl = globalThis.fetch,
  key = process.env.WEATHERCN_OPENAPI_KEY,
  timeoutMs = WEATHERCN_TIMEOUT_MS,
} = {}) {
  const apiKey = String(key || '').trim();
  const configured = apiKey.length > 0;
  const locationCache = new Map();
  const cache = new Map();
  const negative = new Map();
  const LOCATION_TTL_MS = 24 * 60 * 60 * 1000;

  function trim(map, ttl) {
    if (map.size <= MAX_CACHE) return;
    const cutoff = Date.now() - ttl;
    for (const [k, v] of map) if (v.at < cutoff) map.delete(k);
    if (map.size > MAX_CACHE) map.clear();
  }

  async function resolveLocation(lat, lon, signal) {
    const cacheKey = quantKey(lat, lon);
    const hit = locationCache.get(cacheKey);
    if (hit && Date.now() - hit.at < LOCATION_TTL_MS) return hit.key;
    const url =
      `https://openapi.weathercn.com/locations/v1/cities/geoposition/search` +
      `?q=${lat},${lon}&language=zh-cn&apikey=${encodeURIComponent(apiKey)}`;
    const res = await fetchImpl(url, {
      signal,
      headers: { 'user-agent': UA, accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`WeatherCN location HTTP ${res.status}`);
    const body = await readJson(res, signal);
    const row = Array.isArray(body) ? body[0] : body;
    const locationKey = String(row?.Key || '').trim();
    if (!locationKey) throw new Error('WeatherCN empty location');
    locationCache.set(cacheKey, { at: Date.now(), key: locationKey });
    trim(locationCache, LOCATION_TTL_MS);
    return locationKey;
  }

  async function get(lat, lon) {
    if (!validLatLon(lat, lon))
      return {
        weather: null,
        unavailable: false,
        valid: false,
        configured,
        provider: '华风爱科',
      };
    if (!configured)
      return {
        weather: null,
        unavailable: true,
        valid: true,
        configured: false,
        provider: '华风爱科',
      };
    const a = Number(lat);
    const b = Number(lon);
    const cacheKey = quantKey(a, b);
    const now = Date.now();
    const hit = cache.get(cacheKey);
    if (hit && now - hit.at < TTL_MS)
      return {
        key: cacheKey,
        weather: hit.value,
        unavailable: false,
        valid: true,
        configured: true,
        cached: true,
        provider: '华风爱科',
      };
    const missAt = negative.get(cacheKey);
    if (missAt && now - missAt < NEG_TTL_MS)
      return {
        key: cacheKey,
        weather: null,
        unavailable: true,
        valid: true,
        configured: true,
        cached: true,
        provider: '华风爱科',
      };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let locationKey = null;
    try {
      locationKey = await resolveLocation(a, b, controller.signal);
      const url =
        `https://openapi.weathercn.com/currentconditions/v1/` +
        `${encodeURIComponent(locationKey)}.json?language=zh-cn&details=true` +
        `&apikey=${encodeURIComponent(apiKey)}`;
      const res = await fetchImpl(url, {
        signal: controller.signal,
        headers: { 'user-agent': UA, accept: 'application/json' },
      });
      if (!res.ok) throw new Error(`WeatherCN HTTP ${res.status}`);
      const body = await readJson(res, controller.signal);
      const value = projectWeatherCN(body, a, b);
      if (!value) throw new Error('WeatherCN empty');
      cache.set(cacheKey, { at: now, value });
      trim(cache, TTL_MS);
      return {
        key: cacheKey,
        weather: value,
        unavailable: false,
        valid: true,
        configured: true,
        provider: '华风爱科',
      };
    } catch {
      // A successful location lookup followed by a failed observation usually
      // means the cached locationKey went stale; drop it so the next attempt
      // re-resolves instead of reusing a bad key for the full 24 h.
      if (locationKey) locationCache.delete(cacheKey);
      negative.set(cacheKey, now);
      if (negative.size > MAX_CACHE) negative.clear();
      return {
        key: cacheKey,
        weather: null,
        unavailable: true,
        valid: true,
        configured: true,
        provider: '华风爱科',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return { get, configured };
}

/**
 * Domestic-first current-weather chain. `providers` is injectable for unit
 * tests; production builds QWeather → WeatherCN → Seniverse → Open-Meteo.
 */
export function createCurrentWeather({
  fetchImpl = globalThis.fetch,
  providers = null,
  qweather = null,
  weathercn = null,
  seniverse = null,
  openMeteo = null,
} = {}) {
  const list =
    Array.isArray(providers) && providers.length > 0
      ? providers
      : [
          createQWeather({
            fetchImpl,
            host: qweather?.host ?? process.env.QWEATHER_API_HOST,
            key: qweather?.key ?? process.env.QWEATHER_API_KEY,
          }),
          createWeatherCN({
            fetchImpl,
            key: weathercn?.key ?? process.env.WEATHERCN_OPENAPI_KEY,
          }),
          createSeniverse({
            fetchImpl,
            key: seniverse?.key ?? process.env.SENIVERSE_API_KEY,
          }),
          openMeteo || createOpenMeteo({ fetchImpl }),
        ];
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
      return {
        weather: null,
        unavailable: false,
        valid: false,
        provider: null,
      };
    const a = Number(lat);
    const b = Number(lon);
    const cacheKey = quantKey(a, b);
    const now = Date.now();
    const hit = cache.get(cacheKey);
    if (hit && now - hit.at < TTL_MS)
      return {
        key: cacheKey,
        weather: hit.value.weather,
        unavailable: false,
        valid: true,
        cached: true,
        provider: hit.value.provider,
      };
    const missAt = negative.get(cacheKey);
    if (missAt && now - missAt < NEG_TTL_MS)
      return {
        key: cacheKey,
        weather: null,
        unavailable: true,
        valid: true,
        cached: true,
        provider: null,
      };

    for (const provider of list) {
      let result = null;
      try {
        result = await provider.get(a, b);
      } catch {
        result = null;
      }
      if (result?.weather) {
        const providerName =
          result.provider || result.weather.source || 'Unknown source';
        cache.set(cacheKey, {
          at: now,
          value: { weather: result.weather, provider: providerName },
        });
        trim();
        return {
          key: cacheKey,
          weather: result.weather,
          unavailable: false,
          valid: true,
          cached: false,
          provider: providerName,
        };
      }
    }

    negative.set(cacheKey, now);
    if (negative.size > MAX_CACHE) negative.clear();
    return {
      key: cacheKey,
      weather: null,
      unavailable: true,
      valid: true,
      cached: false,
      provider: null,
    };
  }

  return { get };
}

/** Connect-compatible Vite/preview plugin, mounted at `/api/weather-current`. */
export function currentWeatherProxy(options = {}) {
  const provider = createCurrentWeather(options);
  const allow = makeRateLimiter({
    windowMs: 60_000,
    max: 30,
    globalMax: 120,
  });

  function install(server) {
    server.middlewares.use('/api/weather-current', async (req, res) => {
      if (admitReadMethod(req, res)) return;
      if (admitSameSiteKeyless(req, res)) return;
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
    name: 'current-weather',
    configureServer: install,
    configurePreviewServer: install,
  };
}
