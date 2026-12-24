/**
 * NOAA AWC SIGMET provider (keyless, public domain).
 *
 * Upstreams (both keyless JSON):
 *  - https://aviationweather.gov/api/data/isigmet?format=json  (international SIGMETs)
 *  - https://aviationweather.gov/api/data/airsigmet?format=json (CONUS domestic SIGMETs)
 * Mounted at GET /api/sigmet.
 */

import { readResponseJsonCapped } from '../common/http.js';
import { createResponseCache } from '../common/response-cache.js';
import { clientNetworkKey, makeRateLimiter } from '../common/rate-limit.js';
import { admitReadMethod } from '../common/method.js';
import { admitSameSiteKeyless } from '../common/same-site.js';
import { reportSourceResult } from '../common/source-chain.js';
import { AWC_SIGMET_TIMEOUT_MS } from '../common/timeouts.js';

const SOURCE = 'awc-sigmet';
const CAPABILITY = 'aviation-hazards';
const SCOPE = 'international SIGMET + CONUS domestic SIGMET';
const ISIG_URL = 'https://aviationweather.gov/api/data/isigmet?format=json';
const AIRSIG_URL = 'https://aviationweather.gov/api/data/airsigmet?format=json';
const UA =
  'FlightWeb/0.1 (NOAA AWC SIGMET; https://github.com/PanYQ136/Flightweb)';
const MAX_BYTES = 1024 * 1024;
const MAX_DATE_MS = 8.64e15;
const TTL_MS = 120_000;
const STALE_MS = 900_000;
const NEG_TTL_MS = 30_000;
const MAX_SERIES = 40;
const HAZARD_GROUP = Object.freeze({
  VA: 'VA',
  TURB: 'TURB',
  TS: 'TS',
  ICE: 'ICE',
  MTW: 'MTW',
  CONVECTIVE: 'TS',
});
const COMPASS_DEG = Object.freeze({
  N: 0,
  NNE: 22.5,
  NE: 45,
  ENE: 67.5,
  E: 90,
  ESE: 112.5,
  SE: 135,
  SSE: 157.5,
  S: 180,
  SSW: 202.5,
  SW: 225,
  WSW: 247.5,
  W: 270,
  WNW: 292.5,
  NW: 315,
  NNW: 337.5,
});

