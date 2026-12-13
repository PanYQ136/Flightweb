/**
 * FAA NOTAM Management Service (NMS) provider.
 *
 * Upstream: https://api-nms.aim.faa.gov
 * Access: OAuth2 client_credentials with FAA-issued NMS_CLIENT_ID /
 * NMS_CLIENT_SECRET. Credentials stay on the server; no VITE_ prefix and no
 * error body ever echoes the token or the Basic header.
 *
 * Scope: NMS is the FAA's NOTAM distribution repository. A `location` query
 * returned ZSSS (Shanghai Hongqiao) rows in the 2026-12-13 verification, so it
 * is not a US-only feed, but it must still be presented as "what NMS returned"
 * rather than an airport's complete official briefing.
 *
 * Response shape verified 2026-12-13:
 *   { status: "Success", data: { geojson: [ { type, properties: {
 *     coreNOTAMData: { notamEvent, notam, notamTranslation } }, geometry } ] } }
 */

import { readResponseJsonCapped } from '../common/http.js';
import { createResponseCache } from '../common/response-cache.js';
import { clientNetworkKey, makeRateLimiter } from '../common/rate-limit.js';
import { admitReadMethod } from '../common/method.js';
import { admitCostBearing } from '../common/same-site.js';
import { reportSourceResult } from '../common/source-chain.js';
import {
  FAA_NMS_TIMEOUT_MS,
  FAA_NMS_TOKEN_TIMEOUT_MS,
} from '../common/timeouts.js';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';

const DEFAULT_BASE = 'https://api-nms.aim.faa.gov';
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_ROWS = 80;
const TTL_MS = 5 * 60 * 1000;
const NEG_TTL_MS = 90 * 1000;
const UA =
  'FlightWeb/0.1 (FAA NMS NOTAM; https://github.com/PanYQ136/Flightweb)';
const CLASSIFICATIONS = new Set([
  'DOMESTIC',
  'INTERNATIONAL',
  'FDC',
  'MILITARY',
  'LOCAL_MILITARY',
]);

function clean(value, max = 500) {
  const text = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return text ? text.slice(0, max) : null;
}

function baseUrl(value) {
  const text = String(value || DEFAULT_BASE).trim();
  return text.replace(/\/+$/, '');
}

