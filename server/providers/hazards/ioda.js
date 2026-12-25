/**
 * Georgia Tech IODA internet-outage provider (keyless public API).
 *
 * Upstream: https://api.ioda.inetintel.cc.gatech.edu/v2/outages/events
 *   ?from=<now-24h>&until=<now>&entityType=country&limit=200
 * Country-level events are placed on a country centroid (ported from the
 * reference implementation's table) with a small deterministic jitter so
 * overlapping events at one country stay readable.
 * Mounted at GET /api/ioda.
 */

import { readResponseJsonCapped } from '../common/http.js';
import { createFeedProvider, createFeedProxy } from '../common/feed-proxy.js';
import { IODA_TIMEOUT_MS } from '../common/timeouts.js';

const SOURCE = 'ioda';
const CAPABILITY = 'internet-outages';
const SCOPE = 'country events / 24h';
export const IODA_API =
  'https://api.ioda.inetintel.cc.gatech.edu/v2/outages/events';
const UA =
  'FlightWeb/0.1 (IODA outages; https://github.com/PanYQ136/Flightweb)';

const TTL_MS = 300_000;
const STALE_MS = 1_800_000;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_ITEMS = 200;
const DAY_MS = 86_400_000;

/**
 * Approximate country centroids [lon, lat] keyed by ISO-3166 alpha-2.
 * Mirrors the reference implementation's IODA placement table.
 */
export const COUNTRY_CENTROIDS = Object.freeze({
  AF: [65, 33],
  AL: [20, 41],
  DZ: [3, 28],
  AO: [18.5, -12.5],
  AR: [-64, -34],
  AM: [45, 40],
  AU: [134, -25],
  AT: [14, 47.5],
  AZ: [50, 40.5],
  BD: [90, 24],
  BY: [28, 53],
  BE: [4, 50.8],
  BR: [-51, -10],
  BG: [25.5, 42.7],
  KH: [105, 12.5],
  CM: [12, 6],
  CA: [-96, 62],
  CL: [-71, -30],
  CN: [105, 35],
  CO: [-72, 4],
  CD: [24, -3],
  CG: [15.8, -0.2],
  HR: [16, 45.2],
  CU: [-79.5, 22],
  CZ: [15.5, 49.8],
  DK: [10, 56],
  EC: [-78.5, -2],
  EG: [30, 27],
  ET: [39.5, 9],
  FI: [26, 64],
  FR: [2, 46],
  DE: [10, 51],
  GH: [-1.5, 8],
  GR: [22, 39],
  GT: [-90.4, 15.5],
  HN: [-86.6, 14.8],
  HU: [19.5, 47],
  IN: [79, 22],
  ID: [120, -5],
  IR: [53, 32],
  IQ: [44, 33],
  IE: [-8, 53],
  IL: [34.8, 31.5],
  IT: [12.5, 42.8],
  JP: [138, 36],
  JO: [36.5, 31],
  KZ: [67, 48],
  KE: [38, 1],
  KW: [47.5, 29.5],
  LB: [35.8, 33.9],
  LY: [17, 27],
  LT: [24, 55.5],
  MG: [47, -19],
  MY: [112, 3],
  MX: [-102, 23.5],
  MA: [-6, 32],
  MZ: [35, -18.2],
  MM: [96.5, 22],
  NP: [84, 28.2],
  NL: [5.5, 52.5],
  NZ: [174, -41],
  NG: [8, 10],
  NO: [8, 62],
  PK: [70, 30],
  PS: [35.2, 31.9],
  PA: [-80, 9],
  PE: [-76, -10],
  PH: [122, 12.5],
  PL: [19.5, 52],
  PT: [-8, 39.5],
  RO: [25, 46],
  RU: [100, 60],
  SA: [45, 25],
  SN: [-14.5, 14.5],
  RS: [21, 44],
  SG: [103.8, 1.35],
  SK: [19.5, 48.7],
  ZA: [24, -29],
  KR: [128, 36],
  ES: [-4, 40],
  SD: [30, 15],
  SE: [16, 62],
  CH: [8, 47],
  SY: [38, 35],
  TW: [121, 23.7],
  TZ: [35, -6],
  TH: [101, 15],
  TR: [35, 39],
  UA: [32, 49],
  AE: [54, 24],
  GB: [-2, 54],
  US: [-97, 38],
  UZ: [65, 41.5],
  VE: [-66, 8],
  VN: [106, 16],
  YE: [48, 15.5],
  ZM: [28, -14],
  ZW: [30, -20],
});

