/**
 * USGS earthquakes provider (keyless, public domain).
 *
 * Upstream: https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_day.geojson
 * Mounted at GET /api/earthquakes.
 */

import { readResponseJsonCapped } from '../common/http.js';
import { createResponseCache } from '../common/response-cache.js';
import { clientNetworkKey, makeRateLimiter } from '../common/rate-limit.js';
import { admitReadMethod } from '../common/method.js';
import { admitSameSiteKeyless } from '../common/same-site.js';
import { reportSourceResult } from '../common/source-chain.js';
import { USGS_QUAKES_TIMEOUT_MS } from '../common/timeouts.js';

const SOURCE = 'usgs-earthquakes';
const CAPABILITY = 'earthquakes';
const SCOPE = 'global 2.5+ / 24h';
const UPSTREAM_URL =
  'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_day.geojson';
const UA =
  'FlightWeb/0.1 (USGS earthquakes; https://github.com/PanYQ136/Flightweb)';
const MAX_BYTES = 1024 * 1024;
const TTL_MS = 120_000;
const STALE_MS = 900_000;
const NEG_TTL_MS = 30_000;
const MAX_ITEMS = 200;
const MAX_PLACE = 240;
const MAX_DATE_MS = 8.64e15;
const PAGER_ALERTS = new Set(['green', 'yellow', 'orange', 'red']);
const PRIORITY_ALERTS = new Set(['yellow', 'orange', 'red']);
const ALERT_RANK = Object.freeze({ red: 3, orange: 2, yellow: 1 });

function clean(value, max = 240) {
  const collapsed = String(value ?? '').replace(/\s+/g, ' ');
  const text = collapsed.trim();
  return text ? text.slice(0, max) : null;
}

function numOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'boolean') return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function isoOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const ms = typeof value === 'number' ? value : Date.parse(String(value));
  if (!Number.isFinite(ms) || ms <= 0 || Math.abs(ms) > MAX_DATE_MS) {
    return null;
  }
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** Pure projection of one USGS GeoJSON feature. Invalid geometry/time -> null. */
export function normalizeEarthquakeFeature(feature) {
  if (!feature || feature.type !== 'Feature') return null;
  const props = feature.properties;
  const coords = feature.geometry?.coordinates;
  if (!props || typeof props !== 'object' || !Array.isArray(coords)) {
    return null;
  }

  const lon = numOrNull(coords[0]);
  const lat = numOrNull(coords[1]);
  const timeMs = numOrNull(props.time);
  if (lon === null || lat === null || timeMs === null) return null;
  if (timeMs <= 0 || Math.abs(timeMs) > MAX_DATE_MS) return null;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;

  const id = clean(feature.id, 64) ?? clean(props.code, 64);
  if (!id) return null;

  const alert = clean(props.alert, 16)?.toLowerCase() || null;
  return {
    id,
    mag: numOrNull(props.mag),
    place: clean(props.place, MAX_PLACE),
    time: new Date(timeMs).toISOString(),
    updated: isoOrNull(props.updated),
    lat,
    lon,
    depthKm: numOrNull(coords[2]),
    tsunami: props.tsunami === 1 || props.tsunami === true ? 1 : 0,
    alert: alert && PAGER_ALERTS.has(alert) ? alert : null,
    sig: numOrNull(props.sig),
    type: clean(props.type, 40) || 'earthquake',
  };
}

function isPriority(item) {
  return (
    item.tsunami === 1 ||
    (item.mag !== null && item.mag >= 5) ||
    (item.alert !== null && PRIORITY_ALERTS.has(item.alert))
  );
}

function priorityCompare(a, b) {
  const magA = a.mag ?? -Infinity;
  const magB = b.mag ?? -Infinity;
  const magDiff = magA === magB ? 0 : magB - magA;
  return (
    b.tsunami - a.tsunami ||
    (ALERT_RANK[b.alert] || 0) - (ALERT_RANK[a.alert] || 0) ||
    magDiff ||
    Date.parse(b.time) - Date.parse(a.time)
  );
}

/**
 * Pure feed normalizer. Keeps all valid 2.5+ events up to MAX_ITEMS while
 * protecting tsunami / M5+ / yellow+ PAGER events before filling by recency.
 */
