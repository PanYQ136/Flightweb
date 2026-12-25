/**
 * Sentinel satellite imagery catalogue provider (keyless STAC search).
 *
 * Primary upstream : Element84 Earth Search — https://earth-search.aws.element84.com/v1/search
 * Fallback upstream: Copernicus Data Space — https://catalogue.dataspace.copernicus.eu/stac/search
 *
 * Queries recent scenes covering a point/area: Sentinel-2 L2A (optical) first,
 * Sentinel-1 GRD (radar) when no optical scene is found. Returns catalogue
 * metadata only (id, datetime, platform, cloud cover, bbox, thumbnail link) —
 * no pixels are proxied.
 * Mounted at GET /api/sentinel?lat=&lon=&days=&r=
 */

import { readResponseJsonCapped } from '../common/http.js';
import { createFeedProvider, createFeedProxy } from '../common/feed-proxy.js';
import { reportSourceResult } from '../common/source-chain.js';
import { SENTINEL_TIMEOUT_MS } from '../common/timeouts.js';

const SOURCE = 'sentinel';
const CAPABILITY = 'sentinel-catalog';
const SCOPE = 'Sentinel-2 L2A / Sentinel-1 GRD';
export const ELEMENT84_SEARCH =
  'https://earth-search.aws.element84.com/v1/search';
export const COPERNICUS_SEARCH =
  'https://catalogue.dataspace.copernicus.eu/stac/search';
const UA =
  'FlightWeb/0.1 (Sentinel catalogue; https://github.com/PanYQ136/Flightweb)';

const TTL_MS = 300_000;
const STALE_MS = 1_800_000;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_FEATURES = 20;
const DAY_MS = 86_400_000;
const COLLECTIONS = ['sentinel-2-l2a', 'sentinel-1-grd'];

/**
 * Validate and normalise the public query string.
 * @param {URLSearchParams} params
 * @returns {{ key: string, query: { lat: number, lon: number, days: number, radius: number, bbox: number[] } }}
 */
export function parseSentinelQuery(params) {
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
  const rawDays = Number(params.get('days') ?? 30);
  const days = Number.isFinite(rawDays)
    ? Math.min(90, Math.max(1, Math.round(rawDays)))
    : 30;
  const rawRadius = Number(params.get('r') ?? 0.5);
  const radius = Number.isFinite(rawRadius)
    ? Math.min(3, Math.max(0.1, rawRadius))
    : 0.5;
  const bbox = [
    Math.max(-180, lon - radius),
    Math.max(-90, lat - radius),
    Math.min(180, lon + radius),
    Math.min(90, lat + radius),
  ].map((v) => Number(v.toFixed(4)));
  const key = `${lat.toFixed(2)},${lon.toFixed(2)},${days},${radius}`;
  return { key, query: { lat, lon, days, radius, bbox } };
}

/** Pure normalisation of a STAC feature collection. */
export function normalizeSentinelFeatures(payload, collection) {
  const features = Array.isArray(payload?.features) ? payload.features : [];
  const items = [];
  for (const feature of features) {
    if (!feature || typeof feature !== 'object') continue;
    const props = feature.properties || {};
    const id = String(feature.id ?? props.id ?? '').trim();
    if (!id) continue;
    const datetime = props.datetime || null;
    const ms = datetime ? Date.parse(datetime) : NaN;
    const cloud = Number(props['eo:cloud_cover']);
    const bbox =
      Array.isArray(feature.bbox) && feature.bbox.length >= 4
        ? feature.bbox.slice(0, 4).map(Number)
        : null;
    const thumbnail =
      feature.assets?.thumbnail?.href ||
      feature.assets?.rendered_preview?.href ||
      feature.links?.find?.((link) => link?.rel === 'thumbnail')?.href ||
      null;
    items.push({
      id,
      collection: feature.collection || collection,
      platform:
        String(props.platform || props.constellation || '').trim() || null,
      datetime:
        datetime && Number.isFinite(ms) ? new Date(ms).toISOString() : null,
      cloudCover: Number.isFinite(cloud) ? cloud : null,
      bbox,
      thumbnail: typeof thumbnail === 'string' ? thumbnail : null,
    });
  }
  items.sort(
    (a, b) => (Date.parse(b.datetime) || 0) - (Date.parse(a.datetime) || 0),
  );
  const matched = Number(payload?.numberMatched ?? payload?.context?.matched);
  return {
    items: items.slice(0, MAX_FEATURES),
    total: Number.isFinite(matched) ? matched : items.length,
  };
}

function unavailable(nowMs, error = 'unavailable') {
  return {
    ok: false,
    source: SOURCE,
    scope: SCOPE,
    fetchedAt: new Date(nowMs).toISOString(),
    stale: false,
    degraded: true,
    error,
    query: null,
    upstream: null,
    total: 0,
    items: [],
    attempts: [],
  };
}

