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
import https from 'node:https';
import { createApiProxyPlugins } from '../server/providers/index.js';
import { applySecurityHeaders } from '../server/security-headers.mjs';

// Some Serverless egress networks have no working IPv6 route; prefer A
// records so upstream providers such as OpenSky's auth host do not stall on
// an unreachable AAAA address before falling back to IPv4.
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
  // Vercel 的 catch-all 路由可能把 req.url 规范化成 /api/[...path]；
  // 保留旧路径时直接使用，被改写成函数名时从查询串恢复原始 API 路径。
  if (pathname === '/api/[...path]' || pathname === '/api/[...path].js') {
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
  // adsb.lol regional fallback when the OpenSky OAuth host is unreachable
  // from this egress network. The browser app always sends its own lat/lon.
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
  // TEMPORARY diagnostic endpoint for region connectivity testing; removed
  // before final delivery. Never returns credentials or tokens.
  if (pathnameOf(req.url) === '/api/__diag') {
    const u = new URL(req.url, 'http://localhost');
    const mode = u.searchParams.get('mode') || 'token';
    const t0 = Date.now();
    try {
      if (mode === 'probe') {
        const probe = (opts) =>
          new Promise((resolve) => {
            const started = Date.now();
            const req = https.request(
              {
                method: 'GET',
                family: 4,
                timeout: 10000,
                ...opts,
              },
              (r) => {
                let len = 0;
                r.on('data', (c) => {
                  len += c.length;
                });
                r.on('end', () =>
                  resolve({
                    status: r.statusCode,
                    bytes: len,
                    ms: Date.now() - started,
                  }),
                );
              },
            );
            req.on('timeout', () => req.destroy(new Error('timeout')));
            req.on('error', (e) =>
              resolve({
                error: e.message,
                code: e.code || null,
                ms: Date.now() - started,
              }),
            );
            req.end();
          });
        const worker = 'flightweb-opensky-proxy.yuq1an9-flightweb.workers.dev';
        const tests = {
          worker: await probe({
            hostname: worker,
            path: '/?check=1',
            headers: { Host: worker, 'x-flightweb-proxy': 'flightweb-v1' },
          }),
          workerIp10421: await probe({
            hostname: '104.21.52.107',
            servername: worker,
            path: '/?check=2',
            headers: { Host: worker, 'x-flightweb-proxy': 'flightweb-v1' },
          }),
          workerIp10416: await probe({
            hostname: '104.16.132.229',
            servername: worker,
            path: '/?check=3',
            headers: { Host: worker, 'x-flightweb-proxy': 'flightweb-v1' },
          }),
          workersApex: await probe({ hostname: 'workers.dev', path: '/' }),
          example: await probe({ hostname: 'example.com', path: '/' }),
        };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ mode, tests }));
        return;
      }
      if (mode === 'cf') {
        const r = await fetch('https://www.cloudflare.com/', {
          signal: AbortSignal.timeout(12000),
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            mode,
            ok: r.ok,
            status: r.status,
            ms: Date.now() - t0,
          }),
        );
        return;
      }
      if (mode === 'relay4') {
        const outcome = await new Promise((resolve) => {
          const req = https.get(
            'https://flightweb-opensky-proxy.yuq1an9-flightweb.workers.dev/states?extended=1',
            {
              family: 4,
              headers: {
                'x-flightweb-proxy': 'flightweb-v1',
                accept: 'application/json',
              },
            },
            (r) => {
              let len = 0;
              r.on('data', (c) => {
                len += c.length;
              });
              r.on('end', () =>
                resolve({
                  ok: r.statusCode === 200,
                  status: r.statusCode,
                  bytes: len,
                  ms: Date.now() - t0,
                }),
              );
            },
          );
          req.setTimeout(15000, () => req.destroy(new Error('socket timeout')));
          req.on('error', (e) =>
            resolve({
              ok: false,
              ms: Date.now() - t0,
              error: e.message,
              code: e.code || null,
            }),
          );
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ mode, ...outcome }));
        return;
      }
      if (mode === 'relay-states') {
        const relay =
          'https://flightweb-opensky-proxy.yuq1an9-flightweb.workers.dev';
        const r = await fetch(`${relay}/states?extended=1`, {
          headers: {
            Accept: 'application/json',
            'x-flightweb-proxy': 'flightweb-v1',
          },
          signal: AbortSignal.timeout(15000),
        });
        let buf = null;
        try {
          buf = await r.arrayBuffer();
        } catch {}
        let count = null;
        try {
          count = JSON.parse(new TextDecoder().decode(buf))?.states?.length;
        } catch {}
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            mode,
            ok: r.ok,
            status: r.status,
            ms: Date.now() - t0,
            bytes: buf?.byteLength || 0,
            states: count,
          }),
        );
        return;
      }
      if (mode === 'token') {
        const body = new URLSearchParams({
          grant_type: 'client_credentials',
          client_id: process.env.OPENSKY_CLIENT_ID || '',
          client_secret: process.env.OPENSKY_CLIENT_SECRET || '',
        });
        const r = await fetch(
          'https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body,
            signal: AbortSignal.timeout(15000),
          },
        );
        let data = null;
        try {
          data = await r.json();
        } catch {}
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            mode,
            ok: r.ok,
            status: r.status,
            ms: Date.now() - t0,
            hasToken: !!data?.access_token,
            error: r.ok ? null : data?.error_description || data?.error || null,
          }),
        );
        return;
      }
      const r = await fetch(
        'https://opensky-network.org/api/states/all?extended=1',
        {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(15000),
        },
      );
      await r.body?.cancel().catch(() => {});
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          mode,
          ok: r.ok,
          status: r.status,
          ms: Date.now() - t0,
          length: r.headers.get('content-length'),
        }),
      );
      return;
    } catch (e) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          mode,
          ok: false,
          ms: Date.now() - t0,
          error: e?.message || String(e),
          name: e?.name || null,
          cause: e?.cause?.code || e?.cause?.message || null,
        }),
      );
      return;
    }
  }
  getProxies().handle(req, res);
}
