/**
 * Global hazard alerts provider: NASA EONET + GDACS RSS + NOAA/NWS active alerts.
 *
 * Every upstream is contacted directly (no aggregator/proxy in between):
 *  - EONET: https://eonet.gsfc.nasa.gov/api/v3/events?status=open&limit=200
 *  - GDACS: https://www.gdacs.org/xml/rss.xml
 *  - NWS  : https://api.weather.gov/alerts/active?status=actual
 *
 * Mounted at GET /api/hazard-alerts. One upstream failing degrades that source
 * only (`partial: true`); all three failing serves the stale last-good copy
 * (handled by createFeedProvider) or `ok: false`.
 */

import {
  readCappedResponseText,
  readResponseJsonCapped,
} from '../common/http.js';
import { createFeedProvider, createFeedProxy } from '../common/feed-proxy.js';
import { reportSourceResult } from '../common/source-chain.js';
import { HAZARD_ALERTS_TIMEOUT_MS } from '../common/timeouts.js';

const SOURCE = 'hazard-alerts';
const CAPABILITY = 'hazard-alerts';
export const EONET_URL =
  'https://eonet.gsfc.nasa.gov/api/v3/events?status=open&limit=200';
export const GDACS_URL = 'https://www.gdacs.org/xml/rss.xml';
export const NWS_URL = 'https://api.weather.gov/alerts/active?status=actual';
const UA =
  'FlightWeb/0.1 (hazard alerts; https://github.com/PanYQ136/Flightweb)';

const TTL_MS = 180_000;
const MAX_ITEMS = 400;
const MAX_EONET = 200;
const MAX_GDACS = 120;
const MAX_NWS = 200;

const GDACS_TYPES = {
  EQ: 'Earthquake',
  TC: 'Tropical Cyclone',
  FL: 'Flood',
  VO: 'Volcano',
  DR: 'Drought',
  WF: 'Wildfire',
  TS: 'Tsunami',
};

const SEVERITY_RANK = {
  red: 5,
  extreme: 5,
  orange: 4,
  severe: 4,
  moderate: 3,
  green: 2,
  minor: 2,
  unknown: 0,
};

function clean(value, max = 240) {
  const text = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return text ? text.slice(0, max) : null;
}

function decodeXmlEntities(value) {
  return String(value ?? '')
    .replace(/&amp;/g, '&')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
}

function gdacsTag(xml, tag) {
  const re = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i');
  return decodeXmlEntities(xml.match(re)?.[1] || '').trim();
}

/* ── EONET ─────────────────────────────────────────────────────────────── */

