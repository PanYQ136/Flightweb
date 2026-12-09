/**
 * 真机冷启动参照采样（非 headless，走真实 GPU）。
 *
 * 用途：verify-delivery 的冷启动是 headless + swiftshader（CPU 软光栅）数据，
 * 「DCL→billboard 全量挂载」这一项在软光栅下与真机差一个量级，不能拿来当判据。
 * 本脚本用真实窗口 Chrome 采一次同名指标，落 _logs/realgpu.json，
 * 由 verify-delivery 读入并写入 first-screen-mount 的 detail 作真机参照。
 *
 * 用法：node scripts/verify-realgpu.mjs [url]
 * 前置：url 指向已构建的生产服务（dist + server.mjs），脚本自己加 ?demo=1&verify=1。
 *
 * 采两个数：
 *   firstFrameMs —— 页面脚本内起算 → count>0 后的下一个 rAF（口径同 verify-demo）
 *   mountMs      —— DCL → 场景内 billboard 数达到全量机队规模
 */
import { resolveChromeExecutable } from './chrome-exec.mjs';
import { createRequire } from 'node:module';
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';

const projectRoot = new URL('..', import.meta.url);
const require = createRequire(new URL('package.json', projectRoot));
const puppeteer = require('puppeteer-core');

const { executablePath: EXEC } = resolveChromeExecutable();

const argv = process.argv.slice(2);
const BASE = (
  argv.find((a) => /^https?:/.test(a)) || 'http://127.0.0.1:4314/'
).replace(/\/$/, '');
const OUT = new URL('_logs/', projectRoot);
mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PROBE = () => {
  window.__probe = { started: performance.now(), ms: null, billboards: 0 };
  window.__mount = { dcl: null, ms: null, billboards: 0, target: null };
  const countBillboards = () => {
    let n = 0;
    for (const prim of window.__viewer?.scene?.primitives?._primitives ?? []) {
      if (Array.isArray(prim?._primitives)) continue;
      if (typeof prim?.length === 'number' && typeof prim?.get === 'function')
        n += prim.length;
    }
    return n;
  };
  (function tick() {
    const count = window.__flights?.getStats?.()?.count ?? 0;
    const nav = performance.getEntriesByType('navigation')[0];
    if (window.__mount.dcl === null && nav?.domContentLoadedEventEnd)
      window.__mount.dcl = Math.round(nav.domContentLoadedEventEnd);
    const mounted = countBillboards();
    window.__mount.billboards = mounted;
    if (count > 0) window.__mount.target = count;
    if (window.__probe.ms === null && count > 0) {
      window.requestAnimationFrame(() => {
        window.__probe.ms = Math.round(
          performance.now() - window.__probe.started,
        );
      });
    }
    if (window.__mount.ms === null && count > 0 && mounted >= count) {
      window.__mount.ms = Math.round(performance.now() - window.__mount.dcl);
    }
    if (performance.now() - window.__probe.started < 240_000)
      setTimeout(tick, 50);
  })();
};

const browser = await puppeteer.launch({
  executablePath: EXEC,
  headless: false,
  args: [
    '--no-sandbox',
    '--window-size=1600,900',
    /* 窗口被遮挡时 Chrome 会降低甚至停掉合成，数字就不可信了。 */
    '--disable-features=CalculateNativeWinOcclusion',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
  ],
});

const page = await browser.newPage();
await page.setViewport({ width: 1600, height: 900 });
await page.setCacheEnabled(false);
await page.evaluateOnNewDocument(PROBE);

const consoleErrors = [];
page.on('console', (m) => {
  if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 300));
});
page.on('pageerror', (e) => consoleErrors.push('pageerror: ' + String(e)));

const url = `${BASE}/?demo=1&verify=1`;
await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 90_000 });
await page.waitForFunction(() => window.__probe?.ms ?? false, {
  timeout: 180_000,
  polling: 100,
});

/* 挂载完成后给一帧余量再取终值。 */
await sleep(1500);
const probe = await page.evaluate(() => ({
  ...window.__probe,
  mount: window.__mount,
}));
const gpu = await page.evaluate(() => {
  const v = window.__viewer;
  const gl = v?.scene?.context?._gl ?? v?.scene?.context?._originalGL;
  const dbg = gl?.getExtension?.('WEBGL_debug_renderer_info');
  return {
    renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : null,
    vendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : null,
  };
});
const state = await page.evaluate(() => ({
  count: Number(
    document.querySelector('#flight-status [data-field="count"]')
      ?.textContent || 0,
  ),
  chip: document.querySelector('#flight-status [data-field="freshness"]')
    ?.textContent,
}));

await browser.close();

const report = {
  generatedAt: new Date().toISOString(),
  url,
  mode: 'real-gpu / 非 headless 真实窗口 Chrome',
  renderer: gpu.renderer,
  vendor: gpu.vendor,
  firstFrameMs: probe.ms,
  mountMs: probe.mount?.ms ?? null,
  billboards: probe.mount?.billboards ?? null,
  target: probe.mount?.target ?? null,
  count: state.count,
  chip: state.chip,
  consoleErrors: consoleErrors.slice(0, 8),
};
/* P0-3：runs 以 append 维护（带时间戳/批次/renderer），单次覆盖写会丢历史最差值。
   保留最近 12 次；判据侧（verify-delivery）校验数量与新鲜度后取最差值。 */
const prev = (() => {
  try {
    return JSON.parse(readFileSync(new URL('realgpu.json', OUT), 'utf8'));
  } catch {
    return null;
  }
})();
const run = {
  generatedAt: report.generatedAt,
  renderer: gpu.renderer,
  batch: process.env.REALGPU_BATCH || 'adhoc',
  firstFrameMs: report.firstFrameMs,
  mountMs: report.mountMs,
  billboards: report.billboards,
  target: report.target,
};
report.runs = [...(Array.isArray(prev?.runs) ? prev.runs : []), run].slice(-12);
report.runsNote = `append 维护：累计保留 ${report.runs.length} 次（最近 12）；判据取 7 天内可信样本的最差值`;
writeFileSync(
  new URL('realgpu.json', OUT),
  JSON.stringify(report, null, 2),
  'utf8',
);
console.log(JSON.stringify(report, null, 2));
/* P0-2：采样失败（无首帧/有 console error）即 exit 1。 */
process.exitCode =
  typeof report.firstFrameMs === 'number' &&
  report.firstFrameMs > 0 &&
  report.consoleErrors.length === 0
    ? 0
    : 1;
