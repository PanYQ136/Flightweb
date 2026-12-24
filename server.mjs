/**
 * Zero-dependency static host for the built page, plus the same five /api
 * proxies Vite mounts in dev and preview.
 *
 * Why this exists: `vite preview` also serves `dist/`, but that pulls all of
 * Vite and its plugins into the runtime. This file needs nothing but Node, so a
 * built tree can be handed to any machine with a current Node and still get
 * live flight data.
 *
 *   npm run build && node server.mjs          # http://127.0.0.1:4325
 *   HOST=0.0.0.0 node server.mjs             # expose on the LAN at 4325
 *
 * The providers are the very same modules Vite loads; they export plugin
 * objects whose `configureServer`/`configurePreviewServer` installs a
 * Connect-style middleware. `createMiddlewareStack` below reproduces the part
 * of Connect they actually rely on — `use(path, fn)` with prefix matching and
 * the `req.url` trim/restore dance — so both entry points run one
 * implementation of each route instead of two that drift.
 */

import {
  appendFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { AsyncLocalStorage } from 'node:async_hooks';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGzip } from 'node:zlib';
import { createApiProxyPlugins } from './server/providers/index.js';
import { loadLocalEnv } from './server/providers/common/local-env.js';
import { resolveFlightWebPort } from './server/port.mjs';
import { isPathInside, resolveFsltlBakedRoot } from './server/fsltl-baked.mjs';
import { attachRealtime, internalFlightFetcher } from './server/realtime.js';
import { admitSameSiteKeyless } from './server/providers/common/same-site.js';
import { cacheControlFor } from './server/cache-policy.mjs';
import { isEtagHit, pickEncoding } from './server/encoding.mjs';
import { applySecurityHeaders } from './server/security-headers.mjs';
import {
  clientNetworkKey,
  makeRateLimiter,
} from './server/providers/common/rate-limit.js';

const ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)));
const DIST = join(ROOT, 'dist');
/**
 * 已烘整机涂装（out/fsltl-baked）不复制进 dist/public：
 * 201 个 GLB 约 500MB，dist 和 public 各存一份会白占空间。只在
 * `/models/fsltl/baked/<TYPE>_<CODE>.glb` 前缀下按白名单文件名回源。
 */
const BAKED_ROOT = resolveFsltlBakedRoot(ROOT);
// Server-only keys are kept in `.env.local` (gitignored) and loaded here before
// any provider reads process.env. Explicit environment variables always win.
loadLocalEnv(ROOT);
const PORT = resolveFlightWebPort();
const HOST = process.env.HOST || '127.0.0.1';

// OpenSky OAuth（R16，2026-11-21）：env 未显式给出时，回退到工程内本地凭证
// 文件 data/opensky-credentials.json（OpenSky 账户页下载格式，clientId/clientSecret
// 或 client_id/client_secret 均可；.gitignore 已排除）。显式 env 永远优先，
// 删掉该文件即回到匿名模式，provider 逻辑零改动。
if (
  !process.env.OPENSKY_CLIENT_ID &&
  !process.env.OPENSKY_CREDENTIALS_FILE &&
  existsSync(join(ROOT, 'data', 'opensky-credentials.json'))
) {
  process.env.OPENSKY_CREDENTIALS_FILE = join(
    ROOT,
    'data',
    'opensky-credentials.json',
  );
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.ktx2': 'image/ktx2',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.xml': 'application/xml; charset=utf-8',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
};

/** Text-like payloads worth gzipping; binary models/images already are not. */
const COMPRESSIBLE = new Set([
  '.html',
  '.js',
  '.mjs',
  '.css',
  '.json',
  '.map',
  '.svg',
  '.xml',
  '.txt',
  '.gltf',
]);

function notFound(res, req = res.req) {
  if (res.headersSent) return res.end();
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end(req?.method === 'HEAD' ? undefined : 'Not found');
}

function methodNotAllowed(req, res) {
  // Drain a request body before answering, otherwise keep-alive sockets can
  // be left with unread bytes and the next request is misparsed.
  req.resume();
  res.writeHead(405, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    allow: 'GET, HEAD',
  });
  res.end('Method Not Allowed');
}

