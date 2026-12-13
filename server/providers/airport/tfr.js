/**
 * FAA Temporary Flight Restrictions (TFR) provider.
 *
 * Upstream: https://tfr.faa.gov/tfrapi/exportTfrList
 * Access: keyless HTTPS GET (verified 200 / application/json on 2026-12-13).
 *
 * Scope: this is only the US TFR list. It is not a global NOTAM feed and must
 * never be presented as an airport's complete notam set. The list carries
 * facility/state/type/description, not airport ICAO or geometry; callers may
 * filter by state or ARTCC facility and must label that as a US-only view.
 */

import { readResponseJsonCapped } from '../common/http.js';
import { createResponseCache } from '../common/response-cache.js';
import { clientNetworkKey, makeRateLimiter } from '../common/rate-limit.js';
import { admitReadMethod } from '../common/method.js';
import { admitSameSiteKeyless } from '../common/same-site.js';
import { reportSourceResult } from '../common/source-chain.js';
import { FAA_TFR_TIMEOUT_MS } from '../common/timeouts.js';

const TFR_MAX_BYTES = 2 * 1024 * 1024;
const TTL_MS = 5 * 60 * 1000;
const NEG_TTL_MS = 2 * 60 * 1000;
const UA =
  'FlightWeb/0.1 (FAA TFR list; https://github.com/PanYQ136/Flightweb)';

function clean(value, max = 240) {
  const text = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return text ? text.slice(0, max) : null;
}

function stateCode(value) {
  const state = clean(value, 3)?.toUpperCase() || '';
  return /^[A-Z]{2}$/.test(state) ? state : null;
}

function facilityCode(value) {
  const facility = clean(value, 4)?.toUpperCase() || '';
  return /^[A-Z0-9]{3}$/.test(facility) ? facility : null;
}

export function normalizeTfrRow(row) {
  if (!row || typeof row !== 'object') return null;
  const notamId = clean(row.notam_id, 16);
  const description = clean(row.description, 360);
  if (!notamId || !description) return null;
  return {
    notamId,
    type: clean(row.type, 40),
    facility: facilityCode(row.facility),
    state: stateCode(row.state),
    description,
    creationDate: clean(row.creation_date, 20),
  };
}

export function normalizeTfrList(payload) {
  const rows = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.tfrs)
      ? payload.tfrs
      : [];
  return rows.map(normalizeTfrRow).filter(Boolean);
}

export function createTfr({ fetchImpl = globalThis.fetch } = {}) {
  const cache = createResponseCache({ maxEntries: 8 });

  async function resolve() {
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FAA_TFR_TIMEOUT_MS);
    try {
      const res = await fetchImpl('https://tfr.faa.gov/tfrapi/exportTfrList', {
        signal: controller.signal,
        headers: { 'user-agent': UA, accept: 'application/json' },
      });
      if (!res.ok) throw new Error(`TFR HTTP ${res.status}`);
      const payload = await readResponseJsonCapped(
        res,
        TFR_MAX_BYTES,
        controller.signal,
      );
      const tfrs = normalizeTfrList(payload);
      reportSourceResult('airport-notam', 'faa-tfr', {
        ok: true,
        ms: Date.now() - started,
      });
      return {
        ok: true,
        source: 'faa-tfr',
        scope: 'United States TFR only',
        fetchedAt: new Date().toISOString(),
        count: tfrs.length,
        tfrs,
        _ms: Date.now() - started,
      };
    } catch (error) {
      reportSourceResult('airport-notam', 'faa-tfr', {
        ok: false,
        error,
        ms: Date.now() - started,
        cooldownMs: 30_000,
      });
      return {
        ok: false,
        source: 'faa-tfr',
        scope: 'United States TFR only',
        fetchedAt: new Date().toISOString(),
        count: 0,
        tfrs: [],
        error: 'unavailable',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async function get() {
    const hit = cache.get('list');
    if (hit) return hit.data;
    const inflight = cache.inflightGet('list');
    if (inflight) return inflight;
    const promise = resolve()
      .then((result) => {
        cache.put('list', result, {
          negative: result.ok !== true,
          ttlMs: result.ok ? TTL_MS : NEG_TTL_MS,
        });
        return result;
      })
      .finally(() => cache.inflightDelete('list'));
    cache.inflightSet('list', promise);
    return promise;
  }

  return { get };
}

export function tfrProxy({ fetchImpl = globalThis.fetch } = {}) {
  const tfr = createTfr({ fetchImpl });
  const allow = makeRateLimiter({
    windowMs: 60_000,
    max: 15,
    globalMax: 60,
  });

  function filter(result, url) {
    const state = stateCode(url.searchParams.get('state'));
    const facility = facilityCode(url.searchParams.get('facility'));
    const type = clean(url.searchParams.get('type'), 40)?.toUpperCase() || null;
    let rows = result.tfrs || [];
    if (state) rows = rows.filter((row) => row.state === state);
    if (facility) rows = rows.filter((row) => row.facility === facility);
    if (type)
      rows = rows.filter(
        (row) => String(row.type || '').toUpperCase() === type,
      );
    return {
      ...result,
      count: rows.length,
      tfrs: rows,
      filter: {
        state: state || null,
        facility: facility || null,
        type: type || null,
      },
    };
  }

  function install(server) {
    server.middlewares.use('/api/tfr', async (req, res) => {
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
      let url = null;
      try {
        url = new URL(req.url || '/', 'http://localhost');
      } catch {
        /* invalid query is treated as no filter */
      }
      const result = await tfr.get();
      const body = JSON.stringify(
        filter(result, url || new URL('http://localhost/api/tfr')),
      );
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'private, max-age=300',
        'x-content-type-options': 'nosniff',
        'x-source': 'faa-tfr',
        'x-source-scope': 'US-only',
      });
      res.end(req.method === 'HEAD' ? undefined : body);
    });
  }

  return {
    name: 'faa-tfr',
    configureServer: install,
    configurePreviewServer: install,
  };
}
