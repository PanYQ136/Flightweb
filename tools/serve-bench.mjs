/**
 * FSLTL 验证台静态服务。
 *
 * 为什么需要单独一个服务：`__demo_fsltl.html` 里写死 `/flight-web/...` 与
 * `/out/fsltl-baked/...`，两段都必须以 `D:\FlightWeb` 为网站根才解析得到
 * （`D:\FlightWeb\flight-web` 是指向 `01-运行核心\flight-web` 的 Junction）。
 * 生产入口 `server.mjs` 只服务 `dist/`，Vite 只服务仓库目录，都覆盖不到
 * `/out/`，所以验证台一直靠临时起的静态服务，机器重启后就“打不开”。
 *
 * 零依赖，避免临时 `npx serve` 拉包。
 *
 *   node tools/serve-bench.mjs                       # 127.0.0.1:4326
 *   BENCH_PORT=4327 node tools/serve-bench.mjs
 *   BENCH_ROOT=D:\FlightWeb BENCH_HOST=0.0.0.0 node tools/serve-bench.mjs
 */
import { createServer } from 'node:http';
import { createReadStream, statSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';

const ROOT = resolve(process.env.BENCH_ROOT || 'D:\\FlightWeb');
const PORT = Number(process.env.BENCH_PORT || 4326);
const HOST = process.env.BENCH_HOST || '127.0.0.1';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.bin': 'application/octet-stream',
  '.ktx2': 'image/ktx2',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

/** 把 URL 路径解析成 ROOT 内的绝对路径；越界返回 null。 */
function toFile(pathname) {
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (rel.includes('\0')) return null;
  const abs = resolve(join(ROOT, rel));
  const rootPrefix = ROOT.endsWith(sep) ? ROOT : ROOT + sep;
  if (abs !== ROOT && !abs.toLowerCase().startsWith(rootPrefix.toLowerCase())) return null;
  return abs;
}

function send(res, status, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
}

const server = createServer((req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    send(res, 405, 'method not allowed');
    return;
  }

  const pathname = new URL(req.url || '/', 'http://localhost').pathname;
  let file = toFile(pathname);
  if (!file) {
    send(res, 403, 'forbidden');
    return;
  }

  try {
    if (statSync(file).isDirectory()) file = join(file, 'index.html');
  } catch {
    send(res, 404, `not found: ${pathname}`);
    return;
  }

  let st;
  try {
    st = statSync(file);
    if (!st.isFile()) throw new Error('not a file');
  } catch {
    send(res, 404, `not found: ${pathname}`);
    return;
  }

  const type = MIME[extname(file).toLowerCase()] || 'application/octet-stream';
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': st.size,
    // 验证台要的是“刚烘焙出来的那一版”，任何缓存都可能骗过日视复核。
    'Cache-Control': 'no-store, must-revalidate',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  createReadStream(file).pipe(res);
});

server.listen(PORT, HOST, () => {
  process.stdout.write(`bench root ${ROOT}\n`);
  process.stdout.write(`bench → http://${HOST}:${PORT}/flight-web/__demo_fsltl.html\n`);
});
