/**
 * airplanes.live aircraft feed provider (key-gated upstream).
 *
 * Upstream: https://api.airplanes.live/v2/point/{lat}/{lon}/{r} — ADS-B
 * Exchange v2 JSON, radius up to 250 NM. Every endpoint now requires an API
 * key (HTTP 403 "Missing or invalid API key" without one), so the key is read
 * from the server environment only:
 *
 *   AIRPLANES_LIVE_API_KEY      required; when absent the endpoint answers
 *                               { ok:false, configured:false,
 *                                 error:'missing_api_key' } and never calls
 *                               upstream.
 *   AIRPLANES_LIVE_KEY_HEADER   optional header name (default 'x-api-key').
 *
 * Mounted at GET /api/airplanes-live?lat=&lon=&r=
 */

import { readResponseJsonCapped } from '../common/http.js';
import { createFeedProvider, createFeedProxy } from '../common/feed-proxy.js';
import { reportSourceResult } from '../common/source-chain.js';
import { AIRPLANES_LIVE_TIMEOUT_MS } from '../common/timeouts.js';

const SOURCE = 'airplanes-live';
const CAPABILITY = 'aircraft';
const SCOPE = 'point query · radius ≤ 250 NM';
const BASE = 'https://api.airplanes.live/v2/point';
const UA =
  'FlightWeb/0.1 (airplanes.live feed; https://github.com/PanYQ136/Flightweb)';

const TTL_MS = 15_000;
const STALE_MS = 60_000;
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_ITEMS = 1000;
const DEFAULT_RADIUS_NM = 100;
const MAX_RADIUS_NM = 250;

/** Read the API key from the environment at call time (tests can stub env). */
export function readAirplanesLiveKey(env = process.env) {
  const key = String(env.AIRPLANES_LIVE_API_KEY ?? '').trim();
  return key || null;
}

function readKeyHeader(env = process.env) {
  const header = String(env.AIRPLANES_LIVE_KEY_HEADER ?? '')
    .trim()
    .toLowerCase();
  return /^[a-z0-9-]+$/.test(header) ? header : 'x-api-key';
}

/** Validate and normalise point-query params. */
export function parseAirplanesLiveQuery(params) {
  const rawLat = params.get('lat');
  const rawLon = params.get('lon');
  if (rawLat === null || rawLon === null || rawLat === '' || rawLon === '') {
    throw new Error('lat and lon are required');
  }
  const lat = Number(rawLat);
  const lon = Number(rawLon);
  if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
    throw new Error('lat out of range');
  }
  if (!Number.isFinite(lon) || lon < -180 || lon > 180) {
    throw new Error('lon out of range');
  }
  const rawR = Number(params.get('r') ?? DEFAULT_RADIUS_NM);
  const r = Number.isFinite(rawR)
    ? Math.min(MAX_RADIUS_NM, Math.max(1, Math.round(rawR)))
    : DEFAULT_RADIUS_NM;
  return {
    key: `${lat.toFixed(2)},${lon.toFixed(2)},${r}`,
    lat,
    lon,
    r,
  };
}

function finiteOrNull(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return null;
}

/** Pure normalisation of an ADS-B Exchange v2 point response. */
export function normalizeAirplanesLive(payload) {
  const list = Array.isArray(payload?.ac) ? payload.ac : [];
  const items = [];
  for (const ac of list) {
    if (!ac || typeof ac !== 'object') continue;
    const hex = String(ac.hex ?? '')
      .trim()
      .toLowerCase();
    const lat = finiteOrNull(ac.lat);
    const lon = finiteOrNull(ac.lon);
    if (!hex || lat === null || lon === null) continue;
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;
    const altBaro = typeof ac.alt_baro === 'number' ? ac.alt_baro : null;
    const onGround = ac.alt_baro === 'ground';
    const callsign =
      typeof ac.flight === 'string' ? ac.flight.trim() || null : null;
    items.push({
      hex,
      callsign,
      lat,
      lon,
      altBaroFt: altBaro,
      altGeomFt: finiteOrNull(ac.alt_geom),
      onGround,
      groundSpeedKt: finiteOrNull(ac.gs),
      trackDeg: finiteOrNull(ac.track),
      verticalRateFpm: finiteOrNull(ac.baro_rate) ?? finiteOrNull(ac.geom_rate),
      category: String(ac.category ?? '').trim() || null,
      squawk: typeof ac.squawk === 'string' && ac.squawk ? ac.squawk : null,
      seenSec: finiteOrNull(ac.seen),
      source: 'airplanes.live',
    });
    if (items.length >= MAX_ITEMS) break;
  }
  return items;
}

