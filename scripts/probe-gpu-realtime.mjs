/**
 * 只读探针：真窗口 + 真 GPU 参数下验证 socket 实时刷新的实际节奏。
 * 不修改运行时代码、不改判据、不 mock 上游、不碰既有门禁。
 *
 * 用法：node scripts/probe-gpu-realtime.mjs [观察秒数=50]
 *  需先启动服务（npm run start，固定 127.0.0.1:4325）。
 *
 * 同时打开两个 live 页面：
 *   A 页 /            → socket 开
 *   B 页 /?realtime=0 → socket 关（仅 30 s 轮询）
 * 注入 hook 只记录 WebSocket 帧与 /api/flights 请求时间戳，不干预行为。
 * 证据落 _logs/gpu-realtime-probe.json 与 _logs/gpu-realtime-on.png。
 */
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolveChromeExecutable } from './chrome-exec.mjs';

const require = createRequire(import.meta.url);
const puppeteer = require('puppeteer-core');
const { executablePath: EXEC, source: exeSource } = resolveChromeExecutable();
const BASE = 'http://127.0.0.1:4325';
const OBSERVE_MS = Math.max(10_000, Number(process.argv[2]) * 1000 || 50_000);
const OUT = new URL('../_logs/', import.meta.url);
mkdirSync(OUT, { recursive: true });

const installHooks = () => {
  window.__probe = { ws: [], pull: [], errors: [] };
  window.addEventListener('error', (e) =>
    window.__probe.errors.push(String(e.message || e)),
  );

  // Proxy 而非替换类：socket.io-client 的 instanceof 检查仍然成立。
  const NativeWS = window.WebSocket;
  window.WebSocket = new Proxy(NativeWS, {
    construct(Target, args) {
      const ws = new Target(...args);
      const rec = (type, data) =>
        window.__probe.ws.push({
          t: Date.now(),
          type,
          url: String(args[0] || ''),
          data: String(data ?? '').slice(0, 300),
        });
      rec('construct', '');
      ws.addEventListener('open', () => rec('open', ''));
      ws.addEventListener('message', (e) => rec('message', e.data));
      ws.addEventListener('close', () => rec('close', ''));
      return ws;
    },
  });

  const recordPull = (url) => {
    if (String(url).includes('/api/flights'))
      window.__probe.pull.push({ t: Date.now(), url: String(url) });
  };
  const nativeFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    const url =
      typeof input === 'string' ? input : input?.url || String(input || '');
    recordPull(url);
    return nativeFetch(input, init);
  };
  const origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    recordPull(url);
    return origOpen.call(this, method, url, ...rest);
  };
};

const browser = await puppeteer.launch({
  executablePath: EXEC,
  headless: false,
  args: [
    '--no-sandbox',
    '--window-size=1600,900',
    '--ignore-gpu-blocklist',
    '--enable-gpu-rasterization',
    // 与 open-gpu.mjs 同源：本机只有 ANGLE Vulkan 能选到 RTX 3060。
    '--use-angle=vulkan',
    '--enable-features=Vulkan',
    '--disable-features=CalculateNativeWinOcclusion',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
  ],
});

const pages = {};
try {
  for (const [name, suffix] of [
    ['realtime-on', ''],
    ['realtime-off', '?realtime=0'],
  ]) {
    const page = await browser.newPage();
    await page.setViewport({ width: 1600, height: 900 });
    await page.evaluateOnNewDocument(installHooks);
    const t0 = Date.now();
    await page.goto(`${BASE}/${suffix}`, {
      waitUntil: 'domcontentloaded',
      timeout: 90_000,
    });
    await page.waitForFunction(() => window.__renderGpuLabel !== undefined, {
      timeout: 120_000,
      polling: 500,
    });
    pages[name] = { page, loadedAt: t0 };
  }

  // 一个浏览器会话同时观察两组页面，省去重复加载大体积资源。
  await new Promise((r) => setTimeout(r, OBSERVE_MS));

  const result = {
    generatedAt: new Date().toISOString(),
    browser: { executable: EXEC, source: exeSource, headless: false },
    observeMs: OBSERVE_MS,
    pages: {},
  };
  for (const [name, { page, loadedAt }] of Object.entries(pages)) {
    const raw = await page.evaluate(() => {
      const canvas = window.__viewer?.scene?.canvas;
      const gl =
        window.__viewer?.scene?.context?._gl ||
        window.__viewer?.scene?.context?._originalGL ||
        canvas?.getContext?.('webgl2') ||
        canvas?.getContext?.('webgl');
      const dbg = gl?.getExtension?.('WEBGL_debug_renderer_info');
      return {
        probe: window.__probe,
        gpu: {
          label: window.__renderGpuLabel ?? null,
          badge:
            document.querySelector('#gpu-label')?.textContent?.trim() ?? null,
          renderer: dbg
            ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)
            : (gl?.getParameter?.(gl.RENDERER) ?? null),
          powerPreference: gl?.getContextAttributes?.().powerPreference ?? null,
        },
        search: location.search,
      };
    });
    const snaps = raw.probe.ws.filter(
      (m) => m.type === 'message' && m.data.includes('flights:snapshot'),
    );
    const pulls = raw.probe.pull.sort((a, b) => a.t - b.t);
    const gaps = pulls.slice(1).map((p, i) => p.t - pulls[i].t);
    // socket 帧到达后 1 s 内出现 /api/flights 拉取 → 视为该帧触发即时刷新。
    const paired = snaps.filter((s) =>
      pulls.some((p) => p.t >= s.t - 50 && p.t <= s.t + 1000),
    );
    result.pages[name] = {
      loadedAt: new Date(loadedAt).toISOString(),
      search: raw.search,
      gpu: raw.gpu,
      wsFrames: raw.probe.ws.length,
      wsSnapshotCount: snaps.length,
      snapshotObservedAtMs: snaps.map((s) => {
        try {
          return JSON.parse(s.data.slice(s.data.indexOf(',') + 1, -1))
            .observedAtMs;
        } catch {
          return null;
        }
      }),
      apiPullCount: pulls.length,
      apiPullGapsMs: gaps,
      snapshotTriggeredPulls: paired.length,
      pullTimes: pulls.map((p) => new Date(p.t).toISOString()),
      pageErrors: raw.probe.errors.slice(0, 5),
    };
    if (name === 'realtime-on') {
      await page.screenshot({
        path: fileURLToPath(new URL('gpu-realtime-on.png', OUT)),
      });
    }
  }
  writeFileSync(
    new URL('gpu-realtime-probe.json', OUT),
    JSON.stringify(result, null, 2),
  );
  console.log(JSON.stringify(result, null, 2));
} finally {
  await browser.close();
}
