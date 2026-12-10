import path from 'node:path';
import { promises as fsp } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readResponseJsonCapped } from '../common/http.js';
import { clientNetworkKey, makeRateLimiter } from '../common/rate-limit.js';
import { admitSameSiteKeyless } from '../common/same-site.js';
import { reportSourceResult } from '../common/source-chain.js';
import { ADSBDB_TIMEOUT_MS, HEXDB_TIMEOUT_MS } from '../common/timeouts.js';
import { airlineFromCallsign } from '../../../src/domain/airlineRegistry.js';
import { normalizeAdsbFiAircraft } from './adsbfi.js';
import { createFlightInfoLookup } from './flightInfo.js';

/** Route and aircraft lookups are a few hundred bytes; 1 MiB is a hard bound. */
const ADSBDB_MAX_RESPONSE_BYTES = 1024 * 1024;
const FALLBACK_MAX_RESPONSE_BYTES = 1024 * 1024;
/**
 * Requests/min/client. adsbdb.com is a free community API with no published
 * quota, so this guards its goodwill and this proxy's cache rather than a bill.
 * Sized from real load: enriching every aircraft of a 1,200-aircraft snapshot
 * costs one route + one type lookup each, spread over the minutes a layer stays
 * on screen (peak observed ~40/min across a full verify run). 120/min is three
 * times that and still well below anything that would look like abuse. The key
 * is the /64-prefixed network address, so an IPv6 host cannot mint fresh quota
 * by rotating its privacy address.
 */
const RATE_PER_MIN = 120;
/**
 * adsbdb.com enrichment proxy: callsign → route (airline + origin/destination
 * airports) and hex → aircraft type/registration. Free community API — cached
 * aggressively: successes and 404s are kept per key for 24 hours (TTL_MS) and
 * persisted to disk so restarts don't re-hammer it; other failures are not
 * cached. Adapted from skylight
 * (MIT) server/src/enrich/routes.ts.
 */