export function normalizeEarthquakeFeed(
  payload,
  { maxItems = MAX_ITEMS } = {},
) {
  const features = Array.isArray(payload?.features) ? payload.features : [];
  const all = [];
  let skipped = 0;
  for (const feature of features) {
    const item = normalizeEarthquakeFeature(feature);
    if (item) all.push(item);
    else skipped += 1;
  }
  all.sort((a, b) => Date.parse(b.time) - Date.parse(a.time));

  const priority = all.filter(isPriority);
  const rest = all.filter((item) => !isPriority(item));
  let selected;
  let preserved;
  if (priority.length > maxItems) {
    priority.sort(priorityCompare);
    selected = priority.slice(0, maxItems);
    preserved = selected.length;
  } else {
    preserved = priority.length;
    selected = [
      ...priority,
      ...rest.slice(0, Math.max(0, maxItems - priority.length)),
    ];
  }
  selected.sort((a, b) => Date.parse(b.time) - Date.parse(a.time));
  return {
    items: selected,
    totalUpstream: features.length,
    totalValid: all.length,
    skipped,
    preserved,
    truncated: all.length > selected.length,
  };
}

function unavailable(nowMs) {
  return {
    ok: false,
    source: SOURCE,
    scope: SCOPE,
    fetchedAt: new Date(nowMs).toISOString(),
    stale: false,
    degraded: true,
    error: 'unavailable',
    totals: { upstream: 0, returned: 0, skipped: 0, preserved: 0 },
    truncated: false,
    items: [],
  };
}

export function createEarthquakes({
  fetchImpl = globalThis.fetch,
  now = Date.now,
} = {}) {
  let cache = createResponseCache({ maxEntries: 4, now });
  let lastGood = null;

  async function fetchFeed() {
    const at = now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), USGS_QUAKES_TIMEOUT_MS);
    try {
      const res = await fetchImpl(UPSTREAM_URL, {
        signal: controller.signal,
        headers: {
          'user-agent': UA,
          accept: 'application/geo+json, application/json',
        },
      });
      if (!res.ok) throw new Error(`USGS HTTP ${res.status}`);
      const payload = await readResponseJsonCapped(
        res,
        MAX_BYTES,
        controller.signal,
      );
      if (!Array.isArray(payload?.features)) {
        throw new Error('USGS invalid feed');
      }
      const feed = normalizeEarthquakeFeed(payload);
      if (feed.totalUpstream === 0 || feed.totalValid === 0) {
        throw new Error('USGS empty feed');
      }
      const result = {
        ok: true,
        source: SOURCE,
        scope: SCOPE,
        fetchedAt: new Date(at).toISOString(),
        stale: false,
        degraded: false,
        error: null,
        totals: {
          upstream: feed.totalUpstream,
          returned: feed.items.length,
          skipped: feed.skipped,
          preserved: feed.preserved,
        },
        truncated: feed.truncated,
        items: feed.items,
      };
      reportSourceResult(CAPABILITY, SOURCE, { ok: true, ms: now() - at });
      lastGood = { data: result, at };
      return { result, ttlMs: TTL_MS, negative: false };
    } catch (error) {
      reportSourceResult(CAPABILITY, SOURCE, {
        ok: false,
        error: error?.message || String(error),
        ms: now() - at,
        cooldownMs: 30_000,
      });
      if (lastGood) {
        const remaining = STALE_MS - (now() - lastGood.at);
        if (remaining > 0) {
          return {
            result: {
              ...lastGood.data,
              stale: true,
              degraded: true,
              error: 'upstream_unavailable',
            },
            ttlMs: Math.min(NEG_TTL_MS, remaining),
            negative: true,
          };
        }
      }
      return {
        result: unavailable(now()),
        ttlMs: NEG_TTL_MS,
        negative: true,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async function get() {
    const hit = cache.get('feed');
    if (hit) return hit.data;
    const inflight = cache.inflightGet('feed');
    if (inflight) return inflight;
    const promise = fetchFeed()
      .then(({ result, ttlMs, negative }) => {
        cache.put('feed', result, { negative, ttlMs });
        return result;
      })
      .finally(() => cache.inflightDelete('feed'));
    cache.inflightSet('feed', promise);
    return promise;
  }

  function _reset() {
    cache = createResponseCache({ maxEntries: 4, now });
    lastGood = null;
  }

  return { get, _reset };
}

export function earthquakesProxy(options = {}) {
  const provider = createEarthquakes(options);
  const allow = makeRateLimiter({
    windowMs: 60_000,
    max: 30,
    globalMax: 120,
  });

  function install(server) {
    server.middlewares.use('/api/earthquakes', async (req, res) => {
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
            : JSON.stringify({ ok: false, error: 'Rate limit exceeded' }),
        );
        return;
      }
      req.resume?.();
      const result = await provider.get();
      const cacheControl =
        result.ok && !result.stale && !result.partial
          ? 'private, max-age=30'
          : 'no-store';
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': cacheControl,
        'x-content-type-options': 'nosniff',
        'x-source': SOURCE,
      });
      res.end(req.method === 'HEAD' ? undefined : JSON.stringify(result));
    });
  }

  return {
    name: 'usgs-earthquakes',
    configureServer: install,
    configurePreviewServer: install,
  };
}