function clean(value, max = 160) {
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

function isoFromSeconds(value) {
  const sec = numOrNull(value);
  if (sec === null || sec <= 0) return null;
  const ms = sec * 1000;
  if (Math.abs(ms) > MAX_DATE_MS) return null;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function movementValue(row) {
  const move = clean(row.movementDir, 16);
  if (move && move !== '-') return move;
  const dir = clean(row.dir, 16);
  return dir && dir !== '-' ? dir : null;
}

function directionDeg(row) {
  const value = movementValue(row);
  if (value === null) return null;
  const numeric = numOrNull(value);
  // directionDeg is the movement direction (toward), not meteorological "from".
  if (numeric !== null) return ((numeric % 360) + 360) % 360;
  const raw = clean(value, 8)?.toUpperCase();
  if (!raw) return null;
  return Object.hasOwn(COMPASS_DEG, raw) ? COMPASS_DEG[raw] : null;
}

function altitudeRange(source, row) {
  if (source === 'isigmet') {
    return { baseFt: numOrNull(row.base), topFt: numOrNull(row.top) };
  }
  const low1 = numOrNull(row.altitudeLow1);
  const low2 = numOrNull(row.altitudeLow2);
  const hi1 = numOrNull(row.altitudeHi1);
  const hi2 = numOrNull(row.altitudeHi2);
  const lows = [low1, low2].filter((v) => v !== null);
  const highs = [hi1, hi2].filter((v) => v !== null);
  return {
    baseFt: lows.length ? Math.min(...lows) : null,
    topFt: highs.length ? Math.max(...highs) : null,
  };
}

function isPoint(value) {
  if (Array.isArray(value)) {
    if (value.length < 2) return false;
    const a = value[0];
    const b = value[1];
    const scalar = (v) =>
      v === null || typeof v === 'number' || typeof v === 'string';
    return scalar(a) && scalar(b);
  }
  return (
    value !== null &&
    typeof value === 'object' &&
    ('lon' in value || 'lat' in value)
  );
}

/** Validates one ring; rejects antimeridian / invalid / degenerate rings. */
function normalizeRing(rawRing) {
  if (!Array.isArray(rawRing) || rawRing.length === 0) {
    return { ok: false, reason: 'degenerate' };
  }
  const pts = [];
  for (const point of rawRing) {
    const isArr = Array.isArray(point);
    const lon = numOrNull(isArr ? point[0] : point?.lon);
    const lat = numOrNull(isArr ? point[1] : point?.lat);
    if (lon === null || lat === null) {
      return { ok: false, reason: 'degenerate' };
    }
    if (Math.abs(lon) > 180) return { ok: false, reason: 'dateline' };
    if (Math.abs(lat) > 90) return { ok: false, reason: 'degenerate' };
    const prev = pts[pts.length - 1];
    if (
      prev &&
      Math.abs(prev[0] - lon) < 1e-9 &&
      Math.abs(prev[1] - lat) < 1e-9
    ) {
      continue;
    }
    pts.push([lon, lat]);
  }
  if (pts.length < 3) return { ok: false, reason: 'degenerate' };

  for (let i = 0; i < pts.length; i += 1) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    if (Math.abs(b[0] - a[0]) > 180) return { ok: false, reason: 'dateline' };
  }

  const first = pts[0];
  const last = pts[pts.length - 1];
  if (
    Math.abs(first[0] - last[0]) > 1e-9 ||
    Math.abs(first[1] - last[1]) > 1e-9
  ) {
    pts.push([first[0], first[1]]);
  }
  const unique = new Set(
    pts.slice(0, -1).map(([lon, lat]) => `${lon.toFixed(6)},${lat.toFixed(6)}`),
  );
  if (unique.size < 3) return { ok: false, reason: 'degenerate' };

  let area2 = 0;
  for (let i = 0; i < pts.length - 1; i += 1) {
    area2 += pts[i][0] * pts[i + 1][1] - pts[i + 1][0] * pts[i][1];
  }
  if (Math.abs(area2) < 1e-12) return { ok: false, reason: 'degenerate' };
  return { ok: true, ring: pts };
}

function normalizeGeometry(coords) {
  if (!Array.isArray(coords) || coords.length === 0) {
    return { polygons: [], skippedRings: 0, datelineSkipped: 0 };
  }
  const first = coords[0];
  const nested = Array.isArray(first) && !isPoint(first);
  const rawRings = nested ? coords : [coords];
  const polygons = [];
  let skippedRings = 0;
  let datelineSkipped = 0;
  for (const rawRing of rawRings) {
    const result = normalizeRing(rawRing);
    if (result.ok) {
      polygons.push(result.ring);
    } else {
      skippedRings += 1;
      if (result.reason === 'dateline') datelineSkipped += 1;
    }
  }
  return { polygons, skippedRings, datelineSkipped };
}

function sanitizeId(value) {
  const cleaned = String(value || '')
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9._-]+/g, '_');
  return cleaned.replace(/^_+|_+$/g, '').slice(0, MAX_SERIES);
}