export function adsbdbProxy() {
  const TTL_MS = 24 * 3600_000;
  // C-9：缓存目录相对模块自身定位到工程根，不再依赖 process.cwd()。
  const CACHE_PATH = path.join(
    fileURLToPath(new URL('../../../', import.meta.url)),
    '.gev-cache',
    'adsbdb.json',
  );
  let cache = { routes: {}, aircraft: {} };
  let dirty = false;
  let loadPromise = null;
  const inflight = new Map();
  /**
   * Entry ceiling, applied per kind (~150 bytes/entry on disk, so 20,000 routes
   * plus 20,000 aircraft stay under 6 MB). Without it every new callsign and hex
   * a session ever sees is kept for the process lifetime *and* written to the
   * cache file verbatim — the same unbounded growth `terrainHeightsProxy` caps
   * with `cacheMaxEntries`. Below that proxy's 50,000 because keys here are
   * ordinary callsigns and ICAO hexes, not 5-dp coordinates: one watched day of
   * a busy region produces a few thousand, so 20,000 is several days of history.
   */
  const CACHE_MAX_ENTRIES = 20_000;
  const allow = makeRateLimiter({
    windowMs: 60_000,
    max: RATE_PER_MIN,
    globalMax: RATE_PER_MIN * 3,
  });
  // AirLabs / AviationStack are optional, key-backed route fallbacks. The
  // function proxy keeps both keys in the Tiana vault; local env only carries
  // the function URL and its access tokens. Disabled → zero network work.
  const externalRoute = createFlightInfoLookup();

  function loadOnce() {
    if (!loadPromise) {
      loadPromise = (async () => {
        try {
          const parsed = JSON.parse(await fsp.readFile(CACHE_PATH, 'utf8'));
          cache = {
            routes: parsed.routes ?? {},
            aircraft: parsed.aircraft ?? {},
          };
        } catch {
          /* first run */
        }
        setInterval(async () => {
          if (!dirty) return;
          dirty = false;
          const tmpPath = `${CACHE_PATH}.tmp.${process.pid}`;
          try {
            await fsp.mkdir(path.dirname(CACHE_PATH), { recursive: true });
            await fsp.writeFile(tmpPath, JSON.stringify(cache), 'utf8');
            await fsp.rename(tmpPath, CACHE_PATH);
          } catch {
            await fsp.unlink(tmpPath).catch(() => {});
            dirty = true;
          } // retry next tick
        }, 15_000).unref?.();
      })();
    }
    return loadPromise;
  }

  // P2-8：负缓存（known-missing）用短 TTL——callsign 会被下一班航班复用，
  // 24h 负缓存会让复用后的真实查询在一天内持续 found:false。
  const NEG_TTL_MS = 10 * 60 * 1000;
  const fresh = (e) =>
    e &&
    Date.now() - e.at < (e.data == null ? NEG_TTL_MS : (e.ttlMs ?? TTL_MS));

  /**
   * Recency stamp for eviction. `at` is the TTL clock and must never move on a
   * hit — refreshing it would keep a frequently-read entry alive forever and
   * turn the 24 h TTL into an infinite one. `used` is written on hits and on
   * writes; entries loaded from a cache file written before `used` existed fall
   * back to `at`, which is the correct order for them anyway.
   * @param {{at?: number, used?: number}|undefined} entry
   * @returns {number}
   */
  const lastUsed = (entry) => Number(entry?.used ?? entry?.at) || 0;

  /**
   * Evict least-recently-used entries down to CACHE_MAX_ENTRIES. One pass per
   * write, so the sort is bounded by the ceiling rather than by total history.
   * @param {Record<string, {at?: number, used?: number}>} store
   */
  function trimStore(store) {
    const now = Date.now();
    // Lazily purge expired negative entries (data == null); positive entries stay
    // available past TTL_MS for P2-3 stale-while-error until LRU eviction.
    for (const key of Object.keys(store)) {
      const entry = store[key];
      if (!entry || (entry.data == null && now - entry.at >= NEG_TTL_MS)) {
        delete store[key];
        dirty = true;
      }
    }
    const keys = Object.keys(store);
    const excess = keys.length - CACHE_MAX_ENTRIES;
    if (excess <= 0) return;
    keys.sort((a, b) => lastUsed(store[a]) - lastUsed(store[b]));
    for (const key of keys.slice(0, excess)) delete store[key];
    dirty = true; // the file must not keep growing after in-memory eviction
  }

  function parseRoute(json) {
    const fr = json?.response?.flightroute;
    if (!fr?.origin || !fr?.destination) return null;
    const airport = (a) => ({
      code: a.iata_code || a.icao_code || '',
      // R8：IATA/ICAO 分列 + 机场名（中文由客户端本地映射补全）。
      iata: a.iata_code || null,
      icao: a.icao_code || null,
      name: a.municipality || a.name || '',
      lat: Number.isFinite(a.latitude) ? a.latitude : null,
      lon: Number.isFinite(a.longitude) ? a.longitude : null,
    });
    return {
      airline: fr.airline?.name || null,
      origin: airport(fr.origin),
      destination: airport(fr.destination),
      source: 'adsbdb',
    };
  }

  function parseAircraft(json) {
    const a = json?.response?.aircraft;
    if (!a) return null;
    return {
      typeCode: a.icao_type || null, // ICAO designator, e.g. "B738" — feeds classifyAircraft
      typeName:
        a.manufacturer && a.type
          ? `${a.manufacturer} ${a.type}`
          : a.type || null,
      registration: a.registration || null,
      // R8：机龄（源未提供即 null，UI 降级，不编造）。
      ageYears: Number.isFinite(a.age_years)
        ? a.age_years
        : Number.isFinite(a.age)
          ? a.age
          : null,
      source: 'adsbdb',
    };
  }

  /**
   * HexDB `/api/v2/routes/<callsign>` → the same shape as adsbdb's route.
   * HexDB uses `latitude`/`longitude` and `icao`/`iata`; the UI expects
   * `code`/`lat`/`lon` plus a display name.
   *
   * @param {any} json
   * @param {string} callsign
   * @returns {{airline:string|null,origin:object,destination:object,source:string}|null}
   */
  function parseHexDbRoute(json, callsign) {
    const origin = json?.origin;
    const destination = json?.destination;
    if (!origin || !destination) return null;
    const airport = (a) => {
      const lat = Number(a.latitude);
      const lon = Number(a.longitude);
      return {
        code: a.iata || a.icao || '',
        iata: a.iata || null,
        icao: a.icao || null,
        name: a.name || '',
        lat: a.latitude != null && Number.isFinite(lat) ? lat : null,
        lon: a.longitude != null && Number.isFinite(lon) ? lon : null,
      };
    };
    return {
      airline: airlineFromCallsign(callsign)?.name || null,
      origin: airport(origin),
      destination: airport(destination),
      source: 'hexdb',
    };
  }

  /**
   * HexDB `/api/v2/aircraft/<hex>` → the same type fields as adsbdb.
   * HexDB has no age; leave it null rather than deriving a fake year.
   *
   * @param {any} json
   * @returns {{typeCode:string|null,typeName:string|null,registration:string|null,ageYears:null,source:string}|null}
   */
  function parseHexDbAircraft(json) {
    if (!json?.icao_type_code && !json?.type) return null;
    const typeName =
      [json.manufacturer, json.type].filter(Boolean).join(' ').trim() ||
      json.type ||
      null;
    return {
      typeCode: json.icao_type_code || null,
      typeName,
      registration: json.registration || null,
      ageYears: null,
      source: 'hexdb',
    };
  }

  /**
   * adsb.fi is the last aircraft fallback. Its response already has a tested
   * normalizer in adsbfi.js; this adapter keeps `year` (the source does not
   * publish age directly) so the detail card can derive an approximate age.
   *
   * @param {any} json
   * @returns {{typeCode:string|null,typeName:string|null,registration:string|null,ageYears:null,year:number|null,source:string}|null}
   */
  function parseAdsbFiAircraft(json) {
    const meta = normalizeAdsbFiAircraft(json);
    if (!meta) return null;
    return {
      typeCode: meta.typeCode,
      typeName: meta.typeName,
      registration: meta.registration,
      ageYears: null,
      year: meta.year,
      source: 'adsb.fi',
    };
  }

  /**
   * adsbdb 的路由库有按 ICAO 呼号（CQH6923）索引的，也有只按 IATA
   * 航班号（9C6923）索引的。用本地航司表把两种写法互转，避免同一班因为
   * 前缀口径不同而查不到；只改前缀，不猜航班号。
   * @param {string} key
   * @returns {string[]}
   */
  function callsignAliases(key) {
    const cs = String(key || '').toUpperCase();
    const airline = airlineFromCallsign(cs);
    if (!airline?.icao || !airline?.iata) return [];
    let suffix = null;
    let alias = null;
    if (cs.startsWith(airline.icao)) {
      suffix = cs.slice(airline.icao.length);
      alias = `${airline.iata}${suffix}`;
    } else if (cs.startsWith(airline.iata)) {
      suffix = cs.slice(airline.iata.length);
      alias = `${airline.icao}${suffix}`;
    }
    if (!suffix || !/^\d[A-Z0-9]*$/.test(suffix) || alias === cs) return [];
    return [alias];
  }

  async function fetchFallbackJson(url, timeoutMs) {
    const signal = AbortSignal.timeout(timeoutMs);
    const res = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal,
    });
    if (res.status === 404) return { payload: null, status: 404 };
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return {
      payload: await readResponseJsonCapped(
        res,
        FALLBACK_MAX_RESPONSE_BYTES,
        signal,
      ),
      status: res.status,
    };
  }

  /**
   * Secondary route/aircraft sources. Route: HexDB only. Aircraft: HexDB then
   * adsb.fi. A 404/empty body is “reachable but missing”, not a source outage;
   * only network/HTTP failures set networkFailed so the caller does not write
   * a false negative cache.
   *
   * @param {'route'|'aircraft'} collection
   * @param {string[]} lookupKeys
   * @returns {Promise<{data:object|null,networkFailed:boolean}>}
   */
  async function lookupFallback(collection, lookupKeys) {
    let networkFailed = false;
    if (collection === 'route') {
      for (const lookupKey of lookupKeys) {
        const started = Date.now();
        try {
          const { payload } = await fetchFallbackJson(
            `https://hexdb.io/api/v2/routes/${encodeURIComponent(lookupKey)}`,
            HEXDB_TIMEOUT_MS,
          );
          reportSourceResult('route', 'hexdb', {
            ok: true,
            ms: Date.now() - started,
          });
          const data = parseHexDbRoute(payload, lookupKey);
          if (data) return { data, networkFailed };
        } catch (error) {
          networkFailed = true;
          reportSourceResult('route', 'hexdb', {
            ok: false,
            error: error?.message || error,
            ms: Date.now() - started,
          });
        }
      }
      return { data: null, networkFailed };
    }

    const startedHexDb = Date.now();
    try {
      const { payload } = await fetchFallbackJson(
        `https://hexdb.io/api/v2/aircraft/${encodeURIComponent(lookupKeys[0])}`,
        HEXDB_TIMEOUT_MS,
      );
      reportSourceResult('aircraft', 'hexdb', {
        ok: true,
        ms: Date.now() - startedHexDb,
      });
      const data = parseHexDbAircraft(payload);
      if (data) return { data, networkFailed };
    } catch (error) {
      networkFailed = true;
      reportSourceResult('aircraft', 'hexdb', {
        ok: false,
        error: error?.message || error,
        ms: Date.now() - startedHexDb,
      });
    }

    const startedAdsbFi = Date.now();
    try {
      const { payload } = await fetchFallbackJson(
        `https://opendata.adsb.fi/api/v2/hex/${encodeURIComponent(lookupKeys[0])}`,
        ADSBDB_TIMEOUT_MS,
      );
      reportSourceResult('aircraft', 'adsbfi', {
        ok: true,
        ms: Date.now() - startedAdsbFi,
      });
      const data = parseAdsbFiAircraft(payload);
      if (data) return { data, networkFailed };
    } catch (error) {
      networkFailed = true;
      reportSourceResult('aircraft', 'adsbfi', {
        ok: false,
        error: error?.message || error,
        ms: Date.now() - startedAdsbFi,
      });
    }
    return { data: null, networkFailed };
  }

  function lookup(kind, key) {
    const store = kind === 'route' ? cache.routes : cache.aircraft;
    const hit = store[key];
    if (fresh(hit)) {
      hit.used = Date.now(); // recency only — see lastUsed()
      return Promise.resolve(hit.data);
    }
    const ik = `${kind}:${key}`;
    if (!inflight.has(ik)) {
      inflight.set(
        ik,
        (async () => {
          const lookupKeys =
            kind === 'route' ? [key, ...callsignAliases(key)] : [key];
          let networkFailed = false;
          let reachable = false;
          let lastMs = 0;
          try {
            for (const lookupKey of lookupKeys) {
              const url =
                kind === 'route'
                  ? `https://api.adsbdb.com/v0/callsign/${encodeURIComponent(lookupKey)}`
                  : `https://api.adsbdb.com/v0/aircraft/${encodeURIComponent(lookupKey)}`;
              const signal = AbortSignal.timeout(ADSBDB_TIMEOUT_MS);
              const started = Date.now();
              let res;
              try {
                res = await fetch(url, { signal });
              } catch {
                networkFailed = true;
                continue;
              }
              reachable = true;
              lastMs = Date.now() - started;
              if (res.ok) {
                const payload = await readResponseJsonCapped(
                  res,
                  ADSBDB_MAX_RESPONSE_BYTES,
                  signal,
                );
                const data =
                  kind === 'route'
                    ? parseRoute(payload)
                    : parseAircraft(payload);
                if (data) {
                  const at = Date.now();
                  // 只缓存原始 key；别名是一次查询策略，不是新的身份。
                  store[key] = { at, used: at, data };
                  dirty = true;
                  trimStore(store);
                  reportSourceResult(kind, 'adsbdb', {
                    ok: true,
                    ms: lastMs,
                  });
                  return data;
                }
                // HTTP 200 but no usable route/type: try aliases and fallbacks
                // instead of caching a false negative.
                continue;
              }
              if (res.status !== 404) networkFailed = true;
            }

            reportSourceResult(kind, 'adsbdb', {
              ok: reachable,
              error: reachable ? null : 'network error',
              ms: lastMs,
            });

            const fallback = await lookupFallback(kind, lookupKeys);
            if (fallback.data) {
              const at = Date.now();
              store[key] = {
                at,
                used: at,
                data: fallback.data,
                ttlMs: fallback.data.ttlMs ?? TTL_MS,
              };
              dirty = true;
              trimStore(store);
              return fallback.data;
            }

            // Last resort for routes: AirLabs → AviationStack through the
            // Tiana function. These carry real schedule/actual times, so they
            // get a 5-minute TTL instead of the keyless sources' 24 hours.
            let externalFailed = false;
            if (kind === 'route') {
              const external = await externalRoute.lookup(lookupKeys[0]);
              externalFailed = external.networkFailed;
              if (external.data) {
                const at = Date.now();
                store[key] = {
                  at,
                  used: at,
                  data: external.data,
                  ttlMs: external.data.ttlMs ?? TTL_MS,
                };
                dirty = true;
                trimStore(store);
                return external.data;
              }
            }

            if (!networkFailed && !fallback.networkFailed && !externalFailed) {
              const at = Date.now();
              store[key] = { at, used: at, data: null }; // known-missing
              dirty = true;
              trimStore(store);
            }
            // P2-3：上游故障时返回陈旧但可用的数据（stale-while-error），不再 null。
            return store[key]?.data ?? null;
          } catch {
            return store[key]?.data ?? null; // network error → stale if any
          } finally {
            inflight.delete(ik);
          }
        })(),
      );
    }
    return inflight.get(ik);
  }

  const installMiddleware = (server) => {
    server.middlewares.use('/api/adsbdb', async (req, res) => {
      res.requestMethod = req.method || 'GET';
      if (res.requestMethod !== 'GET' && res.requestMethod !== 'HEAD') {
        res.writeHead(405, {
          Allow: 'GET, HEAD',
          'Cache-Control': 'no-store',
          'Content-Type': 'text/plain; charset=utf-8',
        });
        res.end('Method Not Allowed');
        return;
      }
      // Refuse cross-site browser requests before the limiter or the upstream
      // sees them: another page must not spend this proxy's quota or fill its
      // cache through the visitor's browser. Keyless route, so the reverse-proxy
      // forwarding headers the README documents stay accepted.
      if (admitSameSiteKeyless(req, res)) return;
      const send = (status, obj) => {
        // Lookups are per-aircraft and change with the live traffic; a cached
        // 404 for a callsign would outlive the flight that used it.
        res.writeHead(status, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        });
        res.end(res.requestMethod === 'HEAD' ? undefined : JSON.stringify(obj));
      };
      // Parse and validate before the limiter: a malformed scan is free to
      // reject and must not spend the per-IP bucket genuine lookups need.
      const [, kind, rawKey] = String(req.url || '')
        .split('?')[0]
        .split('/');
      let collection;
      let key;
      if (kind === 'route') {
        key = String(rawKey || '').toUpperCase();
        if (!/^[A-Z0-9]{2,8}$/.test(key))
          return send(400, { error: 'invalid callsign' });
        collection = 'route';
      } else if (kind === 'type') {
        key = String(rawKey || '').toLowerCase();
        if (!/^[0-9a-f]{6}$/.test(key))
          return send(400, { error: 'invalid hex' });
        collection = 'aircraft';
      } else {
        return send(404, { error: 'unknown endpoint' });
      }
      if (!allow(clientNetworkKey(req))) {
        res.writeHead(429, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'Retry-After': '10',
        });
        res.end(
          res.requestMethod === 'HEAD'
            ? undefined
            : JSON.stringify({ error: 'Rate limit exceeded' }),
        );
        return;
      }
      try {
        await loadOnce();
        const data = await lookup(collection, key);
        return send(
          200,
          data
            ? { found: true, ...data, source: data.source || 'adsbdb' }
            : { found: false },
        );
      } catch (err) {
        console.error('[adsbdb-proxy] request failed');
        return send(500, { error: 'adsbdb proxy error' });
      }
    });
  };
  return {
    name: 'adsbdb-proxy',
    configureServer: installMiddleware,
    configurePreviewServer: installMiddleware,
  };
}
