/**
 * ego(lite) 真机 GPU 冷启动参照采样（对照样本，非权威判据输入）。
 *
 * ego 本身是可见窗口 Chromium（navigator.webdriver=false、真机 GPU），
 * 口径与原 verify-realgpu.mjs 的「非 headless 真实窗口 Chrome」一致甚至更纯。
 * 但为避免动摇 verdict 判据的数字来源，本脚本写 _logs/realgpu-ego.json，
 * 不覆盖权威 _logs/realgpu.json —— delivery 判据继续读后者。
 *
 * 采两个数（口径与原版逐字一致）：
 *   firstFrameMs —— 页面脚本内起算 → count>0 后的下一个 rAF（口径同 verify-demo）
 *   mountMs      —— DCL → 场景内 billboard 数达到全量机队规模
 * 走 `node scripts/run-ego.mjs scripts/verify-realgpu-ego.mjs`。
 */
const ROOT =
  (globalThis.__EGO_PROJECT_ROOT || process.cwd()).replaceAll('\\', '/') + '/';
const URL0 = (
  (typeof process !== 'undefined' && process.argv?.[2]) ||
  process.env.EGO_VERIFY_BASE ||
  'http://127.0.0.1:4320/'
).replace(/\/$/, '');

const PROBE = `(() => {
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
})();`;

const task = await taskSpace('flight-web realgpu reference');
const page = (await task.pages())[0];
await page.cdp('Emulation.setDeviceMetricsOverride', {
  width: 1600,
  height: 900,
  deviceScaleFactor: 1,
  mobile: false,
  screenWidth: 1600,
  screenHeight: 900,
});
await page.cdp('Network.enable').catch(() => {});
await page
  .cdp('Network.setCacheDisabled', { cacheDisabled: true })
  .catch(() => {});
await page.cdp('Page.enable').catch(() => {});
await page.cdp('Page.addScriptToEvaluateOnNewDocument', { source: PROBE });

const url = `${URL0}/?demo=1&verify=1`;
await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 90_000 });
await page.waitForFunction(() => window.__probe?.ms ?? false, undefined, {
  timeout: 180_000,
  polling: 100,
});

const restMs = 1500;
await page.waitForTimeout(restMs);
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
  webdriver: navigator.webdriver ?? null,
}));
await task.finish({ keep: [] }).catch(() => {});

const report = {
  generatedAt: new Date().toISOString(),
  url,
  mode: 'ego(lite) visible window / real GPU',
  renderer: gpu.renderer,
  vendor: gpu.vendor,
  webdriver: state.webdriver,
  firstFrameMs: probe.ms,
  dclMs: probe.mount?.dcl ?? null,
  mountMs: probe.mount?.ms ?? null,
  billboards: probe.mount?.billboards ?? null,
  target: probe.mount?.target ?? null,
  count: state.count,
  chip: state.chip,
  note: '对照样本；判据仍以 _logs/realgpu.json（verify:realgpu:chrome）为准，本文件不参与 cold-start 判定。',
};
try {
  const fs = await import('node:fs/promises');
  await fs.mkdir(ROOT + '_logs', { recursive: true });
  await fs.writeFile(
    ROOT + '_logs/realgpu-ego.json',
    JSON.stringify(report, null, 2),
    'utf8',
  );
} catch (e) {
  console.log('WARN log write: ' + String(e?.message));
}
console.log(JSON.stringify(report, null, 2));
/* P0-2：对照采样失败也 exit 1（不参与 cold-start 判定，但门禁出口一致）。 */
process.exitCode =
  typeof report.firstFrameMs === 'number' && report.firstFrameMs > 0 ? 0 : 1;
