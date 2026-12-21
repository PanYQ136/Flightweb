/**
 * ADSB.lol / adsb.fi 区域（250 nm）点兜底缓存与抓取。
 * 从 opensky.js 拆出（P2-6 超大文件拆分），行为与原实现逐行一致：
 * 源作用域缓存键、单飞合并、按实际应答源回填缓存、失败回落 STALE。
 */
import { normalizeAdsbLolPointResponse } from '../../../src/state/adsbLolFallback.js';
import {
  coalesceProxyRequest,
  readResponseJsonCapped,
} from '../common/http.js';
import {
  ADSBFI_TIMEOUT_MS,
  ADSBLOL_POINT_TIMEOUT_MS,
} from '../common/timeouts.js';
import { adsbFiPointUrl } from './adsbfi.js';
import { adsbLolFallbackAnchor } from './openskyView.js';

/**
 * Regional civilian fallback cache. The key includes the actual upstream:
 * one anchor can be served by adsb.lol or adsb.fi, and a cached adsb.lol
 * response must never satisfy a manual adsb.fi selection (or vice versa).
 */
const _adsbLolPointCache = new Map();
/** Per-source/anchor single-flight map for concurrent regional fallback requests. */
const _adsbLolPointInFlight = new Map();
const ADSBLOL_POINT_CACHE_MS = 12000;
const ADSBLOL_POINT_CACHE_MAX = 80;
export const ADSBLOL_POINT_RADIUS_NM = 250;
const ADSBLOL_POINT_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
/** Source-scoped cache key so fallback sources cannot satisfy each other. */
function regionalPointCacheKey(lat, lon, source) {
  return `${source}:${Number(lat).toFixed(2)},${Number(lon).toFixed(2)}`;
}
export async function fetchAdsbLolPointFallback(req, prefer = null) {
  const anchor = adsbLolFallbackAnchor(req);
  if (!anchor) return null;
  const roundedLat = Math.round(anchor.latitude * 4) / 4;
  const roundedLon = Math.round(anchor.longitude * 4) / 4;
  const requestedSource =
    prefer === 'adsbfi' ? 'adsb.fi' : prefer === 'adsblol' ? 'adsb.lol' : null;
  const cacheSources = requestedSource
    ? [requestedSource]
    : ['adsb.lol', 'adsb.fi'];
  const cached =
    cacheSources
      .map((source) =>
        _adsbLolPointCache.get(
          regionalPointCacheKey(roundedLat, roundedLon, source),
        ),
      )
      .find(Boolean) || null;
  const now = Date.now();
  if (cached && now - cached.cachedAt < ADSBLOL_POINT_CACHE_MS) {
    return { ...cached, cacheStatus: 'HIT' };
  }

  const requestKey = regionalPointCacheKey(
    roundedLat,
    roundedLon,
    requestedSource || 'auto',
  );
  const request = coalesceProxyRequest(
    _adsbLolPointInFlight,
    requestKey,
    async () => {
      // R1：手动选源时优先该源，失败按固定链（跳过所选）继续；
      // 默认仍是 adsb.lol(8s) → adsb.fi(6s)。Vercel _egress 前者 ~13ms 失败。
      const regional = [
        {
          id: 'adsb.lol',
          url: `https://api.adsb.lol/v2/lat/${roundedLat}/lon/${roundedLon}/dist/${ADSBLOL_POINT_RADIUS_NM}`,
          timeoutMs: ADSBLOL_POINT_TIMEOUT_MS,
        },
        {
          id: 'adsb.fi',
          url: adsbFiPointUrl(roundedLat, roundedLon),
          timeoutMs: ADSBFI_TIMEOUT_MS,
        },
      ];
      const order =
        prefer === 'adsbfi'
          ? ['adsb.fi', 'adsb.lol']
          : prefer === 'adsblol'
            ? ['adsb.lol', 'adsb.fi']
            : ['adsb.lol', 'adsb.fi'];
      const sources = order
        .map((id) => regional.find((s) => s.id === id))
        .filter(Boolean);
      for (const source of sources) {
        const controller = new AbortController();
        const timeoutId = setTimeout(
          () => controller.abort(),
          source.timeoutMs,
        );
        try {
          const upstream = await fetch(source.url, {
            headers: {
              Accept: 'application/json',
              'User-Agent': 'gods-eye-view-regional-fallback/1.0',
            },
            signal: controller.signal,
          });
          if (!upstream.ok) throw new Error(`upstream HTTP ${upstream.status}`);
          const payload = await readResponseJsonCapped(
            upstream,
            ADSBLOL_POINT_MAX_RESPONSE_BYTES,
          );
          const normalized = normalizeAdsbLolPointResponse(payload);
          const record = {
            body: JSON.stringify(normalized),
            cachedAt: Date.now(),
            count: normalized.states.length,
            source: source.id,
          };
          // Cache by the source that actually answered. A fallback answer
          // must not be stored under the requested source, otherwise a later
          // manual selection would keep displaying the wrong provider.
          const actualKey = regionalPointCacheKey(
            roundedLat,
            roundedLon,
            source.id,
          );
          _adsbLolPointCache.delete(actualKey);
          _adsbLolPointCache.set(actualKey, record);
          while (_adsbLolPointCache.size > ADSBLOL_POINT_CACHE_MAX) {
            _adsbLolPointCache.delete(_adsbLolPointCache.keys().next().value);
          }
          return record;
        } catch (error) {
          console.warn(
            `[${source.id} Flights Fallback]`,
            error?.message || error,
          );
        } finally {
          clearTimeout(timeoutId);
        }
      }
      throw new Error('all regional fallbacks failed');
    },
  );
  try {
    const record = await request.promise;
    return { ...record, cacheStatus: request.shared ? 'INFLIGHT' : 'MISS' };
  } catch (error) {
    if (!request.shared && error?.name !== 'AbortError') {
      console.warn('[adsb regional Flights Fallback]', error?.message || error);
    }
    return cached ? { ...cached, cacheStatus: 'STALE' } : null;
  }
}
