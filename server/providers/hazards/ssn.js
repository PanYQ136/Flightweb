/**
 * Mexico SSN (Servicio Sismológico Nacional, UNAM) earthquake provider.
 *
 * Upstream: http://www.ssn.unam.mx/sismicidad/ultimos-utc/ (plain HTTP only;
 * the host refuses HTTPS). The page carries the last three days of located
 * quakes as `var epiData1d/2d/3d = [[date,time,lat,lon,depth,mag,place],…]`.
 * USGS lists few Mexican events below M4 while SSN locates dozens a day, so
 * this feed fills in the earthquakes layer south of the border.
 *
 * Node's global fetch intermittently fails against this plain-HTTP host, so
 * the request goes through node:http directly with redirect following.
 * Mounted at GET /api/ssn-quakes.
 */

import http from 'node:http';
import https from 'node:https';
import { createFeedProvider, createFeedProxy } from '../common/feed-proxy.js';
import { SSN_TIMEOUT_MS } from '../common/timeouts.js';

const SOURCE = 'ssn-mexico';
const CAPABILITY = 'earthquakes';
const SCOPE = 'Mexico M2.5+ / 24h';
export const SSN_PAGE = 'http://www.ssn.unam.mx/sismicidad/ultimos-utc/';
const UA =
  'FlightWeb/0.1 (Mexico SSN earthquakes; https://github.com/PanYQ136/Flightweb)';

const TTL_MS = 180_000;
const STALE_MS = 1_800_000;
const MAX_BYTES = 2 * 1024 * 1024;
const MIN_MAG = 2.5;
const DAY_MS = 86_400_000;

const ARRAY_RE = /var\s+epiData[123]d\s*=\s*(\[\]|\[\[[\s\S]*?\]\]);/g;
const BEARING = {
  NORTE: 'N',
  SUR: 'S',
  ESTE: 'E',
  OESTE: 'W',
  NORESTE: 'NE',
  NOROESTE: 'NW',
  SURESTE: 'SE',
  SUROESTE: 'SW',
};
const SMALL_WORDS = new Set(['de', 'del', 'la', 'las', 'los', 'el', 'y']);

function titleCase(text) {
  return text.toLowerCase().replace(/\p{L}+/gu, (word, offset) => {
    if (offset > 0 && SMALL_WORDS.has(word)) return word;
    return word[0].toUpperCase() + word.slice(1);
  });
}

/** "25 km al SUROESTE de CD HIDALGO, CHIS" -> "25 km SW of Cd Hidalgo, CHIS". */
export function ssnPlace(raw) {
  const text = String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  const match =
    /^(\d+(?:\.\d+)?) km al (\p{L}+) de (.+?)(?:, ?(\p{L}{2,5}))?$/u.exec(text);
  const bearing = match && BEARING[match[2].toUpperCase()];
  if (!match || !bearing) return text;
  return `${match[1]} km ${bearing} of ${titleCase(match[3].trim())}${match[4] ? `, ${match[4].toUpperCase()}` : ''}`;
}

function toNumber(value) {
  if (typeof value === 'string' && value.trim() === '') return NaN;
  if (typeof value !== 'number' && typeof value !== 'string') return NaN;
  return Number(value);
}

/**
 * Pure page parser: located quakes of M2.5+ in the last 24h, newest first.
 * Preliminary reports (`epiDataPre`) are deliberately ignored.
 */
