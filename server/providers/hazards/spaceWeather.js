/**
 * NOAA SWPC space-weather provider (keyless, public domain).
 *
 * Upstreams (all direct, services.swpc.noaa.gov):
 *  - Kp index      : /json/planetary_k_index_1m.json
 *  - SWPC alerts   : /products/alerts.json  (the legacy /json/alerts.json is 404)
 *  - GOES X-ray    : /json/goes/primary/xray-flares-latest.json
 * Mounted at GET /api/space-weather.
 */

import { readResponseJsonCapped } from '../common/http.js';
import { createFeedProvider, createFeedProxy } from '../common/feed-proxy.js';
import { reportSourceResult } from '../common/source-chain.js';
import { SPACE_WEATHER_TIMEOUT_MS } from '../common/timeouts.js';

const SOURCE = 'noaa-swpc';
const CAPABILITY = 'space-weather';
const SCOPE = 'global';
export const SWPC_KP_URL =
  'https://services.swpc.noaa.gov/json/planetary_k_index_1m.json';
export const SWPC_ALERTS_URL =
  'https://services.swpc.noaa.gov/products/alerts.json';
export const SWPC_FLARES_URL =
  'https://services.swpc.noaa.gov/json/goes/primary/xray-flares-latest.json';
const UA =
  'FlightWeb/0.1 (space weather; https://github.com/PanYQ136/Flightweb)';

const TTL_MS = 120_000;
const MAX_ALERTS = 10;
const MAX_ALERT_CHARS = 400;
const MAX_FLARES = 5;

/** Classify a Kp reading into G-scale buckets (NOAA scales). */
export function classifyKp(kp) {
  if (kp === null || kp === undefined || !Number.isFinite(Number(kp))) {
    return { key: 'unknown', level: 'Unknown', color: '#555555' };
  }
  const v = Number(kp);
  if (v >= 8) return { key: 'g5', level: 'Extreme (G5)', color: '#FF1744' };
  if (v >= 7) return { key: 'g4', level: 'Severe (G4)', color: '#FF3D3D' };
  if (v >= 6) return { key: 'g3', level: 'Strong (G3)', color: '#FF9500' };
  if (v >= 5) return { key: 'g2', level: 'Moderate (G2)', color: '#FFD700' };
  if (v >= 4) return { key: 'g1', level: 'Minor (G1)', color: '#FFD700' };
  if (v >= 3) return { key: 'unsettled', level: 'Unsettled', color: '#D4AF37' };
  return { key: 'quiet', level: 'Quiet', color: '#00E676' };
}

/** Pure Kp parsing: the newest reading wins. */
export function normalizeKp(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    const value = Number(row?.kp_index ?? row?.Kp);
    if (!Number.isFinite(value)) continue;
    return {
      value,
      time: normalizeTime(row?.time_tag),
    };
  }
  return null;
}

function normalizeTime(value) {
  if (!value) return null;
  const text = /Z$|[+-]\d\d:?\d\d$/.test(String(value))
    ? String(value)
    : `${value}Z`;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** Pure SWPC alerts projection: newest first, trimmed. */
export function normalizeAlerts(rows) {
  if (!Array.isArray(rows)) return [];
  const out = [];
  const seen = new Set();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const productId = String(row.product_id ?? '').trim();
    const message = String(row.message ?? '')
      .replace(/\r\n/g, '\n')
      .replace(/\n{2,}/g, '\n')
      .trim();
    if (!productId || !message) continue;
    const key = `${productId}|${row.issue_datetime ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: key,
      productId,
      issueTime: normalizeTime(row.issue_datetime),
      message: message.slice(0, MAX_ALERT_CHARS),
    });
  }
  out.sort(
    (a, b) => (Date.parse(b.issueTime) || 0) - (Date.parse(a.issueTime) || 0),
  );
  return out.slice(0, MAX_ALERTS);
}

/** Pure GOES X-ray flare projection. */
export function normalizeFlares(rows) {
  if (!Array.isArray(rows)) return [];
  const out = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const maxClass = String(row.max_class ?? '').trim();
    if (!maxClass) continue;
    out.push({
      class: maxClass,
      begin: normalizeTime(row.begin_time),
      peak: normalizeTime(row.max_time),
      end: normalizeTime(row.end_time),
    });
  }
  out.sort((a, b) => (Date.parse(b.peak) || 0) - (Date.parse(a.peak) || 0));
  return out.slice(0, MAX_FLARES);
}

function unavailable() {
  return {
    ok: false,
    source: SOURCE,
    scope: SCOPE,
    fetchedAt: new Date().toISOString(),
    stale: false,
    degraded: true,
    partial: false,
    error: 'unavailable',
    kp: { value: null, time: null, ...classifyKp(null) },
    alerts: [],
    flares: [],
    sources: {
      kp: { ok: false },
      alerts: { ok: false },
      flares: { ok: false },
    },
  };
}

export function createSpaceWeather({
  fetchImpl = globalThis.fetch,
  now = Date.now,
} = {}) {
  async function fetchJson(url, maxBytes) {
    const signal = AbortSignal.timeout(SPACE_WEATHER_TIMEOUT_MS);
    const res = await fetchImpl(url, {
      signal,
      headers: { 'user-agent': UA, accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`SWPC HTTP ${res.status}`);
    return readResponseJsonCapped(res, maxBytes, signal);
  }

  async function load(_key, at) {
    const [kpRes, alertsRes, flaresRes] = await Promise.allSettled([
      fetchJson(SWPC_KP_URL, 2 * 1024 * 1024),
      fetchJson(SWPC_ALERTS_URL, 2 * 1024 * 1024),
      fetchJson(SWPC_FLARES_URL, 512 * 1024),
    ]);

    const kpOk = kpRes.status === 'fulfilled';
    const alertsOk = alertsRes.status === 'fulfilled';
    const flaresOk = flaresRes.status === 'fulfilled';
    const okCount = [kpOk, alertsOk, flaresOk].filter(Boolean).length;
    if (okCount === 0) throw new Error('SWPC all endpoints failed');

    const kp = kpOk ? normalizeKp(kpRes.value) : null;
    const classification = classifyKp(kp?.value ?? null);
    const result = {
      ok: true,
      source: SOURCE,
      scope: SCOPE,
      fetchedAt: new Date(at).toISOString(),
      stale: false,
      degraded: false,
      partial: okCount < 3,
      error: null,
      kp: {
        value: kp?.value ?? null,
        time: kp?.time ?? null,
        ...classification,
      },
      alerts: alertsOk ? normalizeAlerts(alertsRes.value) : [],
      flares: flaresOk ? normalizeFlares(flaresRes.value) : [],
      sources: {
        kp: { ok: kpOk },
        alerts: { ok: alertsOk },
        flares: { ok: flaresOk },
      },
    };
    reportSourceResult(CAPABILITY, SOURCE, { ok: true, ms: now() - at });
    return result;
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
    failure: unavailable,
  });

  return {
    get: () => provider.get('global'),
    _reset: () => provider._reset(),
  };
}

export function spaceWeatherProxy(options = {}) {
  const provider = createSpaceWeather(options);
  return createFeedProxy({
    name: 'noaa-swpc',
    path: '/api/space-weather',
    source: SOURCE,
    provider,
  });
}
