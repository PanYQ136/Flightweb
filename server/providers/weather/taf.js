/**
 * NOAA Aviation Weather Center TAF proxy (keyless, public domain).
 *
 * Upstream: https://aviationweather.gov/api/data/taf?ids=<ICAO>&format=json
 * Same contract as the METAR proxy: strict ICAO validation, shared cache,
 * negative cache, same-site admission and a bounded per-client rate limit.
 * A failure returns `{ taf: null, unavailable: true }` with HTTP 200, so the
 * weather panel can render an honest "unavailable" state without exceptions.
 */
import {
  coalesceProxyRequest,
  readResponseJsonCapped,
} from '../common/http.js';
import { clientNetworkKey, makeRateLimiter } from '../common/rate-limit.js';
import { admitReadMethod } from '../common/method.js';
import { admitSameSiteKeyless } from '../common/same-site.js';
import { METAR_TIMEOUT_MS } from '../common/timeouts.js';
import { validIcao } from './metar.js';

const TTL_MS = 15 * 60 * 1000;
const NEG_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE = 256;
const WEATHER_MAX_BYTES = 1024 * 1024;
const UA = 'flight-web/1.0 (contact: https://github.com/local/flight-web)';

function clean(value) {
  const text = String(value ?? '').trim();
  return text || null;
}

/** Minimal, honest projection of AWC's TAF response. */
export function projectTaf(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const icao = clean(raw.icaoId)?.toUpperCase() || null;
  const text = clean(raw.rawTAF);
  if (!icao || !text) return null;
  return {
    icao,
    raw: text,
    issuedAt: clean(raw.issueTime),
    validFrom: clean(raw.validTimeFrom),
    validTo: clean(raw.validTimeTo),
    // AWC exposes the decoded periods; keep them as opaque rows so the UI can
    // show "forecast periods" without inventing a parser or a second source.
    periods: Array.isArray(raw.fcsts)
      ? raw.fcsts.slice(0, 6).map((f) => ({
          timeFrom: clean(f?.timeFrom),
          timeTo: clean(f?.timeTo),
          raw: clean(f?.rawTAF) || clean(f?.raw),
        }))
      : [],
  };
}

export function createTaf({ fetchImpl = globalThis.fetch } = {}) {
  const cache = new Map();
  const negative = new Map();
  const inFlight = new Map();

  function trim() {
    const now = Date.now();
    const cutoff = now - TTL_MS;
    for (const [k, v] of cache) if (v.at < cutoff) cache.delete(k);
    while (cache.size > MAX_CACHE) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    const negCutoff = now - NEG_TTL_MS;
    for (const [k, at] of negative) if (at < negCutoff) negative.delete(k);
    while (negative.size > MAX_CACHE) {
      const oldest = negative.keys().next().value;
      if (oldest === undefined) break;
      negative.delete(oldest);
    }
  }

  async function fetchTaf(id) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), METAR_TIMEOUT_MS);
    try {
      const url = `https://aviationweather.gov/api/data/taf?ids=${id}&format=json`;
      const res = await fetchImpl(url, {
        signal: controller.signal,
        headers: { 'user-agent': UA, accept: 'application/json' },
      });
      if (!res.ok) throw new Error(`NOAA HTTP ${res.status}`);
      const body =
        res.headers && typeof res.headers.get === 'function'
          ? await readResponseJsonCapped(
              res,
              WEATHER_MAX_BYTES,
              controller.signal,
            )
          : await res.json();
      const value = projectTaf(Array.isArray(body) ? body[0] : body);
      if (!value) throw new Error('NOAA empty');
      cache.delete(id);
      cache.set(id, { at: Date.now(), value });
      trim();
      return { icao: id, taf: value, unavailable: false };
    } catch {
      negative.delete(id);
      negative.set(id, Date.now());
      trim();
      return { icao: id, taf: null, unavailable: true };
    } finally {
      clearTimeout(timer);
    }
  }

  async function get(icao) {
    const id = String(icao || '')
      .trim()
      .toUpperCase();
    if (!validIcao(id)) return { icao: null, taf: null, unavailable: false };

    const now = Date.now();
    const hit = cache.get(id);
    if (hit && now - hit.at < TTL_MS) {
      cache.delete(id);
      cache.set(id, hit);
      return { icao: id, taf: hit.value, unavailable: false, cached: true };
    }
    if (hit) cache.delete(id);
    const missAt = negative.get(id);
    if (missAt && now - missAt < NEG_TTL_MS) {
      negative.delete(id);
      negative.set(id, missAt);
      return { icao: id, taf: null, unavailable: true, cached: true };
    }
    if (missAt) negative.delete(id);

    const { promise } = coalesceProxyRequest(inFlight, id, () => fetchTaf(id));
    return promise;
  }

  return { get };
}

export function tafProxy(options = {}) {
  const taf = createTaf(options);
  const allow = makeRateLimiter({
    windowMs: 60_000,
    max: 30,
    globalMax: 120,
  });

  function install(server) {
    server.middlewares.use('/api/taf', async (req, res) => {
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
            : JSON.stringify({ error: 'Rate limit exceeded' }),
        );
        return;
      }
      req.resume?.();
      let icao = null;
      try {
        icao = new URL(req.url || '/', 'http://localhost').searchParams.get(
          'icao',
        );
      } catch {
        /* invalid URL → invalid icao */
      }
      const result = await taf.get(icao);
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(
        req.method === 'HEAD'
          ? undefined
          : JSON.stringify({
              ...result,
              valid: validIcao(icao),
              generatedAt: new Date().toISOString(),
            }),
      );
    });
  }

  return {
    name: 'aviation-taf',
    configureServer: install,
    configurePreviewServer: install,
  };
}