export function normalizeSigmetRow(source, row) {
  const empty = { item: null, skippedRings: 0, datelineSkipped: 0 };
  if (!row || typeof row !== 'object') return empty;
  const station = clean(row.icaoId, 8)?.toUpperCase();
  const validFromSec = numOrNull(row.validTimeFrom);
  const validFrom = isoFromSeconds(validFromSec);
  if (!station || validFromSec === null || !validFrom) return empty;

  const geometry = normalizeGeometry(row.coords);
  if (geometry.polygons.length === 0) {
    return {
      item: null,
      skippedRings: geometry.skippedRings,
      datelineSkipped: geometry.datelineSkipped,
    };
  }

  const hazard = clean(row.hazard, 24)?.toUpperCase() || 'UNKNOWN';
  const hazardGroup = HAZARD_GROUP[hazard] || 'OTHER';
  const { baseFt, topFt } = altitudeRange(source, row);
  const series = clean(row.seriesId, MAX_SERIES);
  const firId = clean(row.firId, 8)?.toUpperCase() || null;
  const baseId = [
    'awc',
    source,
    station,
    sanitizeId(firId) || 'x',
    sanitizeId(series) || 'x',
    hazard,
    Math.round(validFromSec),
  ].join(':');
  const movement = movementValue(row);
  return {
    item: {
      id: baseId,
      source,
      kind: 'SIGMET',
      hazard,
      hazardGroup,
      station,
      firId,
      firName: clean(row.firName, 120),
      series,
      qualifier: clean(row.qualifier, 160),
      validFrom,
      validTo: isoFromSeconds(row.validTimeTo),
      baseFt,
      topFt,
      directionDeg: directionDeg(row),
      dirRaw: clean(movement, 16),
      speedKt: numOrNull(row.spd) ?? numOrNull(row.movementSpd),
      polygons: geometry.polygons,
    },
    skippedRings: geometry.skippedRings,
    datelineSkipped: geometry.datelineSkipped,
  };
}

export function normalizeSigmetFeeds({ isigmet = [], airsigmet = [] } = {}) {
  const candidates = [];
  let skipped = 0;
  let skippedRings = 0;
  let datelineSkipped = 0;

  function add(source, rows) {
    if (!Array.isArray(rows)) return;
    for (const row of rows) {
      const result = normalizeSigmetRow(source, row);
      skippedRings += result.skippedRings;
      datelineSkipped += result.datelineSkipped;
      if (!result.item) {
        skipped += 1;
        continue;
      }
      candidates.push({ baseId: result.item.id, item: result.item });
    }
  }

  add('isigmet', isigmet);
  add('airsigmet', airsigmet);
  const sigKey = (item) =>
    [
      item.validTo ?? '',
      item.baseFt ?? '',
      item.topFt ?? '',
      item.qualifier ?? '',
      item.polygons[0]?.[0]?.join(',') ?? '',
    ].join('|');
  candidates.sort(
    (a, b) =>
      Date.parse(b.item.validFrom) - Date.parse(a.item.validFrom) ||
      a.item.source.localeCompare(b.item.source) ||
      a.baseId.localeCompare(b.baseId) ||
      sigKey(a.item).localeCompare(sigKey(b.item)),
  );

  const items = [];
  const seen = new Map();
  for (const { baseId, item } of candidates) {
    const count = seen.get(baseId) || 0;
    seen.set(baseId, count + 1);
    if (count > 0) item.id = `${baseId}:${count}`;
    items.push(item);
  }
  return {
    items,
    totalUpstream:
      (Array.isArray(isigmet) ? isigmet.length : 0) +
      (Array.isArray(airsigmet) ? airsigmet.length : 0),
    skipped,
    skippedRings,
    datelineSkipped,
  };
}

function shortErrorCode(error) {
  if (!error) return 'upstream_error';
  if (error.name === 'AbortError' || error.name === 'TimeoutError') {
    return 'timeout';
  }
  const message = String(error.message || '');
  const http = message.match(/HTTP (\d{3})/);
  if (http) return `http_${http[1]}`;
  if (message.includes('non-array')) return 'invalid_shape';
  return 'upstream_error';
}

function unavailable(nowMs, upstreams) {
  return {
    ok: false,
    source: SOURCE,
    scope: SCOPE,
    fetchedAt: new Date(nowMs).toISOString(),
    stale: false,
    degraded: true,
    partial: false,
    error: 'unavailable',
    upstreams,
    totals: {
      upstream: 0,
      returned: 0,
      skipped: 0,
      skippedRings: 0,
      datelineSkipped: 0,
    },
    items: [],
  };
}

