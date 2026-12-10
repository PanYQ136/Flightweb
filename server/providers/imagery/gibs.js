/**
 * P2-12 授权闭环配套：NASA GIBS 瓦片同源代理。
 *
 * 直连 `gibs.earthdata.nasa.gov` 在部分网络（含本机 Chrome/代理规则）会被
 * ERR_CONNECTION_CLOSED 拦截，而 Node 侧抓取正常。改为浏览器只请求同源
 * `/api/imagery/gibs/<z>/<y>/<x>.jpeg`，由服务端转发；同时把瓦片放进进程内
 * LRU，减少上游请求。GIBS 影像为 NASA 公有领域，只需署名（见 DATA_SOURCES）。
 *
 * 固定 Blue Marble 图层与 Level 0..8，路径参数严格校验，不能拿它当任意
 * URL 代理用。
 */
import {
  coalesceProxyRequest,
  readResponseBytesCapped,
} from '../common/http.js';
import { admitSameSiteKeyless } from '../common/same-site.js';
import { IMAGERY_TILE_TIMEOUT_MS } from '../common/timeouts.js';

const GIBS_BASE =
  'https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/' +
  'BlueMarble_ShadedRelief_Bathymetry/default/GoogleMapsCompatible_Level8';

const MAX_LEVEL = 8;
const CACHE_MAX = 600;
const MAX_CONCURRENT_FETCH = 8;
const cache = new Map(); // key -> { buf }
const inFlight = new Map();
let activeFetches = 0;
const fetchQueue = [];

async function withFetchSlot(fn) {
  if (activeFetches >= MAX_CONCURRENT_FETCH) {
    await new Promise((resolve) => fetchQueue.push(resolve));
  }
  activeFetches += 1;
  try {
    return await fn();
  } finally {
    activeFetches -= 1;
    const next = fetchQueue.shift();
    if (next) next();
  }
}

function parseTile(pathname) {
  const m = /^\/(\d+)\/(\d+)\/(\d+)\.jpe?g$/.exec(pathname);
  if (!m) return null;
  const z = Number(m[1]);
  const y = Number(m[2]);
  const x = Number(m[3]);
  if (!Number.isInteger(z) || z < 0 || z > MAX_LEVEL) return null;
  const span = 2 ** z;
  if (y < 0 || y >= span || x < 0 || x >= span) return null;
  return { z, y, x };
}

function remember(key, value) {
  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

export function gibsImageryProxy() {
  const install = (server) => {
    server.middlewares.use('/api/imagery/gibs', async (req, res) => {
      // 同站校验：拒绝跨站浏览器请求，防止外站页面借访客的浏览器把 NASA GIBS
      // 的瓦片流量和本进程的缓存当成自己的用。Keyless 路由，反向代理的转发
      // 头照常放行。
      if (admitSameSiteKeyless(req, res)) return;
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { Allow: 'GET, HEAD' });
        res.end();
        return;
      }
      const tile = parseTile((req.url || '').split('?')[0]);
      if (!tile) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(req.method === 'HEAD' ? undefined : 'bad tile');
        return;
      }
      const key = `${tile.z}/${tile.y}/${tile.x}`;
      const hit = cache.get(key);
      if (hit) {
        res.writeHead(200, {
          // 固定成 image/jpeg 并加 nosniff：瓦片类型由本代理说了算，浏览器
          // 不会把上游的响应头当成可嗅探的脚本类型。
          'Content-Type': 'image/jpeg',
          'X-Content-Type-Options': 'nosniff',
          'Content-Length': hit.buf.length,
          'Cache-Control': 'public, max-age=86400',
        });
        if (req.method === 'HEAD') res.end();
        else res.end(hit.buf);
        return;
      }
      const { promise } = coalesceProxyRequest(inFlight, key, () =>
        withFetchSlot(async () => {
          try {
            const upstream = await fetch(`${GIBS_BASE}/${key}.jpeg`, {
              signal: AbortSignal.timeout(IMAGERY_TILE_TIMEOUT_MS),
            });
            if (!upstream.ok) {
              return { status: 502, text: `upstream ${upstream.status}` };
            }
            const upstreamType = String(
              upstream.headers.get('content-type') || '',
            ).toLowerCase();
            if (!upstreamType.startsWith('image/')) {
              return { status: 502, text: 'upstream content-type not image' };
            }
            const buf = Buffer.from(
              await readResponseBytesCapped(upstream, 2 * 1024 * 1024),
            );
            remember(key, { buf });
            return { status: 200, buf };
          } catch (error) {
            if (error?.code === 'RESPONSE_TOO_LARGE') {
              return { status: 502, text: 'upstream response too large' };
            }
            const isTimeout =
              error?.name === 'TimeoutError' ||
              error?.name === 'AbortError' ||
              error?.code === 'ETIMEDOUT' ||
              error?.cause?.code === 'ETIMEDOUT';
            if (isTimeout) {
              return { status: 504, text: 'upstream timeout' };
            }
            return { status: 502, text: 'upstream unavailable' };
          }
        }),
      );
      const outcome = await promise;
      if (outcome.status !== 200) {
        res.writeHead(outcome.status, {
          'Content-Type': 'text/plain; charset=utf-8',
        });
        res.end(req.method === 'HEAD' ? undefined : outcome.text);
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'X-Content-Type-Options': 'nosniff',
        'Content-Length': outcome.buf.length,
        'Cache-Control': 'public, max-age=86400',
      });
      if (req.method === 'HEAD') res.end();
      else res.end(outcome.buf);
    });
  };
  return {
    name: 'gibs-imagery-proxy',
    configureServer: install,
    configurePreviewServer: install,
  };
}
