/**
 * AirLabs / AviationStack route + schedule proxy.
 *
 * The two API keys live in the Tiana secret vault. A Tiana Function reads them
 * and returns only normalized public flight data; this module is the local
 * server-side client for that function. Keeping the keys out of this process
 * means `.env.local`, logs, and the browser bundle never contain them.
 *
 * The proxy is optional. When it is not configured (or the function is cold /
 * unavailable), route enrichment falls back to its existing keyless sources.
 */
import { airlineFromCallsign } from '../../../src/domain/airlineRegistry.js';
import { readResponseJsonCapped } from '../common/http.js';
import { reportSourceResult } from '../common/source-chain.js';

/** Upstream APIs return a single flight; 1 MiB is a hard bound. */
const MAX_RESPONSE_BYTES = 1024 * 1024;
/** A route + schedule is short-lived: schedules change during the day. */
const POSITIVE_TTL_MS = 5 * 60_000;
/** Callsigns are reused by later flights; do not hide a real flight for long. */
const NEGATIVE_TTL_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 6_500;

const CALLSIGN = /^[A-Z0-9]{2,8}$/;

function cleanText(value) {
  const text = String(value ?? '').trim();
  return text || null;
}

function cleanUpper(value) {
  const text = cleanText(value);
  return text ? text.toUpperCase() : null;
}

/**
 * Map the Tiana function's normalized response to the route shape consumed by
 * the existing enrichment cache and detail card. Only fields actually returned
 * by the proxy are kept; absent values stay null (UI shows 源未提供).
 *
 * @param {any} raw
 * @param {string} callsign
 * @returns {object|null}
 */
export function projectFlightInfo(raw, callsign) {
  if (!raw || raw.found !== true) return null;
  const origin = projectAirport(raw.origin);
  const destination = projectAirport(raw.destination);
  // A partial endpoint cannot drive the existing route brief/progress. Keep
  // the source's null semantics instead of inventing a one-sided route.
  if (!origin || !destination) return null;
  const source = cleanText(raw.source);
  const airline =
    cleanText(raw.airlineName) || airlineFromCallsign(callsign)?.name || null;
  return {
    airline,
    origin,
    destination,
    source,
    status: cleanText(raw.status),
    updatedAt: cleanText(raw.updatedAt),
    flightIcao: cleanUpper(raw.flightIcao),
    flightIata: cleanUpper(raw.flightIata),
    airlineIcao: cleanUpper(raw.airlineIcao),
    airlineIata: cleanUpper(raw.airlineIata),
    delayMin: Number.isFinite(raw.delayMin) ? raw.delayMin : null,
    ttlMs: POSITIVE_TTL_MS,
  };
}

function projectAirport(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const iata = cleanUpper(raw.iata);
  const icao = cleanUpper(raw.icao);
  const code = iata || icao || cleanText(raw.code);
  if (!code) return null;
  return {
    code,
    iata,
    icao,
    name: cleanText(raw.name),
    sched: cleanText(raw.sched),
    actual: cleanText(raw.actual),
    estimated: cleanText(raw.estimated),
    terminal: cleanText(raw.terminal),
    gate: cleanText(raw.gate),
  };
}

/**
 * Local client for the Tiana flight-data function.
 *
 * @param {{
 *   proxyUrl?: string,
 *   authToken?: string,
 *   proxyToken?: string,
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 *   now?: () => number,
 * }} [options]
 */
export function createFlightInfoLookup({
  proxyUrl = process.env.FLIGHTINFO_PROXY_URL,
  authToken = process.env.FLIGHTINFO_PROXY_AUTH,
  proxyToken = process.env.FLIGHTINFO_PROXY_TOKEN,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  now = () => Date.now(),
} = {}) {
  const base = cleanText(proxyUrl);
  const auth = cleanText(authToken);
  const gate = cleanText(proxyToken);
  const enabled = Boolean(base && auth && gate);
  const cache = new Map();
  const inflight = new Map();
  const MAX_CACHE = 500;

  function fresh(entry) {
    if (!entry) return false;
    const ttl = entry.data == null ? NEGATIVE_TTL_MS : entry.ttlMs;
    return now() - entry.at < ttl;
  }

  function remember(key, data) {
    if (cache.size >= MAX_CACHE) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, {
      at: now(),
      data,
      ttlMs: data?.ttlMs ?? POSITIVE_TTL_MS,
    });
  }

  /**
   * @param {string} callsign
   * @returns {Promise<{data: object|null, networkFailed: boolean}>}
   */
  async function lookup(callsign) {
    if (!enabled) return { data: null, networkFailed: false };
    const key = cleanUpper(callsign);
    if (!key || !CALLSIGN.test(key)) {
      return { data: null, networkFailed: false };
    }
    const hit = cache.get(key);
    if (fresh(hit)) return { data: hit.data, networkFailed: false };
    if (inflight.has(key)) return inflight.get(key);

    const task = (async () => {
      const started = now();
      let signal;
      try {
        const url = new URL('lookup', base.endsWith('/') ? base : `${base}/`);
        url.searchParams.set('icao', key);
        const aliases = callsignAliases(key);
        if (aliases.iata) url.searchParams.set('iata', aliases.iata);
        signal = AbortSignal.timeout(timeoutMs);
        const res = await fetchImpl(url, {
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${auth}`,
            'X-FlightWeb-Token': gate,
          },
          signal,
        });
        if (!res.ok) {
          throw new Error(`flight-info HTTP ${res.status}`);
        }
        const body = await readResponseJsonCapped(
          res,
          MAX_RESPONSE_BYTES,
          signal,
        );
        const data = projectFlightInfo(body, key);
        remember(key, data);
        reportSourceResult('route', data?.source || 'flightinfo', {
          ok: true,
          ms: now() - started,
        });
        return { data, networkFailed: false };
      } catch (error) {
        reportSourceResult('route', 'flightinfo', {
          ok: false,
          error: error?.message || error,
          ms: now() - started,
        });
        return { data: null, networkFailed: true };
      } finally {
        inflight.delete(key);
      }
    })();
    inflight.set(key, task);
    return task;
  }

  return { enabled, lookup };
}

/**
 * Use the existing local airline registry to produce the IATA alias for an ICAO
 * callsign (CCA1234 → CA1234). This is a query alias, not a second identity.
 *
 * @param {string} key
 * @returns {{iata: string|null}}
 */
export function callsignAliases(key) {
  const cs = cleanUpper(key);
  const airline = airlineFromCallsign(cs);
  if (!airline?.icao || !airline?.iata || !cs?.startsWith(airline.icao)) {
    return { iata: null };
  }
  const suffix = cs.slice(airline.icao.length);
  if (!/^\d[A-Z0-9]*$/.test(suffix)) return { iata: null };
  return { iata: `${airline.iata}${suffix}` };
}
