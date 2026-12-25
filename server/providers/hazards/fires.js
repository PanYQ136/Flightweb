/**
 * NASA FIRMS active-fire provider (keyless public CSV).
 *
 * Upstream: https://firms.modaps.eosdis.nasa.gov/data/active_fire/modis-c6.1/csv/MODIS_C6_1_Global_24h.csv
 * (MODIS C6.1 global 24h; the VIIRS C2 24h CSV is header-only when probed).
 * Mounted at GET /api/fires.
 */

import { readCappedResponseText } from '../common/http.js';
import { createFeedProvider, createFeedProxy } from '../common/feed-proxy.js';
import { FIRMS_TIMEOUT_MS } from '../common/timeouts.js';

const SOURCE = 'nasa-firms';
const CAPABILITY = 'fires';
const SCOPE = 'global MODIS 24h';
export const FIRMS_URL =
  'https://firms.modaps.eosdis.nasa.gov/data/active_fire/modis-c6.1/csv/MODIS_C6_1_Global_24h.csv';
const UA = 'FlightWeb/0.1 (FIRMS fires; https://github.com/PanYQ136/Flightweb)';

const TTL_MS = 300_000;
const STALE_MS = 1_800_000;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_ITEMS = 2500;
const MIN_CONFIDENCE = 30;

function toIso(dateText, timeText) {
  const date = String(dateText ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const digits = String(timeText ?? '')
    .trim()
    .padStart(4, '0');
  if (!/^\d{1,4}$/.test(digits)) return null;
  const hh = digits.slice(0, digits.length - 2).padStart(2, '0');
  const mm = digits.slice(-2);
  const ms = Date.parse(`${date}T${hh}:${mm}:00Z`);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function parseConfidence(raw) {
  const text = String(raw ?? '')
    .trim()
    .toLowerCase();
  if (text === 'l') return 30;
  if (text === 'n') return 60;
  if (text === 'h') return 90;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

/** Pure CSV projection -> normalised hotspot list sorted by FRP desc. */
export function normalizeFirmsCsv(csv) {
  const lines = String(csv ?? '')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '');
  if (lines.length < 2) {
    return { items: [], totalUpstream: 0, skipped: 0, truncated: false };
  }
  const header = lines[0].split(',').map((h) => h.trim().toLowerCase());
  const idx = {
    lat: header.indexOf('latitude'),
    lon: header.indexOf('longitude'),
    brightness: header.indexOf('brightness'),
    frp: header.indexOf('frp'),
    confidence: header.indexOf('confidence'),
    date: header.indexOf('acq_date'),
    time: header.indexOf('acq_time'),
    satellite: header.indexOf('satellite'),
    daynight: header.indexOf('daynight'),
  };
  if (idx.lat < 0 || idx.lon < 0) {
    throw new Error('FIRMS missing latitude/longitude columns');
  }

  const all = [];
  let skipped = 0;
  for (let i = 1; i < lines.length; i += 1) {
    const cols = lines[i].split(',');
    const lat = Number(cols[idx.lat]);
    const lon = Number(cols[idx.lon]);
    if (
      !Number.isFinite(lat) ||
      !Number.isFinite(lon) ||
      Math.abs(lat) > 90 ||
      Math.abs(lon) > 180
    ) {
      skipped += 1;
      continue;
    }
    const confidence =
      idx.confidence >= 0 ? parseConfidence(cols[idx.confidence]) : null;
    if (confidence !== null && confidence < MIN_CONFIDENCE) {
      skipped += 1;
      continue;
    }
    const time =
      idx.date >= 0
        ? toIso(cols[idx.date], idx.time >= 0 ? cols[idx.time] : null)
        : null;
    const frp = idx.frp >= 0 ? Number(cols[idx.frp]) : null;
    const brightness =
      idx.brightness >= 0 ? Number(cols[idx.brightness]) : null;
    all.push({
      id: `firms-${Math.round(lat * 1000)}-${Math.round(lon * 1000)}-${time || i}`,
      lat,
      lon,
      brightness: Number.isFinite(brightness) ? brightness : null,
      frp: Number.isFinite(frp) ? frp : null,
      confidence,
      satellite:
        idx.satellite >= 0 ? cols[idx.satellite]?.trim() || null : null,
      daynight: idx.daynight >= 0 ? cols[idx.daynight]?.trim() || null : null,
      time,
    });
  }
  all.sort((a, b) => (b.frp ?? 0) - (a.frp ?? 0));
  const items = all.slice(0, MAX_ITEMS);
  return {
    items,
    totalUpstream: lines.length - 1,
    skipped,
    truncated: all.length > items.length,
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
    truncated: false,
    items: [],
  };
}

export function createFires({
  fetchImpl = globalThis.fetch,
  now = Date.now,
} = {}) {
  async function load(_key, at) {
    const signal = AbortSignal.timeout(FIRMS_TIMEOUT_MS);
    const res = await fetchImpl(FIRMS_URL, {
      signal,
      headers: { 'user-agent': UA, accept: 'text/csv' },
    });
    if (!res.ok) throw new Error(`FIRMS HTTP ${res.status}`);
    const { tooLarge, text } = await readCappedResponseText(
      res,
      MAX_BYTES,
      signal,
    );
    if (tooLarge) throw new Error('FIRMS response too large');
    const feed = normalizeFirmsCsv(text);
    if (feed.totalUpstream === 0) throw new Error('FIRMS empty feed');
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
      truncated: feed.truncated,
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

export function firesProxy(options = {}) {
  const provider = createFires(options);
  return createFeedProxy({
    name: 'nasa-firms',
    path: '/api/fires',
    source: SOURCE,
    provider,
  });
}
