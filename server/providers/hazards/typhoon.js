/**
 * NOAA NHC active-storms proxy (keyless, public domain).
 *
 * Upstream: https://www.nhc.noaa.gov/CurrentStorms.json
 * Mounted at GET /api/typhoon.
 *
 * The upstream file sends no CORS headers, so the browser cannot fetch it
 * directly. This same-origin route returns only a whitelisted storm shape;
 * an upstream failure is answered with a non-2xx status + JSON error (never
 * a fake empty 200 list) so the UI can tell "no active storms" apart from
 * "the storm feed is unavailable".
 *
 * Coverage: NHC publishes Atlantic and eastern/central Pacific systems only;
 * western-Pacific typhoons are monitored by CMA/JTWC, not this feed.
 */

import { readResponseJsonCapped } from '../common/http.js';
import { createResponseCache } from '../common/response-cache.js';
import { clientNetworkKey, makeRateLimiter } from '../common/rate-limit.js';
import { admitReadMethod } from '../common/method.js';
import { admitSameSiteKeyless } from '../common/same-site.js';
import { reportSourceResult } from '../common/source-chain.js';
import { TYPHOON_TIMEOUT_MS } from '../common/timeouts.js';

const SOURCE = 'nhc-typhoon';
const CAPABILITY = 'typhoon';
const SCOPE = 'NHC Atlantic / E-Central Pacific';
const UPSTREAM_URL = 'https://www.nhc.noaa.gov/CurrentStorms.json';
const UA =
  'FlightWeb/0.1 (NHC active storms; https://github.com/PanYQ136/Flightweb)';
const MAX_BYTES = 1024 * 1024;
const TTL_MS = 5 * 60_000;
const EMPTY_TTL_MS = 60_000;
const STALE_MS = 30 * 60_000;
const NEG_TTL_MS = 30_000;
const MAX_NAME = 80;
const MAX_CLASS = 24;
const MAX_DATE = 48;

function clean(value, max = 120) {
  const collapsed = String(value ?? '').replace(/\s+/g, ' ');
  const text = collapsed.trim();
  return text ? text.slice(0, max) : null;
}

function finiteOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'boolean') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * Parse a coordinate from either a numeric field or a hemisphere string such
 * as "14.2N" / "120.5W". Returns null for anything unparseable or out of range.
 * @param {unknown} numeric
 * @param {unknown} text
 * @param {'N'|'E'} pos
 * @param {'S'|'W'} neg
 * @returns {number|null}
 */
export function parseStormCoord(numeric, text, pos, neg) {
  const direct = finiteOrNull(numeric);
  if (direct !== null) return direct;
  if (typeof text === 'number' && Number.isFinite(text)) return text;
  if (typeof text !== 'string') return null;
  const match = text
    .trim()
    .toUpperCase()
    .match(/^(\d+(?:\.\d+)?)\s*([NSEW])$/);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return null;
  if (match[2] === pos) return value;
  if (match[2] === neg) return -value;
  return null;
}

/**
 * Pure projection of one NHC storm record. Invalid coordinates / missing name
 * are dropped instead of emitting NaN entities; optional fields stay null.
 */
export function normalizeStorm(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const lat = parseStormCoord(
    raw.latitudeNumeric ?? raw.lat,
    raw.latitude,
    'N',
    'S',
  );
  const lon = parseStormCoord(
    raw.longitudeNumeric ?? raw.lon,
    raw.longitude,
    'E',
    'W',
  );
  if (lat === null || lon === null) return null;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  const name = clean(raw.name, MAX_NAME) || clean(raw.binNumber, MAX_NAME);
  if (!name) return null;
  const classification = clean(raw.classification, MAX_CLASS);
  return {
    id: clean(raw.id, 64) || `${lat.toFixed(2)},${lon.toFixed(2)}:${name}`,
    name,
    classification,
    lat,
    lon,
    intensityKt: finiteOrNull(raw.intensity),
    pressureMb: finiteOrNull(raw.pressure),
    movementDir: finiteOrNull(raw.movementDir),
    movementSpeedKt: finiteOrNull(raw.movementSpeed),
    lastUpdate: clean(raw.lastUpdate, MAX_DATE),
  };
}

/** Normalize a full NHC payload; null means the payload shape is invalid. */
export function normalizeNhcPayload(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (!Array.isArray(payload.activeStorms)) return null;
  const storms = [];
  let skipped = 0;
  for (const raw of payload.activeStorms) {
    const storm = normalizeStorm(raw);
    if (storm) storms.push(storm);
    else skipped += 1;
  }
  return {
    storms,
    upstreamCount: payload.activeStorms.length,
    skipped,
  };
}