/**
 * HEAD gets the same semantic headers as the JSON API (no body, no upstream
 * fetch, no misleading 204). Dynamic X-* headers depend on a particular GET
 * snapshot, so they are intentionally omitted.
 */
// A-7：HEAD 与 GET 路由一致——已知路由直接取自实际安装的 middleware 栈，
// 不再手维护 API_HEAD_PREFIXES（曾漏掉 /api/adsbfi、/api/imagery 等，
// 让 GET 可用的路由在 HEAD 下返回 404）。匹配口径与栈前缀匹配逐位一致。
function apiHead(url, res) {
  const path = pathnameOf(url).toLowerCase();
  const known = proxies.routes().some((route) => {
    const r = route.toLowerCase();
    if (r === '/') return true;
    if (!path.startsWith(r)) return false;
    const boundary = path[r.length];
    return !boundary || boundary === '/' || boundary === '.';
  });
  if (!known) return notFound(res);
  res.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end();
}

/** Rejections that are already handled at the request boundary and may continue. */
function isRecoverableRejection(reason) {
  const name = reason?.name;
  const code = reason?.code;
  return (
    name === 'AbortError' ||
    name === 'TimeoutError' ||
    code === 'ABORT_ERR' ||
    code === 'ECONNRESET' ||
    code === 'EPIPE' ||
    code === 'ERR_STREAM_DESTROYED' ||
    code === 'RESPONSE_TOO_LARGE'
  );
}

function pathnameOf(url) {
  try {
    return new URL(url || '/', 'http://localhost').pathname;
  } catch {
    return '/';
  }
}

/**
 * Minimal Connect: `use(path, fn)` stack, prefix-matched the way Connect does
 * it (segment boundary, `req.url` trimmed while the handler runs and restored
 * when it calls `next`). The providers depend on both halves — `openSkyProxy`
 * asserts it is mounted at '/' after the trim, and `trackBackfillProxies`
 * mounts under a path that `openSkyProxy` falls through to.
 */
function createMiddlewareStack() {
  const stack = [];
  const handle = (req, res, out) => {
    let index = 0;
    let removedRoute = '';
    req.originalUrl = req.url;
    const settle = (err) => {
      if (err) {
        process.stderr.write(`[api] ${req.url} → ${err?.stack || err}\n`);
        // P2-10：中间件 500 也要带 content-type 与可解析 body，客户端才能区分
        // "服务端坏了" 与 "空响应"。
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
        notFound(res);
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
      // Route the call through a promise chain instead of try/catch: every
      // provider handler here is `async`, so a rejection arrives *after* the
      // synchronous frame has returned and try/catch never sees it. Without
      // this, `await`-thrown errors escape as unhandled rejections (fatal under
      // Node's default mode) instead of reaching the error path below.
      Promise.resolve()
        .then(() => layer.fn(req, res, next))
        .catch(next);
    };
    settle();
  };
  return {
    use(route, fn) {
      if (typeof route === 'function') {
        stack.push({ route: '/', fn: route });
      } else if (typeof fn === 'function') {
        stack.push({ route, fn });
      }
      return this;
    },
    handle,
    /** A-7：已安装路由清单，HEAD 与 GET 共用同一事实来源。 */
    routes() {
      return stack.map((layer) => layer.route);
    },
  };
}

/** Resolve a URL path inside `dist/`, refusing anything that escapes it. */
function resolveStatic(urlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath.split('?')[0]);
  } catch {
    return null; // malformed percent-encoding
  }
  if (decoded.includes('\0')) return null;
  const rel = normalize(decoded).replace(/^([/\\])+/, '');
  const abs = join(DIST, rel);
  if (abs !== DIST && !abs.startsWith(DIST + sep)) return null;
  const fwd = rel.replace(/\\/g, '/');
  // 整机涂装 GLB：public 里没有副本，按白名单文件名从 out/fsltl-baked 回源。
  if (fwd.startsWith('models/fsltl/baked/')) {
    const name = fwd.slice('models/fsltl/baked/'.length);
    if (!/^[A-Za-z0-9_]+\.glb$/.test(name)) return null;
    const bakedAbs = join(BAKED_ROOT, name);
    if (isPathInside(BAKED_ROOT, bakedAbs) && existsSync(bakedAbs))
      return bakedAbs;
  }
  // 官方 FSLTL 底模：shader 涂装路线用它配外部图集，UV 未被二次转换破坏。
  if (fwd.startsWith('models/fsltl/official/')) {
    const name = fwd.slice('models/fsltl/official/'.length);
    if (!/^[A-Za-z0-9_]+\.glb$/.test(name)) return null;
    const officialAbs = join(BAKED_ROOT, `FSLTL_${name}`);
    if (isPathInside(BAKED_ROOT, officialAbs) && existsSync(officialAbs))
      return officialAbs;
  }
  // R8: 涂装资产（1.2GB / 3406 GLB）不进 dist，prod 直接从 public 提供。
  // 仅 /models/ 前缀回退，且复用同一路径穿越防护。
  if (rel.replace(/\\/g, '/').startsWith('models/')) {
    const pubAbs = join(ROOT, 'public', rel);
    if (pubAbs.startsWith(join(ROOT, 'public') + sep) && existsSync(pubAbs))
      return pubAbs;
  }
  // 详情卡航司 logo（125 个 PNG）：build:api 会复制到 dist/assets/logos；
  // 根 assets/logos 回退保留，确保直接起 server.mjs 或未带 public 副本时仍可服务。
  // /assets/logos/ 前缀回退到根 assets/，复用同一穿越防护；不影响 dist 的
  // /assets/index-*.js|css（dist 命中时上面的 abs 已直接返回）。
  if (fwd.startsWith('assets/logos/')) {
    const rootAbs = join(ROOT, rel);
    if (rootAbs.startsWith(join(ROOT, 'assets') + sep) && existsSync(rootAbs))
      return rootAbs;
  }
  return abs;
}

