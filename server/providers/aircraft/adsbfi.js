/**
 * server/providers/aircraft/adsbfi.js — adsb.fi 独立 provider（R1）。
 * 旧版 import 的 ./upstream.js / ./normalize.js 是死引用（历史遗留），
 * 现按 adsb-lol.js / opensky.js 的既有模式重写：单飞合并 + TTL 缓存 +
 * 字节上限 + 超时预算，normalize 复用 adsbLolFallback（adsb v2/v3 同形态）。
 * 挂载 /api/adsbfi/flights?lat=&lon=&dist=（区域点查询）。
 */
import { normalizeAdsbLolPointResponse } from '../../../src/state/adsbLolFallback.js';
import {
  coalesceProxyRequest,
  readResponseJsonCapped,
} from '../common/http.js';
import { clientNetworkKey, makeRateLimiter } from '../common/rate-limit.js';
import { requiredFiniteQueryNumber } from '../common/query.js';
import { admitSameSiteKeyless } from '../common/same-site.js';
import { ADSBFI_TIMEOUT_MS } from '../common/timeouts.js';

const ADSBFI_CACHE_MS = 10_000;
const ADSBFI_CACHE_MAX = 80;
const ADSBFI_MAX_BYTES = 8 * 1024 * 1024;
const ADSBFI_DEFAULT_DIST_NM = 250;
const ADSBFI_META_CACHE_MS = 10 * 60_000;
const ADSBFI_META_CACHE_MAX = 500;

const _cache = new Map();
const _inFlight = new Map();
const _metaCache = new Map();
const _metaInFlight = new Map();

export function adsbFiPointUrl(lat, lon, distNm = ADSBFI_DEFAULT_DIST_NM) {
  return `https://opendata.adsb.fi/api/v2/lat/${lat}/lon/${lon}/dist/${distNm}`;
}

export function adsbFiHexUrl(hex) {
  return `https://opendata.adsb.fi/api/v2/hex/${encodeURIComponent(hex)}`;
}

/** adsb.fi 单机响应 → 详情卡只需要的四个字段；无记录返回 null。 */
export function normalizeAdsbFiAircraft(payload) {
  const ac = Array.isArray(payload?.ac) ? payload.ac[0] : null;
  if (!ac?.hex) return null;
  const clean = (v) => {
    const s = String(v ?? '').trim();
    return s || null;
  };
  const year = Number(ac.year);
  return {
    hex: String(ac.hex).toLowerCase(),
    registration: clean(ac.r),
    typeCode: clean(ac.t),
    typeName: clean(ac.desc),
    year: Number.isFinite(year) && year > 1900 && year <= 2100 ? year : null,
    owner: clean(ac.ownOp),
    category: clean(ac.category),
    source: 'adsb.fi',
  };
}

/** 纯函数：请求 → 缓存锚点（0.25° 网格），非法视图返回 null。 */
export function adsbFiAnchor(req) {
  const incoming = new URL(req?.url || '', 'http://localhost');
  const latitude = requiredFiniteQueryNumber(incoming.searchParams, 'lat');
  const longitude = requiredFiniteQueryNumber(incoming.searchParams, 'lon');
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90)
    return null;
  if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180)
    return null;
  const distRaw = Number(incoming.searchParams.get('dist'));
  const distNm =
    Number.isFinite(distRaw) && distRaw > 0 && distRaw <= 500
      ? distRaw
      : ADSBFI_DEFAULT_DIST_NM;
  return {
    lat: Math.round(latitude * 4) / 4,
    lon: Math.round(longitude * 4) / 4,
    distNm,
  };
}

async function fetchAdsbFiPoint(anchor) {
  const key = `${anchor.lat.toFixed(2)},${anchor.lon.toFixed(2)},${anchor.distNm}`;
  const cached = _cache.get(key);
  const now = Date.now();
  if (cached && now - cached.cachedAt < ADSBFI_CACHE_MS)
    return { ...cached, cacheStatus: 'HIT' };
  const request = coalesceProxyRequest(_inFlight, key, async () => {
    const upstream = await fetch(
      adsbFiPointUrl(anchor.lat, anchor.lon, anchor.distNm),
      {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'flight-web-adsbfi/1.0',
        },
        signal: AbortSignal.timeout(ADSBFI_TIMEOUT_MS),
      },
    );
    if (!upstream.ok)
      throw new Error(`adsb.fi upstream HTTP ${upstream.status}`);
    const payload = await readResponseJsonCapped(upstream, ADSBFI_MAX_BYTES);
    const normalized = normalizeAdsbLolPointResponse(payload);
    const record = {
      body: JSON.stringify(normalized),
      cachedAt: Date.now(),
      count: normalized.states.length,
      source: 'adsb.fi',
    };
    _cache.delete(key);
    _cache.set(key, record);
    while (_cache.size > ADSBFI_CACHE_MAX)
      _cache.delete(_cache.keys().next().value);
    return record;
  });
  try {
    const record = await request.promise;
    return { ...record, cacheStatus: request.shared ? 'INFLIGHT' : 'MISS' };
  } catch (error) {
    if (!request.shared && error?.name !== 'AbortError')
      console.warn('[adsb.fi]', error?.message || error);
    return cached ? { ...cached, cacheStatus: 'STALE' } : null;
  }
}