function errorCodeFor(error) {
  const name = String(error?.name || '');
  const message = String(error?.message || '');
  if (
    name === 'AbortError' ||
    name === 'TimeoutError' ||
    /timeout|abort/i.test(message)
  ) {
    return 'upstream_timeout';
  }
  if (/invalid payload|invalid content-type|HTTP \d{3}/i.test(message)) {
    return 'upstream_error';
  }
  return 'upstream_error';
}

function unavailable(nowMs, errorCode) {
  return {
    ok: false,
    source: SOURCE,
    scope: SCOPE,
    fetchedAt: new Date(nowMs).toISOString(),
    stale: false,
    degraded: true,
    error: errorCode,
    upstreamCount: 0,
    returned: 0,
    skipped: 0,
    activeStorms: [],
    httpStatus: errorCode === 'upstream_timeout' ? 504 : 502,
  };
}

export function createTyphoons({
  fetchImpl = globalThis.fetch,
  now = Date.now,
} = {}) {
  let cache = createResponseCache({ maxEntries: 4, now });
  let lastGood = null;

  async function discardResponseBody(res) {
    try {
      await res?.body?.cancel?.();
    } catch {
      /* stream may already be locked/cancelled */
    }
  }

  async function fetchFeed() {
    const at = now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TYPHOON_TIMEOUT_MS);
    try {
      const res = await fetchImpl(UPSTREAM_URL, {
        signal: controller.signal,
        redirect: 'error',
        headers: {
          'user-agent': UA,
          accept: 'application/json',
        },
      });
      if (!res.ok) {
        await discardResponseBody(res);
        throw new Error(`NHC HTTP ${res.status}`);
      }
      const contentType = String(
        res.headers?.get?.('content-type') || '',
      ).toLowerCase();
      if (!/^application\/(?:[\w.+-]+\+)?json(?:\s*;|$)/i.test(contentType)) {
        await discardResponseBody(res);
        throw new Error(
          `NHC invalid content-type: ${contentType || 'missing'}`,
        );
      }
      const payload = await readResponseJsonCapped(
        res,
        MAX_BYTES,
        controller.signal,
      );
      const normalized = normalizeNhcPayload(payload);
      if (!normalized) throw new Error('NHC invalid payload');
      const result = {
        ok: true,
        source: SOURCE,
        scope: SCOPE,
        fetchedAt: new Date(at).toISOString(),
        stale: false,
        degraded: false,
        error: null,
        upstreamCount: normalized.upstreamCount,
        returned: normalized.storms.length,
        skipped: normalized.skipped,
        activeStorms: normalized.storms,
      };
      reportSourceResult(CAPABILITY, SOURCE, { ok: true, ms: now() - at });
      // A valid "no active storms" answer is served from the short cache, but
      // must not later be replayed as stale during an outage (that would tell
      // the UI "no storms" when the feed is actually unreachable).
      if (normalized.storms.length) lastGood = { data: result, at };
      return {
        result,
        ttlMs: normalized.storms.length ? TTL_MS : EMPTY_TTL_MS,
        negative: false,
      };
    } catch (error) {
      const errorCode = errorCodeFor(error);
      reportSourceResult(CAPABILITY, SOURCE, {
        ok: false,
        error: `${errorCode}: ${error?.message || String(error)}`,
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
        result: unavailable(now(), errorCode),
        ttlMs: NEG_TTL_MS,
        negative: true,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async function get() {
    const hit = cache.get('storms');
    if (hit) return hit.data;
    const inflight = cache.inflightGet('storms');
    if (inflight) return inflight;
    const promise = fetchFeed()
      .then(({ result, ttlMs, negative }) => {
        cache.put('storms', result, { negative, ttlMs });
        return result;
      })
      .finally(() => cache.inflightDelete('storms'));
    cache.inflightSet('storms', promise);
    return promise;
  }

  function _reset() {
    cache = createResponseCache({ maxEntries: 4, now });
    lastGood = null;
  }

  return { get, _reset };
}

export function typhoonProxy(options = {}) {
  const provider = createTyphoons(options);
  const allow = makeRateLimiter({
    windowMs: 60_000,
    max: 30,
    globalMax: 120,
  });

  function install(server) {
    server.middlewares.use('/api/typhoon', async (req, res) => {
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
            : JSON.stringify({
                ok: false,
                error: 'Rate limit exceeded',
                errorCode: 'rate_limited',
              }),
        );
        return;
      }
      req.resume?.();
      const result = await provider.get();
      const status = result.ok ? 200 : result.httpStatus || 502;
      const cacheControl =
        result.ok && !result.stale ? 'private, max-age=30' : 'no-store';
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': cacheControl,
        'x-content-type-options': 'nosniff',
        'x-source': SOURCE,
      });
      res.end(req.method === 'HEAD' ? undefined : JSON.stringify(result));
    });
  }

  return {
    name: 'nhc-typhoon',
    configureServer: install,
    configurePreviewServer: install,
  };
}