export function readSsnPage(html, nowMs = Date.now()) {
  const quakes = new Map();
  for (const match of String(html ?? '').matchAll(ARRAY_RE)) {
    let rows;
    try {
      rows = JSON.parse(match[1]);
    } catch {
      continue;
    }
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (!Array.isArray(row) || row.length < 7) continue;
      const [date, clock, rawLat, rawLon, rawDepth, rawMag, where] = row;
      if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        continue;
      }
      if (typeof clock !== 'string' || !/^\d{1,2}:\d{2}:\d{2}$/.test(clock)) {
        continue;
      }
      if (typeof where !== 'string' || !where.trim()) continue;
      const time = Date.parse(`${date}T${clock.padStart(8, '0')}Z`);
      const lat = toNumber(rawLat);
      const lon = toNumber(rawLon);
      const depth = toNumber(rawDepth);
      const mag = toNumber(rawMag);
      if (![time, lat, lon, depth, mag].every(Number.isFinite)) continue;
      if (Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;
      if (depth < 0 || depth > 800) continue;
      if (mag < MIN_MAG || mag > 10) continue;
      if (time < nowMs - DAY_MS || time > nowMs + 60_000) continue;
      const id = `ssn-${time}-${lat},${lon}`;
      if (quakes.has(id)) continue;
      quakes.set(id, {
        id,
        mag,
        place: ssnPlace(where),
        time: new Date(time).toISOString(),
        lat,
        lon,
        depthKm: depth,
        tsunami: 0,
        alert: null,
        sig: null,
        type: 'earthquake',
        source: 'SSN',
      });
    }
  }
  return [...quakes.values()].sort(
    (a, b) => Date.parse(b.time) - Date.parse(a.time),
  );
}

/** Minimal GET with redirects, byte cap and hard timeout, via node:http(s). */
export function httpGetText(
  url,
  { maxBytes = MAX_BYTES, timeoutMs = SSN_TIMEOUT_MS, maxRedirects = 3 } = {},
) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    const request = (target, redirectsLeft) => {
      let parsed;
      try {
        parsed = new URL(target);
      } catch {
        finish(reject, new Error('SSN invalid URL'));
        return;
      }
      const client = parsed.protocol === 'https:' ? https : http;
      const req = client.get(
        parsed,
        {
          headers: {
            'user-agent': UA,
            accept: 'text/html,application/xhtml+xml',
            'accept-language': 'es-MX,es;q=0.9,en;q=0.5',
          },
          timeout: timeoutMs,
        },
        (res) => {
          const status = res.statusCode || 0;
          if (
            status >= 300 &&
            status < 400 &&
            res.headers.location &&
            redirectsLeft > 0
          ) {
            res.resume();
            const next = new URL(res.headers.location, parsed).toString();
            request(next, redirectsLeft - 1);
            return;
          }
          if (status < 200 || status >= 300) {
            res.resume();
            finish(reject, new Error(`SSN HTTP ${status}`));
            return;
          }
          const chunks = [];
          let total = 0;
          res.on('data', (chunk) => {
            total += chunk.length;
            if (total > maxBytes) {
              req.destroy();
              finish(reject, new Error('SSN page too large'));
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () =>
            finish(resolve, Buffer.concat(chunks).toString('utf8')),
          );
          res.on('error', (error) => finish(reject, error));
        },
      );
      req.on('timeout', () => {
        req.destroy();
        finish(reject, new Error('SSN timeout'));
      });
      req.on('error', (error) => finish(reject, error));
    };
    request(url, maxRedirects);
  });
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
    totals: { upstream: 0, returned: 0 },
    items: [],
  };
}

export function createSsnQuakes({
  fetchPage = httpGetText,
  now = Date.now,
} = {}) {
  async function load(_key, at) {
    const html = await fetchPage(SSN_PAGE, {
      maxBytes: MAX_BYTES,
      timeoutMs: SSN_TIMEOUT_MS,
    });
    if (typeof html !== 'string' || !html.includes('epiData')) {
      throw new Error('SSN page has no earthquake lists');
    }
    const items = readSsnPage(html, at);
    return {
      ok: true,
      source: SOURCE,
      scope: SCOPE,
      fetchedAt: new Date(at).toISOString(),
      stale: false,
      degraded: false,
      error: null,
      totals: { upstream: items.length, returned: items.length },
      items,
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

export function ssnQuakesProxy(options = {}) {
  const provider = createSsnQuakes(options);
  return createFeedProxy({
    name: 'ssn-mexico',
    path: '/api/ssn-quakes',
    source: SOURCE,
    provider,
  });
}
