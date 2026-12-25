/**
 * Public CCTV camera layer — same-origin entry points.
 *
 * The heavy lifting (about 200 per-agency camera-index adapters, the frame
 * proxy allowlist, the stream locator and the Skyline/YouTube resolvers) lives
 * in `./generated/osirisCctv.mjs`, an esbuild bundle of the OSIRIS CCTV route
 * handlers built by `scripts/build-cctv-bundle.mjs`. This module wires those
 * Web-standard handlers into FlightWeb's Connect middleware stack, with the
 * project's read-method gate, same-site check and rate limits in front.
 *
 * Mounted at /api/cctv (Connect strips the mount prefix from req.url):
 *   /                          catalogue  (?lat&lng&radius | ?bbox | ?region)
 *   /proxy?url=                image proxy, allowlisted camera hosts only
 *   /stream?src=…&cam=…        302 to a DOT's live stream / still
 *   /stream-status?url=        rtsp.me availability probe
 *   /frame?id=                 one camera's still frame (catalogue id only)
 *   /resolve?url=              Skyline / YouTube channel embed lookup
 *   /singapore /estonia /japan-roads /chile /andorra   frame redirects
 *
 * Every camera URL is fetched from the agency that publishes it; nothing here
 * talks to osirisai.live or any third-party aggregator.
 */

import { join } from 'node:path';
import * as bundle from './generated/osirisCctv.mjs';
import { makeRateLimiter, clientNetworkKey } from '../common/rate-limit.js';
import { admitReadMethod } from '../common/method.js';
import { admitSameSiteKeyless } from '../common/same-site.js';
import { reportSourceResult } from '../common/source-chain.js';

const SOURCE = 'cctv-public-cams';
const CAPABILITY = 'cctv';

const ROUTES = new Map([
  ['/', 'catalog'],
  ['/proxy', 'proxy'],
  ['/stream', 'stream'],
  ['/frame', 'frame'],
  ['/stream-status', 'streamStatus'],
  ['/resolve', 'resolve'],
  ['/singapore', 'singapore'],
  ['/estonia', 'estonia'],
  ['/japan-roads', 'japanRoads'],
  ['/chile', 'chile'],
  ['/andorra', 'andorra'],
]);

const DROP_HEADERS = new Set([
  'content-encoding',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
]);

function webHeaders(req) {
  const headers = new globalThis.Headers();
  for (const name of [
    'if-none-match',
    'x-forwarded-for',
    'user-agent',
    'accept',
  ]) {
    const value = req.headers?.[name];
    if (typeof value === 'string' && value) headers.set(name, value);
  }
  return headers;
}

/**
 * Run one bundle route handler for a Node req/res pair.
 * @param {string} name - key into the bundle export map
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 */
async function runRoute(name, req, res) {
  const route = bundle[name];
  if (!route || typeof route.GET !== 'function') {
    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'not_found' }));
    return { status: 404 };
  }
  const startedAt = Date.now();
  const suffix = String(req.url || '/');
  const target = `http://localhost/api/cctv${suffix.startsWith('/') ? suffix : `/${suffix}`}`;
  let response;
  try {
    if (name === 'proxy') {
      // The proxy handler reads request.nextUrl.searchParams (NextRequest).
      const nextUrl = { searchParams: new URL(target).searchParams };
      response = await route.GET({ nextUrl });
    } else {
      const init = {
        method: req.method === 'HEAD' ? 'HEAD' : 'GET',
        headers: webHeaders(req),
      };
      response = await route.GET(new globalThis.Request(target, init));
    }
  } catch (error) {
    res.writeHead(502, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end(
      JSON.stringify({
        ok: false,
        error: error?.message || 'cctv_route_failed',
      }),
    );
    return { status: 502, ms: Date.now() - startedAt };
  }

  const status = response.status;
  const outHeaders = {};
  response.headers.forEach((value, key) => {
    if (!DROP_HEADERS.has(key.toLowerCase())) outHeaders[key] = value;
  });
  if (!outHeaders['x-content-type-options']) {
    outHeaders['x-content-type-options'] = 'nosniff';
  }
  outHeaders['x-source'] = SOURCE;

  const bodyless =
    req.method === 'HEAD' ||
    status === 204 ||
    status === 304 ||
    (status >= 300 && status < 400);
  if (bodyless) {
    res.writeHead(status, outHeaders);
    res.end();
    return { status, ms: Date.now() - startedAt };
  }
  const body = Buffer.from(await response.arrayBuffer());
  outHeaders['content-length'] = String(body.length);
  res.writeHead(status, outHeaders);
  res.end(body);
  return { status, ms: Date.now() - startedAt, bytes: body.length };
}

/**
 * @param {{ root?: string, env?: NodeJS.ProcessEnv }} [options]
 */
export function cctvProxy({ root, env = process.env } = {}) {
  // Catalogue snapshot lives under the project's .cache/ (gitignored) unless
  // the operator points OSIRIS_CCTV_SNAPSHOT somewhere else.
  if (!env.OSIRIS_CCTV_SNAPSHOT) {
    env.OSIRIS_CCTV_SNAPSHOT = join(
      root || process.cwd(),
      '.cache',
      'cctv-catalog.json',
    );
  }
  const allow = makeRateLimiter({
    windowMs: 60_000,
    max: 240,
    globalMax: 1200,
  });

  async function handler(req, res) {
    if (admitReadMethod(req, res)) return;
    if (admitSameSiteKeyless(req, res)) return;
    if (!allow(clientNetworkKey(req))) {
      res.writeHead(429, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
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
    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', 'http://localhost').pathname;
    } catch {
      pathname = '/';
    }
    const normalised = pathname.replace(/\/+$/, '') || '/';
    const routeName = ROUTES.get(normalised);
    if (!routeName) {
      res.writeHead(404, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(
        req.method === 'HEAD'
          ? undefined
          : JSON.stringify({ ok: false, error: 'unknown_cctv_route' }),
      );
      return;
    }
    const outcome = await runRoute(routeName, req, res);
    if (routeName === 'catalog') {
      reportSourceResult(CAPABILITY, SOURCE, {
        ok: outcome.status === 200 || outcome.status === 304,
        error:
          outcome.status === 200 || outcome.status === 304
            ? undefined
            : `HTTP ${outcome.status}`,
        ms: outcome.ms,
        cooldownMs: 60_000,
      });
    }
  }

  function install(server) {
    server.middlewares.use('/api/cctv', handler);
  }

  return {
    name: 'cctv-public',
    configureServer: install,
    configurePreviewServer: install,
    bundle,
  };
}

/** Exported for unit tests that exercise the routing table without a server. */
export const CCTV_ROUTES = [...ROUTES.keys()];
