import { defineConfig } from 'vite';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { cp } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import cesium from 'vite-plugin-cesium';
import { openSkyProxy } from './server/providers/aircraft/opensky.js';
import { adsbLolProxy } from './server/providers/aircraft/adsb-lol.js';
import { adsbFiProxy } from './server/providers/aircraft/adsbfi.js';
import { adsbdbProxy } from './server/providers/aircraft/enrichment.js';
import { trackBackfillProxies } from './server/providers/aircraft/tracks.js';
import { openSkyHistoryProxies } from './server/providers/aircraft/flightHistory.js';
import { sourceHealthProxy } from './server/providers/common/source-health.js';
import { terrainHeightsProxy } from './server/providers/terrain.js';
import {
  photoProxy,
  photoMetaProxy,
} from './server/providers/aircraft/photo.js';
import { trackHistoryProxy } from './server/providers/aircraft/history.js';
import { metarProxy } from './server/providers/weather/metar.js';
import { tafProxy } from './server/providers/weather/taf.js';
import { openMeteoProxy } from './server/providers/weather/openMeteo.js';
import { currentWeatherProxy } from './server/providers/weather/currentWeather.js';
import { loadLocalEnv } from './server/providers/common/local-env.js';
import { resolveFlightWebPort } from './server/port.mjs';
import { gibsImageryProxy } from './server/providers/imagery/gibs.js';
import { tiandituImageryProxy } from './server/providers/imagery/tianditu.js';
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

/**
 * vite-plugin-cesium injects its runtime as a classic script in production.
 * Cesium is a 5.7 MB global that every scene module depends on, but it must
 * not hold DOMContentLoaded hostage: load it asynchronously and let
 * src/adapter/cesium/runtime.js gate the first Viewer creation. A preload is
 * still emitted so the download starts during HTML parse, not after it.
 * GEV_NO_PRELOAD=1 keeps the A/B switch for load-order evidence.
 */
function deferCesiumRuntime() {
  return {
    name: 'defer-cesium-runtime',
    enforce: 'post',
    transformIndexHtml: {
      order: 'post',
      handler(html) {
        const asyncHtml = html.replace(
          /<script\s+src="([^"]*\/Cesium\.js)"\s*><\/script>/i,
          '<script async src="$1" onerror="window.__cesiumRuntimeError=1"></script>',
        );
        if (process.env.GEV_NO_PRELOAD) return asyncHtml;
        return asyncHtml.replace(
          /<script async src="([^"]*\/Cesium\.js)"[^>]*><\/script>/i,
          '<link rel="preload" as="script" href="$1" fetchpriority="high" />\n    <script async src="$1" onerror="window.__cesiumRuntimeError=1"></script>',
        );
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
    openSkyProxy(),
    adsbLolProxy(),
    adsbFiProxy(),
    adsbdbProxy(),
    // 本地历史库先于在线回填注册（Connect 前缀匹配：/track/local 不能被 /track 抢走）
    trackHistoryProxy(),
    trackBackfillProxies(),
    openSkyHistoryProxies(),
    sourceHealthProxy(),
    terrainHeightsProxy(),
    photoProxy(),
    // 详情卡照片元数据（只转发 JSON，不落地）；须排在 /api/photo 之后无歧义：
    // Connect 前缀匹配只认 '/api/photo' 与其子路径，不会吞掉 /api/photo-meta。
    photoMetaProxy(),
    metarProxy(),
    tafProxy(),
    openMeteoProxy(),
    currentWeatherProxy(),
    gibsImageryProxy(),
    tiandituImageryProxy(),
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
  },
});