async function fetchAdsbFiAircraft(hex) {
  const cached = _metaCache.get(hex);
  if (cached && Date.now() - cached.cachedAt < ADSBFI_META_CACHE_MS)
    return { ...cached, cacheStatus: 'HIT' };
  const request = coalesceProxyRequest(_metaInFlight, hex, async () => {
    try {
      const upstream = await fetch(adsbFiHexUrl(hex), {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'flight-web-adsbfi/1.0',
        },
        signal: AbortSignal.timeout(ADSBFI_TIMEOUT_MS),
      });
      if (!upstream.ok)
        throw new Error(`adsb.fi upstream HTTP ${upstream.status}`);
      const payload = await readResponseJsonCapped(upstream, ADSBFI_MAX_BYTES);
      const aircraft = normalizeAdsbFiAircraft(payload);
      const record = { aircraft, cachedAt: Date.now() };
      _metaCache.delete(hex);
      _metaCache.set(hex, record);
      while (_metaCache.size > ADSBFI_META_CACHE_MAX)
        _metaCache.delete(_metaCache.keys().next().value);
      return { ...record, cacheStatus: 'MISS' };
    } catch (error) {
      if (error?.name !== 'AbortError')
        console.warn('[adsb.fi hex]', error?.message || error);
      return cached ? { ...cached, cacheStatus: 'STALE' } : null;
    }
  });
  return request.promise;
}

/** Vite plugin + Connect  middleware：/api/adsbfi/flights 区域点查询。 */
export function adsbFiProxy() {
  /**
   * Requests/min/client. adsb.fi 是免费开放数据、没有公布配额，限流保护的是
   * 上游的善意与本进程的区域缓存（缓存键是 0.25° 网格，换一批坐标就能把
   * 缓存打散）。正常只随视口取一次区域快照，20/min 已够用；全局 60/min
   * 兜底，防止换 IP 的一台主机把其他客户端一起挤掉。
   */
  const allow = makeRateLimiter({
    windowMs: 60_000,
    max: 20,
    globalMax: 60,
  });

  const handler = async (req, res, next) => {
    try {
      if (new URL(req.url || '/', 'http://localhost').pathname !== '/')
        return next();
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
      // 同站校验：拒绝跨站浏览器请求，防止外站页面借访客的浏览器拉取
      // adsb.fi 区域快照并占掉访客自己的限流额度。Keyless 路由，反向代理的
      // 转发头照常放行。
      if (admitSameSiteKeyless(req, res)) return;
      // 限流：按网络地址计桶（IPv6 隐私地址轮换也逃不掉），超限直接 429。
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
      const anchor = adsbFiAnchor(req);
      if (!anchor) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          res.requestMethod === 'HEAD'
            ? undefined
            : JSON.stringify({ error: 'lat/lon required' }),
        );
        return;
      }
      const point = await fetchAdsbFiPoint(anchor);
      if (!point) {
        res.writeHead(502, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'X-Flight-Source': 'adsb.fi',
        });
        res.end(
          res.requestMethod === 'HEAD'
            ? undefined
            : JSON.stringify({ error: 'adsb.fi unavailable' }),
        );
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'X-Feed-Source': 'adsb.fi',
        'X-Flight-Source': 'adsb.fi',
        'X-Flight-Coverage': `${anchor.distNm}nm regional (adsb.fi)`,
        'X-Flight-Count': String(point.count),
        'X-Feed-Cache': point.cacheStatus,
        'X-Feed-Age-Ms': String(Math.max(0, Date.now() - point.cachedAt)),
      });
      res.end(res.requestMethod === 'HEAD' ? undefined : point.body);
    } catch (e) {
      console.error('[adsb.fi Proxy]', e.message);
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(
        res.requestMethod === 'HEAD'
          ? undefined
          : JSON.stringify({ error: 'adsb.fi proxy error' }),
      );
    }
  };
  /**
   * 单机元数据：详情卡选中时才请求，正常每次一架；60/min 足够人工连点，
   * 全局 180/min 防止脚本枚举 24-bit hex 打满上游。
   */
  const metaAllow = makeRateLimiter({
    windowMs: 60_000,
    max: 60,
    globalMax: 180,
  });
  const metaHandler = async (req, res, next) => {
    try {
      const path = new URL(req.url || '/', 'http://localhost').pathname;
      if (path === '/') return next();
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
      if (admitSameSiteKeyless(req, res)) return;
      if (!metaAllow(clientNetworkKey(req))) {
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
      const hex = path.split('/').filter(Boolean)[0]?.toLowerCase() || '';
      if (!/^[0-9a-f]{6}$/.test(hex)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          res.requestMethod === 'HEAD'
            ? undefined
            : JSON.stringify({ error: 'hex must be 6 lowercase hex' }),
        );
        return;
      }
      const meta = await fetchAdsbFiAircraft(hex);
      if (!meta) {
        res.writeHead(502, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'X-Feed-Source': 'adsb.fi',
        });
        res.end(
          res.requestMethod === 'HEAD'
            ? undefined
            : JSON.stringify({ error: 'adsb.fi unavailable' }),
        );
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'X-Feed-Source': 'adsb.fi',
        'X-Feed-Cache': meta.cacheStatus,
      });
      res.end(
        res.requestMethod === 'HEAD'
          ? undefined
          : JSON.stringify(
              meta.aircraft
                ? { found: true, aircraft: meta.aircraft }
                : { found: false },
            ),
      );
    } catch (e) {
      console.error('[adsb.fi hex]', e.message);
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(
        res.requestMethod === 'HEAD'
          ? undefined
          : JSON.stringify({ error: 'adsb.fi hex proxy error' }),
      );
    }
  };
  const install = (server) => {
    server.middlewares.use('/api/adsbfi/flights', handler);
    server.middlewares.use('/api/adsbfi/hex', metaHandler);
  };
  return {
    name: 'adsbfi-proxy',
    configureServer: install,
    configurePreviewServer: install,
    handler,
    metaHandler,
  };
}