function sendFile(req, res, abs) {
  const ext = extname(abs).toLowerCase();
  const headers = {
    'content-type': MIME[ext] || 'application/octet-stream',
    'cache-control': cacheControlFor(abs),
  };
  let stat;
  try {
    stat = statSync(abs);
  } catch {
    // Gone between existsSync() and here (rebuild, deleted asset): a plain
    // success header would make the browser wait for a body that never comes.
    return notFound(res);
  }
  // Weak ETag from size+mtime: lets must-revalidate paths (cesium/, html)
  // answer 304 instead of re-shipping megabytes on every reload.
  const etagBase = `${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}`;
  const etagFor = (variant) => `W/"${etagBase}${variant ? `-${variant}` : ''}"`;
  const compressible = COMPRESSIBLE.has(ext) && stat.size > 1024;
  if (compressible) headers.vary = 'Accept-Encoding';
  headers['last-modified'] = stat.mtime.toUTCString();
  if (req.method === 'HEAD') {
    // P2-10：HEAD 给出可监控的 content-length（identity 口径），不承诺 gzip
    // 编码——压缩后长度未知，空 content-length 会让缓存/监控误判。
    const headEtag = etagFor();
    headers.etag = headEtag;
    if (isEtagHit(req.headers['if-none-match'], headEtag)) {
      res.writeHead(304, {
        etag: headEtag,
        'last-modified': headers['last-modified'],
        'cache-control': headers['cache-control'],
        ...(compressible ? { vary: headers.vary } : {}),
      });
      return res.end();
    }
    headers['content-length'] = stat.size;
    res.writeHead(200, headers);
    return res.end();
  }

  // Prefer a build-time sidecar when the client negotiates it; otherwise keep
  // the original streaming-gzip fallback for trees built without sidecars.
  const negotiated = compressible
    ? pickEncoding(req.headers['accept-encoding'])
    : 'identity';
  let coding = null;
  let filePath = abs;
  let fileStat = stat;
  if (negotiated === 'br') {
    const br = sidecarFor(abs, 'br', stat);
    if (br) ({ path: filePath, stat: fileStat, coding } = br);
  }
  if (!coding && negotiated !== 'identity') {
    const gzipAllowed =
      negotiated === 'gzip' ||
      pickEncoding(req.headers['accept-encoding'], { allowBr: false }) ===
        'gzip';
    if (gzipAllowed) {
      const gz = sidecarFor(abs, 'gzip', stat);
      if (gz) ({ path: filePath, stat: fileStat, coding } = gz);
    }
  }
  const streamGzip =
    !coding &&
    negotiated !== 'identity' &&
    (negotiated === 'gzip' ||
      pickEncoding(req.headers['accept-encoding'], { allowBr: false }) ===
        'gzip');

  const etag = etagFor(coding || null);
  // Streamed gzip bytes depend on the zlib build: omit the validator so no
  // cache or monitor treats it as the deterministic sidecar representation.
  if (!streamGzip) headers.etag = etag;
  if (!streamGzip && isEtagHit(req.headers['if-none-match'], etag)) {
    res.writeHead(304, {
      etag,
      'last-modified': headers['last-modified'],
      'cache-control': headers['cache-control'],
      ...(compressible ? { vary: headers.vary } : {}),
    });
    return res.end();
  }
  if (coding) {
    headers['content-encoding'] = coding;
    headers['content-length'] = fileStat.size;
  } else if (streamGzip) {
    headers['content-encoding'] = 'gzip';
  } else {
    headers['content-length'] = stat.size;
  }

  const stream = createReadStream(filePath);
  // A read error mid-stream (unlinked file, EIO) would otherwise surface as an
  // unhandled 'error' event and take the process down.
  let headersWritten = false;
  const fail = () => {
    if (headersWritten) {
      res.destroy();
      return;
    }
    // The file went away between statSync() and open(). Nothing has been
    // promised yet, so answer a real 500 the client can act on instead of a
    // truncated 200 with a body that never arrives.
    res.writeHead(500, {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end('Internal Server Error');
  };
  stream.once('error', fail);
  // Client navigated away mid-download: stop reading instead of streaming the
  // rest of a file nobody is listening for. P2-10：gzip 流也要随 res 关闭销毁。
  let gz = null;
  res.once('close', () => {
    stream.destroy();
    gz?.destroy();
  });
  // Commit the success header only once the descriptor is open: writeHead
  // after `open` is what makes the 500 above reachable.
  stream.once('open', () => {
    headersWritten = true;
    res.writeHead(200, headers);
    if (streamGzip) {
      gz = createGzip();
      gz.once('error', fail);
      stream.pipe(gz).pipe(res);
    } else {
      stream.pipe(res);
    }
  });
}

/** Return a fresh `<abs>.br` / `<abs>.gz` sidecar, or null when absent/stale. */
function sidecarFor(abs, coding, sourceStat) {
  const suffix = coding === 'br' ? '.br' : '.gz';
  const path = `${abs}${suffix}`;
  let sidecarStat;
  try {
    sidecarStat = statSync(path);
  } catch {
    return null;
  }
  // Allow small clock skew: sidecar written just after source is valid; a
  // sidecar older than its source belongs to a previous build and is ignored.
  if (
    !sidecarStat.isFile() ||
    sidecarStat.size === 0 ||
    sidecarStat.mtimeMs + 1000 < sourceStat.mtimeMs
  ) {
    return null;
  }
  return { path, stat: sidecarStat, coding };
}

const proxies = createMiddlewareStack();
for (const plugin of createApiProxyPlugins({ root: ROOT })) {
  // Vite hands plugins a server object with `middlewares.use`; hand it ours.
  const install = plugin.configurePreviewServer || plugin.configureServer;
  install?.({ middlewares: proxies });
}

if (!existsSync(join(DIST, 'index.html'))) {
  process.stdout.write(
    'dist/index.html is missing — run `npm run build` first.\n',
  );
}

const requestContext = new AsyncLocalStorage();

// P2-7：跨端口前端默认被同源策略挡住（刻意）。部署方确需跨域时以
// CORS_ORIGINS 白名单显式开启；不在白名单的 Origin 一律不加 CORS 头。
const CORS_ORIGINS = new Set(
  String(process.env.CORS_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
);
function applyCors(req, res) {
  const origin = String(req.headers.origin || '');
  if (!origin || !CORS_ORIGINS.has(origin)) return false;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return true;
  }
  return false;
}

// 增强 D 的取证日志文件上限：超过即轮转为 gpu-tier.json.1（只留一代），
// 追加写端点不允许把磁盘写满。
const GPU_TIER_LOG_MAX_BYTES = 128 * 1024;
// 客户端每次自动升/降档才 POST 一次；限流只为挡脚本刷写。
const gpuTierAllow = makeRateLimiter({
  windowMs: 60_000,
  max: 6,
  globalMax: 60,
});
function appendBoundedLine(file, line) {
  try {
    if (statSync(file).size + line.length + 1 > GPU_TIER_LOG_MAX_BYTES) {
      renameSync(file, `${file}.1`);
    }
  } catch {
    /* 文件尚不存在 */
  }
  appendFileSync(file, `${line}\n`);
}

function handleRequest(req, res, url) {
  // R26：所有响应（静态页 / API / 照片 / 错误 / gpu-tier）先统一挂基础安全头。
  applySecurityHeaders(res);
  if (applyCors(req, res)) return;
  // 增强 D：客户端 GPU 自动降档取证（有界写入 _logs/gpu-tier.json）。
  if (url.split('?')[0] === '/api/gpu-tier' && req.method === 'POST') {
    // 只收本页面的同源 POST：跨站页面不得借它刷日志。
    if (admitSameSiteKeyless(req, res)) return;
    if (!gpuTierAllow(clientNetworkKey(req))) {
      req.resume();
      res.writeHead(429, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'retry-after': '10',
      });
      res.end(JSON.stringify({ error: 'Rate limit exceeded' }));
      return;
    }
    let body = '';
    let overflow = false;
    req.on('data', (c) => {
      if (overflow) return;
      body += c;
      if (body.length > 64 * 1024) {
        // A-6：超限不再 req.destroy() 粗暴断连——回 413 JSON 让客户端能
        // 区分"载荷过大"与网络故障；剩余请求体继续排空，保持 keep-alive。
        overflow = true;
        body = '';
        req.resume();
        res.writeHead(413, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        });
        res.end(JSON.stringify({ error: 'payload-too-large' }));
      }
    });
    req.on('end', () => {
      if (overflow) return;
      try {
        const parsed = JSON.parse(body || '{}');
        const line = JSON.stringify({
          tier: String(parsed.tier || '').slice(0, 16),
          reason: String(parsed.reason || '').slice(0, 16),
          fps: Number(parsed.fps) || 0,
          renderer: String(parsed.renderer || '').slice(0, 200),
          at: String(parsed.at || new Date().toISOString()).slice(0, 40),
        });
        mkdirSync(join(ROOT, '_logs'), { recursive: true });
        appendBoundedLine(join(ROOT, '_logs', 'gpu-tier.json'), line);
        res.writeHead(204, { 'cache-control': 'no-store' });
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'bad-json' }));
        return;
      }
      res.end();
    });
    return;
  }
  if (url.startsWith('/api/')) {
    // Check methods before the proxy stack: POST/PUT must never burn upstream
    // provider credits, and HEAD must not trigger a full upstream fetch.
    if (req.method === 'HEAD') {
      // A-7：gpu-tier 只收 POST，GET 答 405——HEAD 同口径，不再 404。
      if (url.split('?')[0] === '/api/gpu-tier') {
        res.writeHead(405, {
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': 'no-store',
          allow: 'POST',
        });
        return res.end();
      }
      return apiHead(url, res);
    }
    if (req.method !== 'GET') return methodNotAllowed(req, res);
    return proxies.handle(req, res);
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return notFound(res);

  // R8：本地照片资产（① 历史照片 ② 离线渲染证件照）与离线渲染工具页静态挂载。
  const mountPath = url.split('?')[0];
  if (
    mountPath.startsWith('/photos/') ||
    mountPath.startsWith('/tools/') ||
    mountPath.startsWith('/cesium/')
  ) {
    let rel;
    try {
      rel = normalize(decodeURIComponent(mountPath))
        .replace(/^([/\\])+/, '')
        .replace(/\\/g, '/');
    } catch {
      return notFound(res);
    }
    const isPhotos = rel.startsWith('photos/');
    const isTools = rel.startsWith('tools/');
    // 生产默认不暴露 tools/：里面是构建脚本、PowerShell/VBS 与说明文档，
    // 绑定 0.0.0.0 时等于把本机工具链公开成静态站点。确有需要时显式设置
    // FLIGHTWEB_EXPOSE_TOOLS=1，或改用独立静态服务器。
    if (isTools && process.env.FLIGHTWEB_EXPOSE_TOOLS !== '1')
      return notFound(res);
    const nodeCesium = join(ROOT, 'node_modules', 'cesium', 'Build', 'Cesium');
    const sub = isPhotos
      ? rel.slice('photos/'.length)
      : isTools
        ? rel.slice('tools/'.length)
        : rel.slice('cesium/'.length);
    if (!isPhotos && !isTools) {
      // Prefer the built copy so precompressed sidecars (`.br`/`.gz`) apply;
      // fall back to node_modules when dist was built without Cesium assets.
      const distBase = join(DIST, 'cesium');
      const distAbs = join(distBase, sub);
      if (
        distAbs.startsWith(distBase + sep) &&
        existsSync(distAbs) &&
        statSync(distAbs).isFile()
      ) {
        return sendFile(req, res, distAbs);
      }
    }
    const base = isPhotos
      ? join(ROOT, 'data', 'photos')
      : isTools
        ? join(ROOT, 'tools')
        : nodeCesium;
    const abs = join(base, sub);
    if (abs.startsWith(base + sep) && existsSync(abs) && statSync(abs).isFile())
      return sendFile(req, res, abs);
    return notFound(res);
  }

  const abs = resolveStatic(url);
  if (!abs) return notFound(res);
  if (existsSync(abs) && statSync(abs).isFile()) return sendFile(req, res, abs);

  // SPA fallback: unknown extension-less paths get the entry point.
  const entry = join(DIST, 'index.html');
  if (!extname(abs) && existsSync(entry)) return sendFile(req, res, entry);
  notFound(res);
}