/** Build the IODA events query for a 24h window ending at `nowMs`. */
export function iodaUrl(nowMs) {
  const until = Math.floor(nowMs / 1000);
  const from = until - 86400;
  return `${IODA_API}?from=${from}&until=${until}&entityType=country&limit=200`;
}

/** Pure projection of the IODA events payload. */
export function normalizeIodaEvents(payload, nowMs = Date.now()) {
  const events = Array.isArray(payload?.data) ? payload.data : [];
  const items = [];
  let skipped = 0;
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i];
    if (!event || typeof event !== 'object') {
      skipped += 1;
      continue;
    }
    const code = String(event.location ?? '').split('/')[1];
    const centroid = code ? COUNTRY_CENTROIDS[code] : null;
    if (!centroid) {
      skipped += 1;
      continue;
    }
    const startSec = Number(event.start);
    if (!Number.isFinite(startSec) || startSec <= 0) {
      skipped += 1;
      continue;
    }
    const durationSec = Number.isFinite(Number(event.duration))
      ? Math.max(0, Number(event.duration))
      : 0;
    const startMs = startSec * 1000;
    const endMs = startMs + durationSec * 1000;
    if (endMs < nowMs - DAY_MS) {
      skipped += 1;
      continue;
    }
    const jLng = (((i * 137.5) % 200) - 100) / 50;
    const jLat = (((i * 251.3) % 200) - 100) / 50;
    const [lng, lat] = centroid;
    items.push({
      id: `ioda-${code}-${i}`,
      country: code,
      countryName: String(event.location_name ?? code).slice(0, 80),
      lat: lat + jLat,
      lon: lng + jLng,
      score: Number.isFinite(Number(event.score)) ? Number(event.score) : 0,
      datasource: String(event.datasource ?? '').replace(/_/g, ' ') || null,
      start: new Date(startMs).toISOString(),
      end: durationSec > 0 ? new Date(endMs).toISOString() : null,
      durationMin: Math.round(durationSec / 60),
    });
  }
  items.sort((a, b) => (b.score || 0) - (a.score || 0));
  return {
    items: items.slice(0, MAX_ITEMS),
    totalUpstream: events.length,
    skipped,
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
    totals: { upstream: 0, returned: 0, skipped: 0 },
    items: [],
  };
}

export function createIoda({
  fetchImpl = globalThis.fetch,
  now = Date.now,
} = {}) {
  async function load(_key, at) {
    const signal = AbortSignal.timeout(IODA_TIMEOUT_MS);
    const res = await fetchImpl(iodaUrl(at), {
      signal,
      headers: { 'user-agent': UA, accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`IODA HTTP ${res.status}`);
    const payload = await readResponseJsonCapped(res, MAX_BYTES, signal);
    if (!Array.isArray(payload?.data)) throw new Error('IODA invalid payload');
    const feed = normalizeIodaEvents(payload, at);
    return {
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
      },
      items: feed.items,
    };
  }

  const provider = createFeedProvider({
    load,
    now,
    ttlMs: TTL_MS,
    staleMs: STALE_MS,
    negTtlMs: 30_000,
    maxEntries: 2,
    source: SOURCE,
    capability: CAPABILITY,
    failure: () => unavailable(now()),
  });

  return {
    get: () => provider.get('global'),
    _reset: () => provider._reset(),
  };
}

export function iodaProxy(options = {}) {
  const provider = createIoda(options);
  return createFeedProxy({
    name: 'ioda-outages',
    path: '/api/ioda',
    source: SOURCE,
    provider,
  });
}
