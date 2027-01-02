import { defineConfig } from 'vite';
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { copyFile, cp, rm, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import cesium from 'vite-plugin-cesium';
import { createApiProxyPlugins } from './server/providers/index.js';
import { loadLocalEnv } from './server/providers/common/local-env.js';
import { isPathInside, resolveFsltlBakedRoot } from './server/fsltl-baked.mjs';
import { resolveFlightWebPort } from './server/port.mjs';
import { attachRealtime, internalFlightFetcher } from './server/realtime.js';

// Server-only keys in `.env.local` must reach the Vite middleware process too;
// VITE_* alone is not enough for the QWeather/Seniverse providers.
loadLocalEnv();

// 固定端口：dev、preview 与 server.mjs 共用 4325。测试需要换端口时只设
// FLIGHTWEB_TEST_PORT，且用 scripts/with-test-server.mjs 保证退出即清理。
const FLIGHTWEB_PORT = resolveFlightWebPort();

/**
 * 把实际监听端口公告到 _logs/current-port.txt，供桌面快捷方式和诊断读取。
 *
 * 端口已固定为 FLIGHTWEB_PORT 且 strictPort 打开，正常不会再顺延；这里仍然
 * 读 httpServer.address()，是为了测试端口（FLIGHTWEB_TEST_PORT）时记录的
 * 也是真实值。
 */
function portAdvertiser() {
  const advertise = (server) => {
    const http = server?.httpServer;
    if (!http) return; // middleware 模式没有自己的 http server
    const write = () => {
      try {
        const addr = http.address();
        if (!addr || typeof addr.port !== 'number') return;
        mkdirSync(join(_configRoot, '_logs'), { recursive: true });
        writeFileSync(
          join(_configRoot, '_logs', 'current-port.txt'),
          `${addr.port}\n`,
          'utf8',
        );
      } catch {
        /* 公告失败不影响服务本身 */
      }
    };
    if (http.listening) write();
    else http.once('listening', write);
  };
  return {
    name: 'flight-port-advertiser',
    configureServer: advertise,
    configurePreviewServer: advertise,
  };
}

/**
 * Copy only the small public assets into dist.
 *
 * `public/models` is 4.1 GB and server.mjs already falls back to
 * `ROOT/public/models` for `/models/**` in production, so copying it into
 * dist doubles disk use without serving a single byte from that copy. Vite's
 * `build.copyPublicDir` is disabled below; this hook copies everything else
 * (logos, terrain tiles, etc.) and deliberately skips `models/`.
 *
 * `SKIP_PUBLIC=1` keeps the old "code-only rebuild" escape hatch: no public
 * assets are copied at all.
 */
function copySmallPublicAssets() {
  // Node 22.23.2 on this Windows host still crashes (0xC0000409) inside the
  // synchronous fs.cpSync path. The official async fs.promises.cp() uses the
  // libuv thread pool and is verified stable here, so use it instead of a
  // hand-written recursive copy. No project-local copy algorithm remains.
  return {
    name: 'flight-copy-small-public-assets',
    apply: 'build',
    async writeBundle(options) {
      if (process.env.SKIP_PUBLIC === '1') return;
      const publicDir = join(_configRoot, 'public');
      if (!existsSync(publicDir)) return;
      const outDir = resolve(options.dir || join(_configRoot, 'dist'));
      mkdirSync(outDir, { recursive: true });
      for (const entry of readdirSync(publicDir, { withFileTypes: true })) {
        if (entry.name === 'models') continue;
        await cp(join(publicDir, entry.name), join(outDir, entry.name), {
          recursive: true,
          force: true,
        });
      }
    },
  };
}

/**
 * Serve `data/photos/**` under `/photos/**` in dev and preview, matching
 * server.mjs. Without this, a photo URL that works in the production host
 * 404s under `vite` and `vite preview`, which hid photo-card regressions.
 */
function photoAssets() {
  const root = join(_configRoot, 'data', 'photos');
  const mime = {
    '.avif': 'image/avif',
    '.gif': 'image/gif',
    '.jpeg': 'image/jpeg',
    '.jpg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
  };
  const serve = (req, res, next) => {
    const pathname = String(req.url || '').split('?')[0];
    if (!pathname.startsWith('/photos/')) return next();
    let rel;
    try {
      rel = decodeURIComponent(pathname.slice('/photos/'.length));
    } catch {
      return next();
    }
    const abs = resolve(root, rel);
    if (!abs.startsWith(root + sep) || !existsSync(abs)) {
      return next();
    }
    let stat;
    try {
      stat = statSync(abs);
    } catch {
      return next();
    }
    if (!stat.isFile()) return next();
    res.setHeader(
      'Content-Type',
      mime[extname(abs).toLowerCase()] || 'application/octet-stream',
    );
    res.setHeader('Cache-Control', 'public, max-age=3600');
    if (req.method === 'HEAD') return res.end();
    const stream = createReadStream(abs);
    // stat 与 open 之间文件可能被删/换名；别让 stream error 变成未捕获异常。
    stream.on('error', () => {
      if (!res.headersSent) res.statusCode = 404;
      res.end();
    });
    stream.pipe(res);
  };
  return {
    name: 'flight-photo-assets',
    configureServer(server) {
      server.middlewares.use(serve);
    },
    configurePreviewServer(server) {
      server.middlewares.use(serve);
    },
  };
}

/**
 * Serve generated FSLTL whole-aircraft assets in dev/preview exactly like
 * server.mjs: baked liveries and official bases live in
 * `02-成品资产/out/fsltl-baked`, not in `public/`.
 *
 * Without this middleware Vite's SPA fallback answers a missing
 * `/models/fsltl/baked/*.glb` with `index.html` and HTTP 200, so the glTF
 * loader receives HTML instead of a binary and the tracked model silently
 * fails. Answer unknown names with a real 404 so the renderer can demote
 * immediately instead of parsing HTML.
 */
function bakedModelAssets() {
  const root = resolveFsltlBakedRoot(_configRoot);
  const serve = (req, res, next) => {
    const pathname = String(req.url || '').split('?')[0];
    let name = null;
    try {
      if (pathname.startsWith('/models/fsltl/baked/')) {
        name = decodeURIComponent(
          pathname.slice('/models/fsltl/baked/'.length),
        );
      } else if (pathname.startsWith('/models/fsltl/official/')) {
        name =
          'FSLTL_' +
          decodeURIComponent(pathname.slice('/models/fsltl/official/'.length));
      }
    } catch {
      return next();
    }
    if (name == null) return next();
    if (!/^[A-Za-z0-9_]+\.glb$/.test(name)) {
      res.statusCode = 404;
      return res.end();
    }
    const abs = join(root, name);
    if (!isPathInside(root, abs) || !existsSync(abs)) {
      // Explicit 404: never let Vite's SPA fallback turn a missing asset into
      // a 200 text/html response that the glTF loader cannot parse.
      res.statusCode = 404;
      return res.end();
    }
    let stat;
    try {
      stat = statSync(abs);
    } catch {
      res.statusCode = 404;
      return res.end();
    }
    if (!stat.isFile()) {
      res.statusCode = 404;
      return res.end();
    }
    res.setHeader('Content-Type', 'model/gltf-binary');
    res.setHeader('Content-Length', stat.size);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    if (req.method === 'HEAD') return res.end();
    const stream = createReadStream(abs);
    stream.on('error', () => {
      if (!res.headersSent) res.statusCode = 404;
      res.end();
    });
    stream.pipe(res);
  };
  return {
    name: 'flight-baked-model-assets',
    configureServer(server) {
      server.middlewares.use(serve);
    },
    configurePreviewServer(server) {
      server.middlewares.use(serve);
    },
  };
}

/**
 * A-9：dev/preview 也挂载 socket.io 实时加速通道——与 server.mjs 复用同一
 * attachRealtime/internalFlightFetcher 实现（此前只有 prod 的 server.mjs
 * 挂载，dev 下 realtime 静默失效）。fetcher 走 Vite 自己的 connect 中间件栈
 * （其 .handle 与 server.mjs 的迷你 Connect 同形），复用已安装 provider 的
 * 缓存，不额外打上游。middleware 模式（httpServer 为 null）跳过。
 */
function realtimeChannel() {
  const attach = (server) => {
    if (!server.httpServer) return;
    const realtime = attachRealtime(server.httpServer, {
      fetcher: internalFlightFetcher(server.middlewares),
    });
    server.httpServer.once('close', () => realtime.close());
  };
  return {
    name: 'flight-realtime-channel',
    configureServer: attach,
    configurePreviewServer: attach,
  };
}

/** Tiny module shim that exposes Cesium's official ESM build as the same global. */
const CESIUM_ESM_BOOT_SOURCE = `(async () => {
  try {
    const Cesium = await import('./index.js');
    globalThis.Cesium = Cesium;
    if (globalThis.CESIUM_VERSION === undefined) {
      globalThis.CESIUM_VERSION = Cesium.VERSION;
    }
    globalThis.dispatchEvent(new Event('cesium-runtime-ready'));
  } catch (error) {
    globalThis.__cesiumRuntimeError = 1;
    globalThis.dispatchEvent(new Event('cesium-runtime-error'));
    console.error('[Cesium] runtime failed to load', error);
  }
})();
`;

/**
 * Production Cesium runtime.
 *
 * vite-plugin-cesium's default classic Cesium.js is 5.7 MB and evaluates ~240ms
 * slower on the main thread than the official 4.48 MB ESM build (index.js) in
 * cold-start A/B measurements. We keep the plugin for dev/assets/widgets.css,
 * but in production serve its ESM build through a tiny boot module that
 * publishes the same `globalThis.Cesium` global consumed by the app chunks.
 * The modulepreload starts the fetch during HTML parse; runtime.js still gates
 * the first Viewer creation. GEV_NO_PRELOAD=1 keeps the A/B switch.
 */
function deferCesiumRuntime() {
  return {
    name: 'defer-cesium-runtime',
    enforce: 'post',
    transformIndexHtml: {
      order: 'post',
      handler(html) {
        const match = html.match(
          /<script\s+src="([^"]*\/Cesium\.js)"\s*><\/script>/i,
        );
        if (!match) return html;
        const bootSrc = match[1].replace(/Cesium\.js$/i, 'boot.js');
        const esmHref = match[1].replace(/Cesium\.js$/i, 'index.js');
        const tag = `<script type="module" async data-cesium-runtime src="${bootSrc}" onerror="window.__cesiumRuntimeError=1"></script>`;
        const replacement = process.env.GEV_NO_PRELOAD
          ? tag
          : `<link rel="modulepreload" href="${esmHref}" fetchpriority="high" />\n    ${tag}`;
        return html.replace(match[0], replacement);
      },
    },
  };
}