/** Pure EONET projection. Keeps events with at least one Point geometry. */
export function normalizeEonetEvents(payload) {
  const events = Array.isArray(payload?.events) ? payload.events : [];
  const items = [];
  let skipped = 0;
  for (const event of events) {
    if (!event || typeof event !== 'object') {
      skipped += 1;
      continue;
    }
    const geometry = Array.isArray(event.geometry) ? event.geometry : [];
    let latest = null;
    for (const g of geometry) {
      if (g?.type !== 'Point' || !Array.isArray(g.coordinates)) continue;
      const lon = Number(g.coordinates[0]);
      const lat = Number(g.coordinates[1]);
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
      if (Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;
      if (!latest || Date.parse(g.date) >= Date.parse(latest.date)) {
        latest = { lat, lon, date: g.date };
      }
    }
    const id = clean(event.id, 64);
    if (!latest || !id) {
      skipped += 1;
      continue;
    }
    const category = event.categories?.[0];
    items.push({
      id: `eonet-${id}`,
      source: 'eonet',
      title: clean(event.title, 160) || 'Natural Event',
      category: clean(category?.title, 60) || 'Event',
      categoryId: clean(category?.id, 40) || null,
      severity: null,
      lat: latest.lat,
      lon: latest.lon,
      time: isoOrNull(latest.date),
      url: clean(event.sources?.[0]?.url, 300) || clean(event.link, 300),
    });
  }
  items.sort((a, b) => (Date.parse(b.time) || 0) - (Date.parse(a.time) || 0));
  return {
    items: items.slice(0, MAX_EONET),
    totalUpstream: events.length,
    skipped,
  };
}

function isoOrNull(value) {
  const ms = Date.parse(String(value ?? ''));
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return new Date(ms).toISOString();
}

/* ── GDACS ─────────────────────────────────────────────────────────────── */

/**
 * Pure GDACS RSS projection. Items without coordinates or already closed
 * (`gdacs:iscurrent` false) are dropped; earthquake items are left to the
 * dedicated earthquakes layer so they are not drawn twice.
 */
export function normalizeGdacsRss(xml) {
  const text = String(xml ?? '');
  const blocks = text.match(/<item>[\s\S]*?<\/item>/gi) || [];
  const items = [];
  let skipped = 0;
  for (const block of blocks) {
    const type = gdacsTag(block, 'gdacs:eventtype').toUpperCase();
    const lat = Number(gdacsTag(block, 'geo:lat'));
    const lon = Number(gdacsTag(block, 'geo:long'));
    const isCurrent = gdacsTag(block, 'gdacs:iscurrent').toLowerCase();
    const alert = gdacsTag(block, 'gdacs:alertlevel').toLowerCase() || null;
    if (
      !type ||
      type === 'EQ' ||
      isCurrent === 'false' ||
      !Number.isFinite(lat) ||
      !Number.isFinite(lon) ||
      Math.abs(lat) > 90 ||
      Math.abs(lon) > 180
    ) {
      skipped += 1;
      continue;
    }
    const eventId = gdacsTag(block, 'gdacs:eventid') || clean(block.length, 16);
    const episodeId = gdacsTag(block, 'gdacs:episodeid');
    const name = gdacsTag(block, 'gdacs:eventname');
    const country = gdacsTag(block, 'gdacs:country');
    const typeLabel = GDACS_TYPES[type] || type;
    const titleParts = [typeLabel, name].filter(Boolean);
    if (country) titleParts.push(`· ${country}`);
    items.push({
      id: `gdacs-${type}-${eventId}${episodeId ? `-${episodeId}` : ''}`,
      source: 'gdacs',
      title: clean(
        titleParts.join(' ') || decodeXmlEntities(gdacsTag(block, 'title')),
        160,
      ),
      category: typeLabel,
      categoryId: type.toLowerCase(),
      severity: alert && alert in SEVERITY_RANK ? alert : null,
      lat,
      lon,
      time:
        isoOrNull(gdacsTag(block, 'gdacs:datemodified')) ||
        isoOrNull(gdacsTag(block, 'pubDate')) ||
        isoOrNull(gdacsTag(block, 'gdacs:fromdate')),
      url: clean(gdacsTag(block, 'link'), 300) || null,
    });
  }
  items.sort((a, b) => (Date.parse(b.time) || 0) - (Date.parse(a.time) || 0));
  return {
    items: items.slice(0, MAX_GDACS),
    totalUpstream: blocks.length,
    skipped,
  };
}

/* ── NWS ───────────────────────────────────────────────────────────────── */

function averageRing(ring) {
  if (!Array.isArray(ring) || ring.length === 0) return null;
  const points = ring.filter(
    (p) =>
      Array.isArray(p) &&
      Number.isFinite(Number(p[0])) &&
      Number.isFinite(Number(p[1])),
  );
  if (points.length === 0) return null;
  let sx = 0;
  let sy = 0;
  for (const p of points) {
    sx += Number(p[0]);
    sy += Number(p[1]);
  }
  const lon = sx / points.length;
  const lat = sy / points.length;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { lat, lon };
}

/** Representative lon/lat of an NWS alert geometry, or null. */
export function nwsRepresentativePoint(geometry) {
  if (!geometry || typeof geometry !== 'object') return null;
  if (geometry.type === 'Point' && Array.isArray(geometry.coordinates)) {
    return averageRing([geometry.coordinates]);
  }
  if (geometry.type === 'Polygon' && Array.isArray(geometry.coordinates)) {
    return averageRing(geometry.coordinates[0]);
  }
  if (geometry.type === 'MultiPolygon' && Array.isArray(geometry.coordinates)) {
    let best = null;
    let bestSize = -1;
    for (const polygon of geometry.coordinates) {
      const ring = Array.isArray(polygon?.[0]) ? polygon[0] : null;
      if (!ring || ring.length <= bestSize) continue;
      const point = averageRing(ring);
      if (point) {
        best = point;
        bestSize = ring.length;
      }
    }
    return best;
  }
  return null;
}

/** Pure NWS active-alert projection. Drops alerts without a usable geometry. */
export function normalizeNwsAlerts(payload) {
  const features = Array.isArray(payload?.features) ? payload.features : [];
  const items = [];
  let skipped = 0;
  for (const feature of features) {
    const props = feature?.properties;
    if (!props || typeof props !== 'object') {
      skipped += 1;
      continue;
    }
    const point = nwsRepresentativePoint(feature.geometry);
    if (!point) {
      skipped += 1;
      continue;
    }
    const id = clean(props.id, 120) || clean(feature.id, 120);
    if (!id) {
      skipped += 1;
      continue;
    }
    const severity = clean(props.severity, 20)?.toLowerCase() || null;
    items.push({
      id: `nws-${id}`,
      source: 'nws',
      title:
        clean(props.headline, 160) || clean(props.event, 120) || 'NWS Alert',
      category: clean(props.event, 80) || 'Weather Alert',
      categoryId: 'nws',
      severity: severity && severity in SEVERITY_RANK ? severity : null,
      lat: point.lat,
      lon: point.lon,
      time: isoOrNull(props.sent) || isoOrNull(props.effective),
      url: clean(props['@id'], 300) || clean(props.id, 300),
    });
  }
  items.sort((a, b) => {
    const rank =
      (SEVERITY_RANK[b.severity] || 0) - (SEVERITY_RANK[a.severity] || 0);
    return rank || (Date.parse(b.time) || 0) - (Date.parse(a.time) || 0);
  });
  const selected = items.slice(0, MAX_NWS);
  return {
    items: selected,
    totalUpstream: features.length,
    skipped,
  };
}

/* ── merged provider ───────────────────────────────────────────────────── */

function severityOf(item) {
  return SEVERITY_RANK[item.severity] || 0;
}

function unavailableResult() {
  return {
    ok: false,
    source: SOURCE,
    scope: 'global',
    fetchedAt: new Date().toISOString(),
    stale: false,
    degraded: true,
    partial: false,
    error: 'unavailable',
    sources: {
      eonet: { ok: false, count: 0, error: 'unavailable' },
      gdacs: { ok: false, count: 0, error: 'unavailable' },
      nws: { ok: false, count: 0, error: 'unavailable' },
    },
    totals: { upstream: 0, returned: 0, skipped: 0 },
    items: [],
  };
}

export function createHazardAlerts({
  fetchImpl = globalThis.fetch,
  now = Date.now,
} = {}) {
  async function fetchText(url, accept, maxBytes) {
    const signal = AbortSignal.timeout(HAZARD_ALERTS_TIMEOUT_MS);
    const res = await fetchImpl(url, {
      signal,
      headers: { 'user-agent': UA, accept },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { tooLarge, text } = await readCappedResponseText(
      res,
      maxBytes,
      signal,
    );
    if (tooLarge) throw new Error('response too large');
    return text;
  }

  async function fetchJson(url, accept, maxBytes) {
    const signal = AbortSignal.timeout(HAZARD_ALERTS_TIMEOUT_MS);
    const res = await fetchImpl(url, {
      signal,
      headers: { 'user-agent': UA, accept },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return readResponseJsonCapped(res, maxBytes, signal);
  }

  async function loadSource(id, task) {
    const at = now();
    try {
      const items = await task();
      reportSourceResult(CAPABILITY, id, { ok: true, ms: now() - at });
      return { ok: true, items, error: null };
    } catch (error) {
      reportSourceResult(CAPABILITY, id, {
        ok: false,
        error: error?.message || String(error),
        ms: now() - at,
        cooldownMs: 60_000,
      });
      return { ok: false, items: [], error: error?.message || 'unavailable' };
    }
  }

  async function load(_key, at) {
    const [eonet, gdacs, nws] = await Promise.all([
      loadSource('nasa-eonet', async () => {
        const payload = await fetchJson(
          EONET_URL,
          'application/json',
          2 * 1024 * 1024,
        );
        const feed = normalizeEonetEvents(payload);
        return feed.items;
      }),
      loadSource('gdacs', async () => {
        const xml = await fetchText(
          GDACS_URL,
          'application/rss+xml, application/xml, text/xml',
          2 * 1024 * 1024,
        );
        if (!/<item>/i.test(xml)) throw new Error('GDACS empty feed');
        return normalizeGdacsRss(xml).items;
      }),
      loadSource('nws-alerts', async () => {
        const payload = await fetchJson(
          NWS_URL,
          'application/geo+json, application/json',
          16 * 1024 * 1024,
        );
        if (!Array.isArray(payload?.features)) {
          throw new Error('NWS invalid feed');
        }
        return normalizeNwsAlerts(payload).items;
      }),
    ]);

    const okCount = [eonet, gdacs, nws].filter((s) => s.ok).length;
    if (okCount === 0) throw new Error('all hazard alert upstreams failed');

    const merged = [
      ...eonet.items.map((item) => ({ ...item, origin: 'eonet' })),
      ...gdacs.items.map((item) => ({ ...item, origin: 'gdacs' })),
      ...nws.items.map((item) => ({ ...item, origin: 'nws' })),
    ];
    merged.sort((a, b) => {
      const rank = severityOf(b) - severityOf(a);
      return rank || (Date.parse(b.time) || 0) - (Date.parse(a.time) || 0);
    });
    const items = merged.slice(0, MAX_ITEMS);

    return {
      ok: true,
      source: SOURCE,
      scope: 'global',
      fetchedAt: new Date(at).toISOString(),
      stale: false,
      degraded: false,
      partial: okCount < 3,
      error: null,
      sources: {
        eonet: { ok: eonet.ok, count: eonet.items.length, error: eonet.error },
        gdacs: { ok: gdacs.ok, count: gdacs.items.length, error: gdacs.error },
        nws: { ok: nws.ok, count: nws.items.length, error: nws.error },
      },
      totals: {
        upstream: eonet.items.length + gdacs.items.length + nws.items.length,
        returned: items.length,
        skipped: merged.length - items.length,
      },
      items,
    };
  }

  const provider = createFeedProvider({
    load,
    now,
    ttlMs: TTL_MS,
    staleMs: 1_800_000,
    negTtlMs: 30_000,
    maxEntries: 2,
    source: null,
    capability: null,
    failure: unavailableResult,
  });

  return {
    get: () => provider.get('global'),
    _reset: () => provider._reset(),
  };
}

export function hazardAlertsProxy(options = {}) {
  const provider = createHazardAlerts(options);
  return createFeedProxy({
    name: 'hazard-alerts',
    path: '/api/hazard-alerts',
    source: SOURCE,
    provider,
  });
}
