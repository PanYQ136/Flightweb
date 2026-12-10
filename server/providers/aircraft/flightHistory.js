/**
 * OpenSky historical-flight proxy (authenticated endpoints).
 *
 * Covers the three OpenSky REST capabilities FlightWeb did not use yet:
 *   GET /api/flights/history?icao24=<hex6>[&days=1|2]
 *     → OpenSky /flights/aircraft (completed flights for one airframe)
 *   GET /api/airport/flights?icao=<ICAO>[&kind=arrival|departure][&days=1|2]
 *     → OpenSky /flights/arrival or /flights/departure
 *
 * Both endpoints are night-batched by OpenSky and only contain flights up to
 * yesterday, so the UI must label them “historical”, never “live”. Queries are
 * restricted to whole UTC-day partitions: OpenSky rejects windows that spill
 * into a third partition even when the wall-clock span is exactly 48 h.
 *
 * Auth is the shared OAuth client-credentials token. Anonymous callers cannot
 * use these endpoints (OpenSky returns “You cannot access historical flights”),
 * so a missing token is an explicit 502 rather than a silent empty list.
 */

import { getOpenSkyToken } from './opensky.js';
import { readCappedResponseText } from '../common/http.js';
import { clientNetworkKey, makeRateLimiter } from '../common/rate-limit.js';
import { admitSameSiteKeyless } from '../common/same-site.js';
import { OPENSKY_HISTORY_TIMEOUT_MS } from '../common/timeouts.js';
import {
  reportSourceResult,
  sourceCooldownRemaining,
} from '../common/source-chain.js';

const DAY_SECONDS = 86_400;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const CACHE_MS = 10 * 60_000;
const CACHE_MAX = 300;
const RATE_PER_MIN = 30;

/**
 * Whole-UTC-day window ending at today's 00:00 UTC. `days=1` is yesterday;
 * `days=2` is the previous two complete days. Keeping end at a day boundary is
 * what stops the request crossing into a third OpenSky partition.
 *
 * @param {number} days
 * @param {number} [nowMs]
 * @returns {{begin:number,end:number,days:number}}
 */
export function utcDayWindow(days = 1, nowMs = Date.now()) {
  const span = Math.min(2, Math.max(1, Math.trunc(Number(days) || 1)));
  const nowSeconds = Math.floor(Number(nowMs) / 1000);
  const todayStart = Math.floor(nowSeconds / DAY_SECONDS) * DAY_SECONDS;
  return {
    begin: todayStart - span * DAY_SECONDS,
    end: todayStart,
    days: span,
  };
}

/** Normalize one OpenSky flight row without inventing missing values. */
export function normalizeOpenSkyFlight(row) {
  if (!row || typeof row !== 'object') return null;
  const icao24 = String(row.icao24 || '')
    .trim()
    .toLowerCase();
  if (!/^[0-9a-f]{6}$/.test(icao24)) return null;
  const clean = (value) => {
    const text = String(value ?? '').trim();
    return text || null;
  };
  return {
    ...row,
    icao24,
    callsign: clean(row.callsign),
  };
}

function sortNewestFirst(rows) {
  return rows.sort(
    (a, b) => (Number(b.lastSeen) || 0) - (Number(a.lastSeen) || 0),
  );
}