function baseBody(at, configured) {
  return {
    ok: false,
    source: SOURCE,
    scope: SCOPE,
    configured,
    fetchedAt: new Date(at).toISOString(),
    stale: false,
    degraded: true,
    error: configured ? 'unavailable' : 'missing_api_key',
    totals: { upstream: 0, returned: 0 },
    items: [],
  };
}

/**
 * @param {object} [options]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {() => number} [options.now]
 * @param {() => NodeJS.ProcessEnv} [options.env]
 */
export function createAirplanesLive({
  fetchImpl = globalThis.fetch,
  now = Date.now,
  env = () => process.env,
} = {}) {
  async function load(key, at) {
    const apiKey = readAirplanesLiveKey(env());
    if (!apiKey) return baseBody(at, false);

    const [latStr, lonStr, rStr] = key.split(',');
    const url = `${BASE}/${latStr}/${lonStr}/${rStr}`;
    const signal = AbortSignal.timeout(AIRPLANES_LIVE_TIMEOUT_MS);
    let res;
    try {
      res = await fetchImpl(url, {
        signal,
        headers: {
          'user-agent': UA,
          accept: 'application/json',
          [readKeyHeader(env())]: apiKey,
        },
      });
    } catch (error) {
      reportSourceResult(CAPABILITY, SOURCE, {
        ok: false,
        error: error?.message || 'fetch_failed',
        ms: now() - at,
        cooldownMs: 60_000,
      });
      throw error;
    }
    if (res.status === 401 || res.status === 403) {
      res.body?.cancel?.().catch(() => {});
      reportSourceResult(CAPABILITY, SOURCE, {
        ok: false,
        error: `rejected_${res.status}`,
        ms: now() - at,
        cooldownMs: 300_000,
      });
      return {
        ...baseBody(at, true),
        error: 'api_key_rejected',
        status: res.status,
      };
    }
    if (!res.ok) {
      res.body?.cancel?.().catch(() => {});
      reportSourceResult(CAPABILITY, SOURCE, {
        ok: false,
        error: `HTTP ${res.status}`,
        ms: now() - at,
        cooldownMs: res.status === 429 ? 120_000 : 30_000,
      });
      throw new Error(`airplanes.live HTTP ${res.status}`);
    }
    const payload = await readResponseJsonCapped(res, MAX_BYTES, signal);
    if (!payload || typeof payload !== 'object') {
      throw new Error('airplanes.live invalid payload');
    }
    const items = normalizeAirplanesLive(payload);
    reportSourceResult(CAPABILITY, SOURCE, { ok: true, ms: now() - at });
    return {
      ok: true,
      source: SOURCE,
      scope: SCOPE,
      configured: true,
      fetchedAt: new Date(at).toISOString(),
      stale: false,
      degraded: false,
      error: null,
      totals: {
        upstream: finiteOrNull(payload.total) ?? items.length,
        returned: items.length,
      },
      items,
    };
  }

  const provider = createFeedProvider({
    load,
    now,
    ttlMs: TTL_MS,
    staleMs: STALE_MS,
    negTtlMs: 20_000,
    maxEntries: 16,
    source: null,
    capability: null,
    failure: ({ at }) => baseBody(at, Boolean(readAirplanesLiveKey(env()))),
  });

  return {
    get: (key) => provider.get(key),
    _reset: () => provider._reset(),
  };
}

export function airplanesLiveProxy(options = {}) {
  const provider = createAirplanesLive(options);
  return createFeedProxy({
    name: 'airplanes-live',
    path: '/api/airplanes-live',
    source: SOURCE,
    provider,
    keyFromReq(req) {
      try {
        const url = new URL(req.url || '/', 'http://localhost');
        const { key } = parseAirplanesLiveQuery(url.searchParams);
        return { key };
      } catch (error) {
        return { key: 'invalid', error: error?.message || 'invalid query' };
      }
    },
    rate: { windowMs: 60_000, max: 30, globalMax: 120 },
  });
}