function errorWithCode(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * Direct HTTPS transport for NMS.
 *
 * The host may run with `node --use-env-proxy` so other upstreams can use the
 * local CONNECT proxy. That proxy reset the FAA TLS handshake in the
 * 2026-12-13 verification while a direct Node request returned 401/200
 * normally. Fetching NMS through Node's global fetch would therefore inherit
 * the process-wide proxy; this small adapter keeps the NMS path direct without
 * changing proxy behaviour for OpenSky/adsb/weather. It returns a standard
 * Response so the shared capped JSON reader still applies.
 */
export function directNmsFetch(input, options = {}) {
  const url = new URL(String(input));
  const transport = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const headers = {};
  for (const [key, value] of Object.entries(options.headers || {})) {
    if (value != null) headers[key.toLowerCase()] = String(value);
  }
  return new Promise((resolve, reject) => {
    const req = transport(
      url,
      {
        method: options.method || 'GET',
        headers,
        signal: options.signal,
        // `--use-env-proxy` replaces the global agents; an explicit fresh
        // Agent keeps this NMS connection direct.
        agent: false,
      },
      (res) => {
        const responseHeaders = new globalThis.Headers();
        for (const [key, value] of Object.entries(res.headers || {})) {
          if (Array.isArray(value)) {
            for (const item of value) responseHeaders.append(key, item);
          } else if (value != null) {
            responseHeaders.set(key, String(value));
          }
        }
        const body =
          res.statusCode === 204 || res.statusCode === 304
            ? null
            : Readable.toWeb(res);
        resolve(
          new globalThis.Response(body, {
            status: res.statusCode || 502,
            statusText: res.statusMessage || '',
            headers: responseHeaders,
          }),
        );
      },
    );
    req.on('error', reject);
    if (options.body != null) req.write(options.body);
    req.end();
  });
}

/** Validate an ICAO/IATA code the same way the NMS location filter accepts it. */
export function normalizeNotamLocation(value) {
  const code = String(value ?? '')
    .trim()
    .toUpperCase();
  return /^[A-Z0-9]{3,4}$/.test(code) ? code : null;
}

/** Validate the optional classification filter; unknown values are ignored. */
export function normalizeNotamClassification(value) {
  const classification = String(value ?? '')
    .trim()
    .toUpperCase();
  return CLASSIFICATIONS.has(classification) ? classification : null;
}

function translationRows(core) {
  return Array.isArray(core?.notamTranslation) ? core.notamTranslation : [];
}

function preferredTranslations(core) {
  const rows = translationRows(core);
  const local = rows.find((row) => row?.type === 'LOCAL_FORMAT');
  const icao = rows.find((row) => row?.type === 'ICAO');
  return {
    simpleText: clean(local?.simpleText, 1600),
    icaoText: clean(icao?.formattedText, 2400),
  };
}

/**
 * Project one NMS GeoJSON feature to a small, escaped-by-the-client row.
 * A feature without id/number and text is not a usable NOTAM and is dropped.
 */
export function normalizeNotamFeature(feature) {
  const core = feature?.properties?.coreNOTAMData;
  const notam = core?.notam;
  if (!notam || typeof notam !== 'object') return null;
  const number = clean(notam.number, 24);
  const id = clean(notam.id, 48) || number;
  const text = clean(notam.text, 2400);
  if (!id || !text) return null;
  const translations = preferredTranslations(core);
  return {
    id,
    number,
    series: clean(notam.series, 2),
    year: clean(notam.year, 4),
    type: clean(notam.type, 2),
    issued: clean(notam.issued, 32),
    effectiveStart: clean(notam.effectiveStart, 32),
    effectiveEnd: clean(notam.effectiveEnd, 32),
    lastUpdated: clean(notam.lastUpdated, 32),
    classification: clean(notam.classification, 8),
    location: clean(notam.location, 8),
    icaoLocation: clean(notam.icaoLocation, 4),
    affectedFir: clean(notam.affectedFir, 8),
    selectionCode: clean(notam.selectionCode, 8),
    text,
    simpleText: translations.simpleText,
    icaoText: translations.icaoText,
  };
}

/** Normalize the NMS envelope; a non-Success envelope is a failed response. */
export function normalizeNotamPayload(payload, { limit = MAX_ROWS } = {}) {
  if (payload?.status !== 'Success') {
    return { ok: false, error: 'upstream-status' };
  }
  const rows = payload?.data?.geojson;
  if (!Array.isArray(rows)) {
    return { ok: false, error: 'upstream-shape' };
  }
  const seen = new Set();
  const notams = [];
  for (const feature of rows) {
    const row = normalizeNotamFeature(feature);
    if (!row || seen.has(row.id)) continue;
    seen.add(row.id);
    notams.push(row);
  }
  notams.sort((a, b) => {
    const aTime = Date.parse(a.issued || a.effectiveStart || '') || 0;
    const bTime = Date.parse(b.issued || b.effectiveStart || '') || 0;
    return bTime - aTime;
  });
  return {
    ok: true,
    count: notams.length,
    truncated: notams.length > limit,
    notams: notams.slice(0, limit),
  };
}

/**
 * Create an NMS client with an in-process token cache. The token is refreshed
 * one minute before `expires_in`; a 401 on a data request forces one refresh
 * and retry so a clock skew or revoked token does not surface as “no NOTAMs”.
 */
export function createFaaNotam({
  fetchImpl = directNmsFetch,
  env = process.env,
  now = Date.now,
} = {}) {
  const cache = createResponseCache({ maxEntries: 24 });
  let token = null;
  let tokenExpiresAt = 0;
  let tokenInflight = null;

  function credentials() {
    const clientId = String(env.NMS_CLIENT_ID || '').trim();
    const clientSecret = String(env.NMS_CLIENT_SECRET || '').trim();
    if (!clientId || !clientSecret) {
      throw errorWithCode(
        'NMS credentials are not configured',
        'NMS_CREDENTIALS_MISSING',
      );
    }
    return { clientId, clientSecret };
  }

  async function requestToken() {
    const { clientId, clientSecret } = credentials();
    const basic = Buffer.from(`${clientId}:${clientSecret}`, 'utf8').toString(
      'base64',
    );
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      FAA_NMS_TOKEN_TIMEOUT_MS,
    );
    try {
      const res = await fetchImpl(
        `${baseUrl(env.NMS_API_BASE)}/v1/auth/token`,
        {
          method: 'POST',
          signal: controller.signal,
          headers: {
            authorization: `Basic ${basic}`,
            'content-type': 'application/x-www-form-urlencoded',
            accept: 'application/json',
            'user-agent': UA,
          },
          body: 'grant_type=client_credentials',
        },
      );
      if (!res.ok) {
        throw errorWithCode(`NMS token HTTP ${res.status}`, 'NMS_AUTH_HTTP');
      }
      const payload = await readResponseJsonCapped(
        res,
        512 * 1024,
        controller.signal,
      );
      const accessToken = clean(payload?.access_token, 4096);
      if (!accessToken) {
        throw errorWithCode(
          'NMS token response has no access_token',
          'NMS_AUTH_SHAPE',
        );
      }
      if (payload?.status && payload.status !== 'approved') {
        throw errorWithCode(
          'NMS application is not approved',
          'NMS_AUTH_DENIED',
        );
      }
      const expiresIn = Number(payload?.expires_in);
      const lifetimeMs =
        (Number.isFinite(expiresIn) && expiresIn > 60 ? expiresIn - 60 : 60) *
        1000;
      token = accessToken;
      tokenExpiresAt = now() + lifetimeMs;
      return token;
    } finally {
      clearTimeout(timer);
    }
  }

  function getToken() {
    if (token && now() < tokenExpiresAt) return Promise.resolve(token);
    if (tokenInflight) return tokenInflight;
    tokenInflight = requestToken().finally(() => {
      tokenInflight = null;
    });
    return tokenInflight;
  }

  async function fetchRows(location, classification, retried = false) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FAA_NMS_TIMEOUT_MS);
    try {
      const url = new URL(`${baseUrl(env.NMS_API_BASE)}/nmsapi/v1/notams`);
      url.searchParams.set('location', location);
      if (classification) {
        url.searchParams.set('classification', classification);
      }
      const res = await fetchImpl(url.toString(), {
        signal: controller.signal,
        headers: {
          authorization: `Bearer ${await getToken()}`,
          accept: 'application/json',
          nmsResponseFormat: 'GEOJSON',
          'user-agent': UA,
        },
      });
      if (res.status === 401) {
        if (retried) {
          throw errorWithCode(
            'NMS NOTAM HTTP 401 after token refresh',
            'NMS_HTTP',
          );
        }
        token = null;
        tokenExpiresAt = 0;
        return fetchRows(location, classification, true);
      }
      if (!res.ok) {
        throw errorWithCode(`NMS NOTAM HTTP ${res.status}`, 'NMS_HTTP');
      }
      const payload = await readResponseJsonCapped(
        res,
        MAX_BYTES,
        controller.signal,
      );
      const normalized = normalizeNotamPayload(payload);
      if (!normalized.ok) {
        throw errorWithCode(
          `NMS NOTAM response ${normalized.error}`,
          'NMS_SHAPE',
        );
      }
      return normalized;
    } finally {
      clearTimeout(timer);
    }
  }

  async function get(
    locationValue,
    { classification: classificationValue } = {},
  ) {
    const location = normalizeNotamLocation(locationValue);
    if (!location) {
      return {
        ok: false,
        source: 'faa-nms',
        error: 'invalid-location',
        count: 0,
        notams: [],
      };
    }
    const classification = normalizeNotamClassification(classificationValue);
    const key = `${location}:${classification || 'ALL'}`;
    const hit = cache.get(key);
    if (hit) return hit.data;
    const inflight = cache.inflightGet(key);
    if (inflight) return inflight;

    const started = now();
    const promise = fetchRows(location, classification)
      .then((result) => {
        const body = {
          ok: true,
          source: 'faa-nms',
          scope: 'FAA NMS NOTAM repository',
          fetchedAt: new Date().toISOString(),
          location,
          classification,
          count: result.count,
          truncated: result.truncated,
          notams: result.notams,
          _ms: now() - started,
        };
        reportSourceResult('airport-notam', 'faa-nms', {
          ok: true,
          ms: body._ms,
        });
        cache.put(key, body, { ttlMs: TTL_MS });
        return body;
      })
      .catch((error) => {
        const missing = error?.code === 'NMS_CREDENTIALS_MISSING';
        reportSourceResult('airport-notam', 'faa-nms', {
          ok: false,
          error,
          ms: now() - started,
          cooldownMs: missing ? 0 : 30_000,
        });
        const body = {
          ok: false,
          source: 'faa-nms',
          scope: 'FAA NMS NOTAM repository',
          fetchedAt: new Date().toISOString(),
          location,
          classification,
          count: 0,
          truncated: false,
          notams: [],
          error: missing ? 'credentials-missing' : 'unavailable',
        };
        cache.put(key, body, { negative: true, ttlMs: NEG_TTL_MS });
        return body;
      })
      .finally(() => {
        cache.inflightDelete(key);
      });
    cache.inflightSet(key, promise);
    return promise;
  }

  return { get };
}

export function notamProxy({ fetchImpl = directNmsFetch } = {}) {
  const client = createFaaNotam({ fetchImpl });
  const allow = makeRateLimiter({
    windowMs: 60_000,
    max: 20,
    globalMax: 60,
  });

  function install(server) {
    server.middlewares.use('/api/airport/notam', async (req, res) => {
      if (admitReadMethod(req, res)) return;
      if (admitCostBearing(req, res)) return;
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
      let url = null;
      try {
        url = new URL(req.url || '/', 'http://localhost');
      } catch {
        /* invalid query is treated as a missing location */
      }
      const location =
        url?.searchParams.get('icao') || url?.searchParams.get('location');
      const classification = url?.searchParams.get('classification');
      const body = await client.get(location, { classification });
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'private, max-age=300',
        'x-content-type-options': 'nosniff',
        'x-source': 'faa-nms',
        'x-source-scope': 'global-notam',
      });
      res.end(req.method === 'HEAD' ? undefined : JSON.stringify(body));
    });
  }

  return {
    name: 'faa-nms',
    configureServer: install,
    configurePreviewServer: install,
  };
}
