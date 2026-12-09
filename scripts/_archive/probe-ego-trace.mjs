/**
 * ego 崩溃根因深挖：hook Math.log / Array.length 赋值，捕获 createPotentiallyVisibleSet
 * 里 u=Math.ceil(Math.log(i/n)/Math.log(a)) 的真实参数，看哪个变成非法值。
 * 只读观测，不改 Cesium。
 * 用法：node scripts/run-ego.mjs scripts/probe-ego-trace.mjs
 */
const ROOT = 'D:/FlightWeb/flight-web/';
const URL0 = 'http://127.0.0.1:4320/?demo=1&verify=1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const step = (s) => process.stderr.write('[trace] ' + s + '\n');
const fs = await import('node:fs/promises');

const DIAG = `
  window.__diag = { consoleErrors: [], logCalls: [], hLengthBad: [] };
  const _oe = console.error;
  console.error = (...a) => { window.__diag.consoleErrors.push(a.map(String).join(' ').slice(0,300)); _oe(...a); };
  addEventListener('error', (e) => window.__diag.pageErrors?.push(String(e.message||e.error)));
  // hook Math.log：只在崩溃窗口记录最后 N 次调用
  const _log = Math.log;
  Math.log = function(x){
    const r = _log.apply(this, arguments);
    if (!Number.isFinite(r) || !Number.isFinite(x)) {
      if (window.__diag.logCalls.length < 40)
        window.__diag.logCalls.push({ x: String(x), r: String(r), stack: (new Error()).stack?.split('\\n').slice(1,3).join('|') });
    }
    return r;
  };
  // hook Array length setter 非法值：通过 Proxy 不可行，改为捕获 RangeError 时的 near/far
  window.__traceFrustum = () => {
    const f = window.__viewer?.camera?.frustum;
    return { near: f?.near, far: f?.far, h: window.__viewer?.camera?.positionCartographic?.height };
  };
`;

const task = await taskSpace('ego crash trace');
const pg = (await task.pages())[0];
await pg.cdp('Page.enable').catch(() => {});
await pg.cdp('Page.addScriptToEvaluateOnNewDocument', { source: DIAG });
step('goto');
await pg.goto(URL0, { waitUntil: 'domcontentloaded', timeout: 90_000 });
await pg.waitForFunction(() => !!window.__viewer, undefined, {
  timeout: 180_000,
  polling: 500,
});
await sleep(7000);
step(
  'boot ok frustum=' +
    JSON.stringify(await pg.evaluate(() => window.__traceFrustum())),
);

// 触发崩溃：完全照 delivery 的 world-12M setView
await pg.evaluate(() => {
  const v = window.__viewer;
  const C3 = v.camera.position.constructor;
  const Carto = v.camera.positionCartographic.constructor;
  const rad = Math.PI / 180;
  const carto = new Carto(105 * rad, 30 * rad, 12_000_000);
  const dest = v.scene.globe.ellipsoid.cartographicToCartesian(carto, new C3());
  v.camera.setView({ destination: dest });
  v.scene.requestRender?.();
});
await sleep(6000);

const d = await pg.evaluate(() => ({
  diag: window.__diag,
  frustum: window.__traceFrustum(),
}));
const report = {
  frustumAfterCrash: d.frustum,
  consoleErrors: d.diag.consoleErrors,
  badLogCalls: d.diag.logCalls,
};
step(
  'badLogCalls=' +
    d.diag.logCalls.length +
    ' errs=' +
    d.diag.consoleErrors.length,
);
await fs.writeFile(
  ROOT + '_logs/probe-ego-trace.json',
  JSON.stringify(report, null, 2),
);
step('DONE -> _logs/probe-ego-trace.json');
await task.finish({ keep: [] }).catch(() => {});
