/**
 * Shared lifecycle for keyless upstream feed providers.
 *
 * Mirrors the USGS earthquakes provider contract so new sources do not each
 * re-implement cache/single-flight/stale-on-error/rate-limit boilerplate:
 *  - one in-memory entry per cache key with TTL;
 *  - concurrent misses share one upstream promise;
 *  - a failed refresh serves the last good payload (stale + degraded) until
 *    STALE window expires;
 *  - every attempt (or, for multi-upstream providers, each upstream) can be
 *    reported to the source-chain health registry.
 *
 * Providers stay responsible for talking to their upstream and normalising
 * the payload; `load(key, at)` must resolve to a plain JSON-serialisable
 * result object and throw on failure.
 */

import { createResponseCache } from './response-cache.js';
import { clientNetworkKey, makeRateLimiter } from './rate-limit.js';
import { admitReadMethod } from './method.js';
import { admitSameSiteKeyless } from './same-site.js';
import { reportSourceResult } from './source-chain.js';

/**
 * @param {object} options
 * @param {number} [options.ttlMs]
 * @param {number} [options.staleMs]
 * @param {number} [options.negTtlMs]
 * @param {number} [options.maxEntries]
 * @param {() => number} [options.now]
 * @param {string|null} [options.source] - source id for health reporting
 * @param {string|null} [options.capability] - health capability
 * @param {number} [options.cooldownMs]
 * @param {(key: string, at: number) => Promise<object>} options.load
 * @param {(ctx: { key: string, at: number, error?: Error }) => object} [options.failure]
 */
export function createFeedProvider({
  ttlMs = 120_000,
  staleMs = 900_000,
  negTtlMs = 30_000,
  maxEntries = 16,
  now = Date.now,
  source = null,
  capability = null,
  cooldownMs = 30_000,
  load,
  failure,
} = {}) {
  if (typeof load !== 'function') {
    throw new Error('createFeedProvider requires a load function');
  }
  let cache = createResponseCache({ maxEntries, now });
  /** @type {Map<string, { data: object, at: number }>} */
  const lastGood = new Map();

  const makeFailure = (key, at, error) => {
    if (typeof failure === 'function') return failure({ key, at, error });
    return {
      ok: false,
      error: 'unavailable',
      stale: false,
      degraded: true,
      fetchedAt: new Date(at).toISOString(),
      items: [],
    };
  };

  async function run(key) {
    const hit = cache.get(key);
    if (hit) return hit.data;
    const inflight = cache.inflightGet(key);
    if (inflight) return inflight;

    const promise = (async () => {
      const at = now();
      try {
        const result = await load(key, at);
        if (source && capability) {
          reportSourceResult(capability, source, { ok: true, ms: now() - at });
        }
        lastGood.set(key, { data: result, at });
        cache.put(key, result, { negative: false, ttlMs });
        return result;
      } catch (error) {
        if (source && capability) {
          reportSourceResult(capability, source, {
            ok: false,
            error: error?.message || String(error),
            ms: now() - at,
            cooldownMs,
          });
        }
        const good = lastGood.get(key);
        if (good) {
          const remaining = staleMs - (now() - good.at);
          if (remaining > 0) {
            const stale = {
              ...good.data,
              stale: true,
              degraded: true,
              error: 'upstream_unavailable',
            };
            cache.put(key, stale, {
              negative: true,
              ttlMs: Math.min(negTtlMs, remaining),
            });
            return stale;
          }
        }
        const failed = makeFailure(key, at, error);
        cache.put(key, failed, { negative: true, ttlMs: negTtlMs });
        return failed;
      }
    })().finally(() => cache.inflightDelete(key));

    cache.inflightSet(key, promise);
    return promise;
  }

  return {
    get: (key = 'default') => run(key),
    _reset() {
      cache = createResponseCache({ maxEntries, now });
      lastGood.clear();
    },
  };
}

const DEFAULT_RATE = Object.freeze({
  windowMs: 60_000,
  max: 30,
  globalMax: 120,
});

/**
 * Mount a same-origin JSON read route backed by a `{ get(key) }` provider.
 *
 * @param {object} options
 * @param {string} options.name - Vite/Connect plugin name
 * @param {string} options.path - e.g. '/api/eonet'
 * @param {string} options.source - x-source header value
 * @param {{ get: (key?: string) => Promise<object> }} options.provider
 * @param {(req: import('node:http').IncomingMessage) => string|{ key: string, error?: string }} [options.keyFromReq]
 * @param {{ windowMs?: number, max?: number, globalMax?: number }} [options.rate]
 */
export function createFeedProxy({
  name,
  path,
  source,
  provider,
  keyFromReq = () => 'default',
  rate = DEFAULT_RATE,
}) {
  const allow = makeRateLimiter({ ...DEFAULT_RATE, ...rate });

  async function handler(req, res) {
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

    let requested;
    try {
      requested = keyFromReq(req);
    } catch (error) {
      requested = { key: 'default', error: error?.message || 'bad_request' };
    }
    const parsed =
      typeof requested === 'string'
        ? { key: requested }
        : requested || { key: 'default' };
    if (parsed.error) {
      res.writeHead(400, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'x-source': source,
      });
      res.end(
        req.method === 'HEAD'
          ? undefined
          : JSON.stringify({ ok: false, error: parsed.error }),
      );
      return;
    }

    let result;
    try {
      result = await provider.get(parsed.key);
    } catch (error) {
      result = {
        ok: false,
        error: error?.message || 'provider_error',
        degraded: true,
        items: [],
      };
    }
    const cacheControl =
      result?.ok && !result.stale && !result.partial && !parsed.noCache
        ? 'private, max-age=30'
        : 'no-store';
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': cacheControl,
      'x-content-type-options': 'nosniff',
      'x-source': source,
    });
    res.end(req.method === 'HEAD' ? undefined : JSON.stringify(result));
  }

  function install(server) {
    server.middlewares.use(path, handler);
  }

  return {
    name,
    configureServer: install,
    configurePreviewServer: install,
  };
}

/** Coerce to a finite number or null (rejects booleans / blank strings). */
export function numOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'boolean') return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Collapse whitespace and clamp length; empty -> null. */
export function cleanText(value, max = 240) {
  const collapsed = String(value ?? '').replace(/\s+/g, ' ');
  const text = collapsed.trim();
  return text ? text.slice(0, max) : null;
}