export function createSigmet({
  fetchImpl = globalThis.fetch,
  now = Date.now,
} = {}) {
  let cache = createResponseCache({ maxEntries: 4, now });
  let lastGood = null;

  async function fetchOne(key, url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), AWC_SIGMET_TIMEOUT_MS);
    try {
      const res = await fetchImpl(url, {
        signal: controller.signal,
        headers: { 'user-agent': UA, accept: 'application/json' },
      });
      if (!res.ok) throw new Error(`${key} HTTP ${res.status}`);
      const body = await readResponseJsonCapped(
        res,
        MAX_BYTES,
        controller.signal,
      );
      if (!Array.isArray(body)) throw new Error(`${key} non-array`);
      return { ok: true, rows: body, error: null, rawError: null };
    } catch (error) {
      return {
        ok: false,
        rows: [],
        error: shortErrorCode(error),
        rawError: error?.message || String(error),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchCombined() {
    const at = now();
    const [isig, air] = await Promise.all([
      fetchOne('isigmet', ISIG_URL),
      fetchOne('airsigmet', AIRSIG_URL),
    ]);
    const upstreams = {
      isigmet: { ok: isig.ok, count: isig.rows.length, error: isig.error },
      airsigmet: { ok: air.ok, count: air.rows.length, error: air.error },
    };
    const complete = isig.ok && air.ok;
    const anyOk = isig.ok || air.ok;
    const feed = normalizeSigmetFeeds({
      isigmet: isig.rows,
      airsigmet: air.rows,
    });
    const usableShape = feed.totalUpstream === 0 || feed.items.length > 0;

    if (anyOk && usableShape) {
      const result = {
        ok: true,
        source: SOURCE,
        scope: SCOPE,
        fetchedAt: new Date(at).toISOString(),
        stale: false,
        degraded: !complete,
        partial: !complete,
        error: complete ? null : 'partial_upstream_failure',
        upstreams,
        totals: {
          upstream: feed.totalUpstream,
          returned: feed.items.length,
          skipped: feed.skipped,
          skippedRings: feed.skippedRings,
          datelineSkipped: feed.datelineSkipped,
        },
        items: feed.items,
      };
      if (complete) {
        reportSourceResult(CAPABILITY, SOURCE, { ok: true, ms: now() - at });
        lastGood = { data: result, at };
      } else {
        const failed = [];
        if (!isig.ok) failed.push('isigmet');
        if (!air.ok) failed.push('airsigmet');
        reportSourceResult(CAPABILITY, SOURCE, {
          ok: false,
          error: `partial_upstream_failure:${failed.join(',')}`,
          ms: now() - at,
          cooldownMs: 30_000,
        });
      }
      return {
        result,
        ttlMs: complete ? TTL_MS : NEG_TTL_MS,
        negative: !complete,
      };
    }

    const rawErrors = [isig.rawError, air.rawError].filter(Boolean);
    reportSourceResult(CAPABILITY, SOURCE, {
      ok: false,
      error: anyOk
        ? 'invalid_shape'
        : rawErrors.join('; ') || 'upstream_unavailable',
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
            partial: false,
            error: 'upstream_unavailable',
            upstreams,
          },
          ttlMs: Math.min(NEG_TTL_MS, remaining),
          negative: true,
        };
      }
    }
    return {
      result: unavailable(now(), upstreams),
      ttlMs: NEG_TTL_MS,
      negative: true,
    };
  }

  async function get() {
    const hit = cache.get('feed');
    if (hit) return hit.data;
    const inflight = cache.inflightGet('feed');
    if (inflight) return inflight;
    const promise = fetchCombined()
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

export function sigmetProxy(options = {}) {
  const provider = createSigmet(options);
  const allow = makeRateLimiter({
    windowMs: 60_000,
    max: 30,
    globalMax: 120,
  });

  function install(server) {
    server.middlewares.use('/api/sigmet', async (req, res) => {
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
    name: 'awc-sigmet',
    configureServer: install,
    configurePreviewServer: install,
  };
}