export function createSentinel({
  fetchImpl = globalThis.fetch,
  now = Date.now,
} = {}) {
  async function search(upstream, url, body) {
    const signal = AbortSignal.timeout(SENTINEL_TIMEOUT_MS);
    const res = await fetchImpl(url, {
      method: 'POST',
      signal,
      headers: {
        'user-agent': UA,
        accept: 'application/geo+json, application/json',
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const payload = await readResponseJsonCapped(res, MAX_BYTES, signal);
    if (!Array.isArray(payload?.features))
      throw new Error('invalid STAC payload');
    return payload;
  }

  function baseBody(query, collection) {
    const end = new Date(now());
    const start = new Date(end.getTime() - query.days * DAY_MS);
    return {
      collections: [collection],
      bbox: query.bbox,
      datetime: `${start.toISOString()}/${end.toISOString()}`,
      limit: MAX_FEATURES,
    };
  }

  async function queryUpstream(id, url, query) {
    const at = now();
    const attempts = [];
    for (const collection of COLLECTIONS) {
      try {
        const payload = await search(id, url, baseBody(query, collection));
        const feed = normalizeSentinelFeatures(payload, collection);
        attempts.push({
          upstream: id,
          collection,
          ok: true,
          count: feed.items.length,
          error: null,
        });
        if (feed.items.length > 0) {
          reportSourceResult(CAPABILITY, id, { ok: true, ms: now() - at });
          return {
            upstream: id,
            collection,
            total: feed.total,
            items: feed.items,
            attempts,
          };
        }
      } catch (error) {
        attempts.push({
          upstream: id,
          collection,
          ok: false,
          count: 0,
          error: error?.message || 'failed',
        });
        reportSourceResult(CAPABILITY, id, {
          ok: false,
          error: error?.message || String(error),
          ms: now() - at,
          cooldownMs: 60_000,
        });
        break;
      }
    }
    return { upstream: id, collection: null, total: 0, items: [], attempts };
  }

  async function load(key, at) {
    const [latStr, lonStr, daysStr, radiusStr] = key.split(',');
    const lat = Number(latStr);
    const lon = Number(lonStr);
    const days = Number(daysStr);
    const radius = Number(radiusStr);
    const bbox = [
      Math.max(-180, lon - radius),
      Math.max(-90, lat - radius),
      Math.min(180, lon + radius),
      Math.min(90, lat + radius),
    ].map((v) => Number(v.toFixed(4)));
    const query = { lat, lon, days, radius, bbox };

    const attempts = [];
    let found = await queryUpstream('element84', ELEMENT84_SEARCH, query);
    attempts.push(...found.attempts);

    if (found.items.length === 0) {
      // Element84 failed or had no scene: fall back to Copernicus with both
      // collections in one request (retry once; the endpoint occasionally
      // drops the first connection).
      let payload = null;
      let errorMsg = null;
      for (let attempt = 0; attempt < 2 && !payload; attempt += 1) {
        try {
          const end = new Date(at);
          const start = new Date(end.getTime() - days * DAY_MS);
          payload = await search('copernicus', COPERNICUS_SEARCH, {
            collections: COLLECTIONS,
            bbox,
            datetime: `${start.toISOString()}/${end.toISOString()}`,
            limit: MAX_FEATURES,
          });
        } catch (error) {
          errorMsg = error?.message || 'failed';
        }
      }
      if (payload) {
        const feed = normalizeSentinelFeatures(payload, COLLECTIONS[0]);
        reportSourceResult(CAPABILITY, 'copernicus-dataspace', {
          ok: true,
          ms: now() - at,
        });
        attempts.push({
          upstream: 'copernicus',
          collection: 'sentinel-2-l2a+sentinel-1-grd',
          ok: true,
          count: feed.items.length,
          error: null,
        });
        if (feed.items.length > 0) {
          found = {
            upstream: 'copernicus',
            collection: null,
            total: feed.total,
            items: feed.items,
            attempts: [],
          };
        }
      } else {
        reportSourceResult(CAPABILITY, 'copernicus-dataspace', {
          ok: false,
          error: errorMsg || 'failed',
          ms: now() - at,
          cooldownMs: 60_000,
        });
        attempts.push({
          upstream: 'copernicus',
          collection: 'sentinel-2-l2a+sentinel-1-grd',
          ok: false,
          count: 0,
          error: errorMsg || 'failed',
        });
      }
    }

    const anyOk = attempts.some((a) => a.ok);
    if (!anyOk) throw new Error('all Sentinel catalogue upstreams failed');

    return {
      ok: true,
      source: SOURCE,
      scope: SCOPE,
      fetchedAt: new Date(at).toISOString(),
      stale: false,
      degraded: false,
      partial: !found.items.length && anyOk,
      error: null,
      query,
      upstream: found.items.length ? found.upstream : null,
      total: found.total,
      items: found.items,
      attempts,
    };
  }

  const provider = createFeedProvider({
    load,
    now,
    ttlMs: TTL_MS,
    staleMs: STALE_MS,
    negTtlMs: 30_000,
    maxEntries: 32,
    source: null,
    capability: null,
    failure: ({ at, error }) =>
      unavailable(at, error?.message || 'unavailable'),
  });

  return {
    get: (key) => provider.get(key),
    _reset: () => provider._reset(),
  };
}

export function sentinelProxy(options = {}) {
  const provider = createSentinel(options);
  return createFeedProxy({
    name: 'sentinel-catalog',
    path: '/api/sentinel',
    source: SOURCE,
    provider,
    keyFromReq(req) {
      try {
        const url = new URL(req.url || '/', 'http://localhost');
        const { key } = parseSentinelQuery(url.searchParams);
        return { key };
      } catch (error) {
        return { key: 'invalid', error: error?.message || 'invalid query' };
      }
    },
  });
}
