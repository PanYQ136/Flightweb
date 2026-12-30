/**
 * Vercel 单一共享 API 入口（Serverless Function）。
 *
 * FlightWeb 的 40 余个 `/api/*` 代理原本挂在 `server.mjs` 的常驻 Node 进程里；
 * Vercel 上不能常驻进程，所以这里把同一份 `createApiProxyPlugins()` 装进一个
 * Connect 风格的最小中间件栈，由 Vercel 的 Node Function 在每次请求时调用。
 *
 * - 业务实现完全复用 `server/providers/**`，与本地 `server.mjs` 同源；
 * - 无 `server.listen`、无 socket.io（前端自带 30 s HTTP 轮询兜底）；
 * - 请求路径保持原始 `/api/...`，路由规则与本地一致；
 * - 不读本地 `.env.local`（Vercel 用项目环境变量注入），也不写本地文件。
 */
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { setDefaultResultOrder } from 'node:dns';
import { createApiProxyPlugins } from '../server/providers/index.js';
import { applySecurityHeaders } from '../server/security-headers.mjs';

// Some Serverless egress networks have no working IPv6 route; prefer A
// records so upstream providers do not stall on an unreachable AAAA address.
setDefaultResultOrder('ipv4first');

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

function pathnameOf(url) {
  return String(url || '/').split('?')[0];
}

/**
 * Minimal Connect-compatible middleware stack (same contract as server.mjs):
 * `use(path, fn)` prefix-matched on a path segment boundary, req.url trimmed
 * while the handler runs and restored when it calls next().
 */
function createMiddlewareStack() {
  const stack = [];
  const handle = (req, res, out) => {
    let index = 0;
    let removedRoute = '';
    req.originalUrl = req.url;
    const settle = (err) => {
      if (err) {
        console.error(`[api] ${req.url} → ${err?.stack || err}`);
        if (res.headersSent) {
          if (!res.writableEnded) res.destroy?.();
          if (typeof out === 'function') return out(err);
          return;
        }
        res.writeHead(500, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        });
        return res.end(JSON.stringify({ error: 'Internal API error' }));
      }
      if (removedRoute) {
        req.url = req.originalUrl;
        removedRoute = '';
      }
      const layer = stack[index++];
      if (!layer) {
        if (!res.headersSent) {
          res.writeHead(404, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          });
          res.end(JSON.stringify({ error: 'Not found' }));
        }
        return out?.();
      }
      const current = req.url;
      if (layer.route) {
        const pathname = pathnameOf(current).toLowerCase();
        const route = layer.route.toLowerCase();
        if (!pathname.startsWith(route)) return settle();
        const boundary = pathname[route.length];
        if (boundary && boundary !== '/' && boundary !== '.') return settle();
        if (layer.route !== '/') {
          removedRoute = layer.route;
          req.url = current.slice(layer.route.length);
          if (req.url[0] !== '/') req.url = `/${req.url}`;
        }
      }
      let advanced = false;
      const next = (err) => {
        if (advanced) return;
        advanced = true;
        settle(err);
      };
      Promise.resolve()
        .then(() => layer.fn(req, res, next))
        .catch(next);
    };
    settle();
  };
  return {
    use(route, fn) {
      if (typeof route === 'function') stack.push({ route: '/', fn: route });
      else if (typeof fn === 'function') stack.push({ route, fn });
      return this;
    },
    handle,
    routes() {
      return stack.map((layer) => layer.route);
    },
  };
}

let proxies = null;

function getProxies() {
  if (proxies) return proxies;
  proxies = createMiddlewareStack();
  for (const plugin of createApiProxyPlugins({ root: ROOT })) {
    const install = plugin.configurePreviewServer || plugin.configureServer;
    install?.({ middlewares: proxies });
  }
  return proxies;
}

function normalizeRequestUrl(req) {
  const raw = String(req.url || '/');
  let normalized = raw;
  let pathname = pathnameOf(raw);
  // Vercel 的 api/[...path].js catch-all 当前只会匹配单段路径（/api/flights 可以，
  // /api/terrain/heights、/api/adsbdb/type/:icao 会直接 404 NOT_FOUND）。
  // 因此入口改成普通 api/index.js，由 vercel.json rewrite 把 /api/(.*) 转到
  // /api/index?__path=$1，这里从查询串恢复原始 API 路径与其余查询参数。
  if (
    pathname === '/api/index' ||
    pathname === '/api/index.js' ||
    pathname === '/api' ||
    pathname === '/api/[...path]' ||
    pathname === '/api/[...path].js'
  ) {
    const url = new URL(raw, 'http://localhost');
    const original = url.searchParams.get('__path');
    if (original) {
      url.searchParams.delete('__path');
      const suffix = url.searchParams.toString();
      const restored = `/api/${original.replace(/^\/+/, '')}`;
      normalized = `${restored}${suffix ? `?${suffix}` : ''}`;
    }
  }
  // Bare `/api/flights` probes (no viewport) still need an anchor for the
  // adsb.lol regional fallback if the OpenSky snapshot is unavailable. The
  // browser app always sends its own lat/lon.
  const parsed = new URL(normalized, 'http://localhost');
  if (
    parsed.pathname === '/api/flights' &&
    !parsed.searchParams.has('lat') &&
    !parsed.searchParams.has('lon')
  ) {
    parsed.searchParams.set('lat', '26.0745');
    parsed.searchParams.set('lon', '119.2965');
    return `${parsed.pathname}?${parsed.searchParams.toString()}`;
  }
  return normalized;
}

export default async function handler(req, res) {
  applySecurityHeaders(res);
  req.url = normalizeRequestUrl(req);
  getProxies().handle(req, res);
}