export function openSkyHistoryProxies({
  fetchImpl = globalThis.fetch,
  tokenProvider = getOpenSkyToken,
  timeoutMs = OPENSKY_HISTORY_TIMEOUT_MS,
} = {}) {
  /** @type {Map<string,{at:number,body:string}>} */
  const cache = new Map();
  const allow = makeRateLimiter({
    windowMs: 60_000,
    max: RATE_PER_MIN,
    globalMax: RATE_PER_MIN * 4,
  });

  function cacheGet(key) {
    const hit = cache.get(key);
    if (!hit) return null;
    return Date.now() - hit.at < CACHE_MS ? hit : null;
  }

  function cacheGetAny(key) {
    return cache.get(key) || null;
  }

  function cachePut(key, body) {
    cache.set(key, { at: Date.now(), body });
    if (cache.size > CACHE_MAX) {
      const oldest = [...cache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) cache.delete(oldest[0]);
    }
  }

  function send(res, status, payload, headers = {}, head = false) {
    const body = JSON.stringify(payload);
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    for (const [name, value] of Object.entries(headers)) {
      if (value != null) res.setHeader(name, String(value));
    }
    res.end(head ? undefined : body);
  }

  function parseWindow(url) {
    return utcDayWindow(Number(url.searchParams.get('days')) || 1);
  }

  /**
   * One authenticated OpenSky GET. 404 means “no rows”, not an outage.
   * @param {string} url
   * @returns {Promise<{flights:object[],status:number}>}
   */
  function combineSignals(a, b) {
    if (!a) return b;
    if (!b) return a;
    if (typeof AbortSignal.any === 'function') return AbortSignal.any([a, b]);
    const controller = new AbortController();
    if (a.aborted) {
      controller.abort(a.reason);
    } else if (b.aborted) {
      controller.abort(b.reason);
    } else {
      const onA = () => {
        b.removeEventListener('abort', onB);
        controller.abort(a.reason);
      };
      const onB = () => {
        a.removeEventListener('abort', onA);
        controller.abort(b.reason);
      };
      a.addEventListener('abort', onA, { once: true });
      b.addEventListener('abort', onB, { once: true });
    }
    return controller.signal;
  }

  async function fetchHistory(url, clientSignal) {
    const signal = combineSignals(AbortSignal.timeout(timeoutMs), clientSignal);
    const token = await tokenProvider({ signal });
    if (!token) throw new Error('OpenSky credentials unavailable');
    const upstream = await fetchImpl(url, {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
      },
      signal,
    });
    if (upstream.status === 404) return { flights: [], status: 404 };
    const { tooLarge, text } = await readCappedResponseText(
      upstream,
      MAX_RESPONSE_BYTES,
      signal,
    );
    if (tooLarge) throw new Error('OpenSky history response too large');
    if (!upstream.ok) {
      throw new Error(
        `OpenSky history HTTP ${upstream.status}: ${text.slice(0, 120)}`,
      );
    }
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error('OpenSky history returned invalid JSON');
    }
    if (!Array.isArray(payload)) {
      throw new Error('OpenSky history returned a non-array payload');
    }
    return {
      flights: payload.map(normalizeOpenSkyFlight).filter(Boolean),
      status: upstream.status,
    };
  }

  async function serveHistory({
    req,
    res,
    cacheKey,
    capability,
    buildUrl,
    buildBody,
  }) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      req.resume?.();
      res.writeHead(405, {
        'content-type': 'text/plain; charset=utf-8',
        allow: 'GET, HEAD',
        'cache-control': 'no-store',
      });
      res.end('Method Not Allowed');
      return;
    }
    if (admitSameSiteKeyless(req, res)) return;

    const fresh = cacheGet(cacheKey);
    if (fresh) {
      const payload = JSON.parse(fresh.body);
      send(
        res,
        200,
        payload,
        { 'X-History-Cache': 'HIT' },
        req.method === 'HEAD',
      );
      return;
    }

    if (!allow(clientNetworkKey(req))) {
      send(
        res,
        429,
        { error: 'Rate limit exceeded' },
        { 'Retry-After': '10' },
        req.method === 'HEAD',
      );
      return;
    }

    const stale = cacheGetAny(cacheKey);
    const cooling = sourceCooldownRemaining(capability, 'opensky');
    if (cooling > 0) {
      if (stale) {
        const payload = { ...JSON.parse(stale.body), stale: true };
        send(
          res,
          200,
          payload,
          {
            'X-History-Source': 'opensky-stale',
            'X-History-Cache': 'STALE',
            'X-History-Cooldown': Math.ceil(cooling / 1000),
          },
          req.method === 'HEAD',
        );
        return;
      }
      send(
        res,
        502,
        {
          error: 'OpenSky history cooling down',
          code: 'history_cooldown',
        },
        { 'Retry-After': Math.ceil(cooling / 1000) },
        req.method === 'HEAD',
      );
      return;
    }

    const clientAbort = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) {
        clientAbort.abort(
          new DOMException('Client disconnected', 'AbortError'),
        );
      }
    };
    res.on?.('close', onClose);
    const started = Date.now();
    try {
      const { flights, status } = await fetchHistory(
        buildUrl(),
        clientAbort.signal,
      );
      if (clientAbort.signal.aborted) return;
      reportSourceResult(capability, 'opensky', {
        ok: true,
        ms: Date.now() - started,
      });
      const payload = buildBody(flights);
      const body = JSON.stringify(payload);
      cachePut(cacheKey, body);
      send(
        res,
        200,
        payload,
        {
          'X-History-Source': 'opensky',
          'X-History-Upstream-Status': status,
        },
        req.method === 'HEAD',
      );
    } catch (error) {
      if (clientAbort.signal.aborted) return;
      reportSourceResult(capability, 'opensky', {
        ok: false,
        error: error?.message || error,
        ms: Date.now() - started,
      });
      if (stale) {
        const payload = { ...JSON.parse(stale.body), stale: true };
        send(
          res,
          200,
          payload,
          {
            'X-History-Source': 'opensky-stale',
            'X-History-Cache': 'STALE',
          },
          req.method === 'HEAD',
        );
        return;
      }
      send(
        res,
        502,
        {
          error: 'OpenSky history unavailable',
          code: 'history_unavailable',
          detail: String(error?.message || error),
        },
        {},
        req.method === 'HEAD',
      );
    } finally {
      if (typeof res.off === 'function') res.off('close', onClose);
      else res.removeListener?.('close', onClose);
    }
  }

  function install(server) {
    server.middlewares.use('/api/flights/history', async (req, res) => {
      try {
        const url = new URL(req.url || '/', 'http://localhost');
        const icao24 = String(url.searchParams.get('icao24') || '')
          .trim()
          .toLowerCase();
        if (!/^[0-9a-f]{6}$/.test(icao24)) {
          send(
            res,
            400,
            { error: 'icao24 must be a 6-char hex string' },
            {},
            req.method === 'HEAD',
          );
          return;
        }
        const window = parseWindow(url);
        await serveHistory({
          req,
          res,
          cacheKey: `flight:${icao24}:${window.days}`,
          capability: 'flight-history',
          buildUrl: () =>
            `https://opensky-network.org/api/flights/aircraft?icao24=${icao24}&begin=${window.begin}&end=${window.end}`,
          buildBody: (flights) => ({
            icao24,
            found: flights.length > 0,
            flights: sortNewestFirst(flights),
            source: 'opensky',
            stale: false,
            window,
          }),
        });
      } catch (error) {
        send(
          res,
          502,
          {
            error: 'OpenSky history proxy failed',
            detail: String(error?.message || error),
          },
          {},
          req.method === 'HEAD',
        );
      }
    });

    server.middlewares.use('/api/airport/flights', async (req, res) => {
      try {
        const url = new URL(req.url || '/', 'http://localhost');
        const icao = String(url.searchParams.get('icao') || '')
          .trim()
          .toUpperCase();
        if (!/^[A-Z0-9]{4}$/.test(icao)) {
          send(
            res,
            400,
            { error: 'icao must be a 4-char airport code' },
            {},
            req.method === 'HEAD',
          );
          return;
        }
        const kind = String(url.searchParams.get('kind') || 'arrival')
          .trim()
          .toLowerCase();
        if (kind !== 'arrival' && kind !== 'departure') {
          send(
            res,
            400,
            { error: 'kind must be arrival or departure' },
            {},
            req.method === 'HEAD',
          );
          return;
        }
        const window = parseWindow(url);
        await serveHistory({
          req,
          res,
          cacheKey: `airport:${icao}:${kind}:${window.days}`,
          capability: 'airport-history',
          buildUrl: () =>
            `https://opensky-network.org/api/flights/${kind}?airport=${icao}&begin=${window.begin}&end=${window.end}`,
          buildBody: (flights) => ({
            icao,
            kind,
            found: flights.length > 0,
            flights: sortNewestFirst(flights),
            source: 'opensky',
            stale: false,
            window,
          }),
        });
      } catch (error) {
        send(
          res,
          502,
          {
            error: 'OpenSky airport history proxy failed',
            detail: String(error?.message || error),
          },
          {},
          req.method === 'HEAD',
        );
      }
    });
  }

  return {
    name: 'opensky-history-proxies',
    configureServer(server) {
      install(server);
    },
    configurePreviewServer(server) {
      install(server);
    },
  };
}