/**
 * Copy Cesium's official ESM bundle plus the boot shim into dist/cesium, and
 * drop the unused classic Cesium.js (plus stale sidecars) so precompress and
 * disk do not carry a dead 5.7 MB artifact.
 */
function cesiumEsmRuntime() {
  let builtOutDir = null;
  return {
    name: 'cesium-esm-runtime',
    apply: 'build',
    async writeBundle(options) {
      builtOutDir = resolve(options.dir || join(_configRoot, 'dist'));
      const targetDir = join(builtOutDir, 'cesium');
      mkdirSync(targetDir, { recursive: true });
      await copyFile(
        join(_configRoot, 'node_modules/cesium/Build/Cesium/index.js'),
        join(targetDir, 'index.js'),
      );
      await writeFile(
        join(targetDir, 'boot.js'),
        CESIUM_ESM_BOOT_SOURCE,
        'utf8',
      );
    },
    closeBundle: {
      order: 'post',
      sequential: true,
      async handler() {
        if (!builtOutDir) return;
        const cesiumDir = join(builtOutDir, 'cesium');
        for (const name of ['Cesium.js', 'Cesium.js.br', 'Cesium.js.gz']) {
          await rm(join(cesiumDir, name), { force: true });
        }
      },
    },
  };
}

/**
 * 五个航班链路上游代理，全部沿用 GEV 工程实现：
 *   /api/flights、/api/flights/track、/api/military、
 *   /api/adsbdb/*、/api/terrain/heights
 */