const server = createServer((req, res) => {
  const context = { method: req.method || 'GET', url: req.url || '/' };
  requestContext.run(context, () => handleRequest(req, res, context.url));
});

// R13：socket.io 加速通道（additive）。从内部 middleware 栈取快照，复用
// provider 缓存，不额外打上游；无订阅者时零定时器。失败静默，不影响轮询。
const realtime = attachRealtime(server, {
  fetcher: internalFlightFetcher(proxies),
});

server.listen(PORT, HOST, () => {
  /* 端口固定后这个文件只用于兼容旧快捷方式和诊断；启动器只认 4325。
     写得失败不影响服务本身。 */
  try {
    mkdirSync(join(ROOT, '_logs'), { recursive: true });
    writeFileSync(join(ROOT, '_logs', 'current-port.txt'), `${PORT}\n`, 'utf8');
  } catch {
    /* ignore */
  }
  process.stdout.write(`flight-web → http://${HOST}:${PORT}\n`);
});

let shuttingDown = false;
function shutdown(signal, context = null) {
  if (shuttingDown) return;
  shuttingDown = true;
  const where = context ? ` (${context.method} ${context.url})` : '';
  process.stdout.write(
    `\n[server] ${signal}${where} received, shutting down\n`,
  );
  const force = setTimeout(() => {
    server.closeAllConnections?.();
    process.exit(1);
  }, 5000);
  force.unref();
  realtime.close();
  server.close(() => {
    clearTimeout(force);
    process.exit(0);
  });
  server.closeIdleConnections?.();
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => shutdown(signal));
}

process.on('unhandledRejection', (reason) => {
  const context = requestContext.getStore() || null;
  const where = context ? ` (${context.method} ${context.url})` : '';
  process.stderr.write(
    `[server] unhandled rejection${where}: ${reason?.stack || reason}\n`,
  );
  // Known boundary errors keep the process alive; anything unknown is treated
  // as unrecoverable and gets the same bounded shutdown as SIGTERM.
  if (isRecoverableRejection(reason)) return;
  shutdown('unhandledRejection', context);
});

process.on('uncaughtException', (error) => {
  const context = requestContext.getStore() || null;
  const where = context ? ` (${context.method} ${context.url})` : '';
  process.stderr.write(
    `[server] uncaught exception${where}: ${error?.stack || error}\n`,
  );
  process.exit(1);
});