// OpenSky OAuth（R16，2026-11-21）：env 未显式给出时，回退工程内本地凭证文件
// data/opensky-credentials.json（与 server.mjs 同一约定；.gitignore 已排除）。
// 显式 env 永远优先，删掉该文件即回到匿名模式，provider 逻辑零改动。
const _configRoot = dirname(fileURLToPath(import.meta.url));
if (
  !process.env.OPENSKY_CLIENT_ID &&
  !process.env.OPENSKY_CREDENTIALS_FILE &&
  existsSync(join(_configRoot, 'data', 'opensky-credentials.json'))
) {
  process.env.OPENSKY_CREDENTIALS_FILE = join(
    _configRoot,
    'data',
    'opensky-credentials.json',
  );
}

export default defineConfig({
  base: process.env.BASE_URL || '/',
  // 涂装资产 4 GB，不再复制进 dist；`copySmallPublicAssets()` 只复制
  // public 下除 models/ 以外的小资产。只改 JS 时用 SKIP_PUBLIC=1 连这些小
  // 资产也跳过，避免无谓写盘。
  publicDir: process.env.SKIP_PUBLIC === '1' ? false : 'public',
  plugins: [
    copySmallPublicAssets(),
    cesium(),
    deferCesiumRuntime(),
    cesiumEsmRuntime(),
    photoAssets(),
    bakedModelAssets(),
    ...createApiProxyPlugins({ root: _configRoot }),
    // A-9：实时通道最后挂载，确保 provider 路由已装好（取数复用其缓存）。
    realtimeChannel(),
    // 2A：公告实际端口，供桌面快捷方式识别 dev/preview。
    portAdvertiser(),
  ],
  server: { host: '127.0.0.1', port: FLIGHTWEB_PORT, strictPort: true },
  // dev / preview / server.mjs 共用一个固定端口，不再各自占号。端口被占用时
  // 直接报错而不是顺延，避免“换了个端口还能跑”的假成功。测试端口走
  // FLIGHTWEB_TEST_PORT，并由 scripts/with-test-server.mjs 负责回收。
  preview: {
    host: '127.0.0.1',
    port: FLIGHTWEB_PORT,
    strictPort: true,
  },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 1000,
    // public/models is served from ROOT/public at runtime; do not duplicate
    // 4.1 GB into dist. copySmallPublicAssets() copies the rest.
    copyPublicDir: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          // 详情卡 3D 机模：three 只被 viewer 的懒加载块引用，合并时单 chunk
          // 607 kB 逼近 600 KiB 预算；把 three 的 core 拆成独立共享 chunk，
          // addons + viewer 留在原动态块，两块都远离上限。
          if (
            /[\\/]node_modules[\\/]three[\\/]build[\\/]three\.core\.js$/.test(id)
          ) {
            return 'three-core';
          }
          return undefined;
        },
      },
    },
  },
});
