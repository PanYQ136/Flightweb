/**
 * ego 崩溃最小定位探针：在 ego harness 里逐步执行相机 setView，
 * 每一步读取 window.__diag.consoleErrors，定位 createPotentiallyVisibleSet
 * RangeError 到底由哪个相机动作/高度触发。不改任何工程代码或判据。
 * 用法：node scripts/run-ego.mjs scripts/probe-ego-crash.mjs
 */
const ROOT = 'D:/FlightWeb/flight-web/';
const URL0 = 'http://127.0.0.1:4320/?demo=1&verify=1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const step = (s) => process.stderr.write('[probe-crash] ' + s + '\n');
const fs = await import('node:fs/promises');

const DIAG = `
  window.__diag = { consoleErrors: [], pageErrors: [] };
  const _oe = console.error;
  console.error = (...a) => { window.__diag.consoleErrors.push(a.map(String).join(' ').slice(0,300)); _oe(...a); };
  addEventListener('error', (e) => window.__diag.pageErrors.push(String(e.message || e.error)));
`;

const task = await taskSpace('ego crash probe');
const pg = (await task.pages())[0];
await pg.cdp('Page.enable').catch(() => {});
await pg.cdp('Page.addScriptToEvaluateOnNewDocument', { source: DIAG });

step('goto ' + URL0);
await pg.goto(URL0, { waitUntil: 'domcontentloaded', timeout: 90_000 });
await pg.waitForFunction(() => !!window.__viewer, undefined, {
  timeout: 180_000,
  polling: 500,
});
step('viewer ready');
await sleep(8000);

const report = { steps: [], finalConsole: [], finalPage: [] };
const snap = async (label) => {
  const d = await pg.evaluate(() => ({
    errs: (window.__diag?.consoleErrors || []).slice(),
    page: (window.__diag?.pageErrors || []).slice(),
    h: window.__viewer?.camera?.positionCartographic?.height ?? null,
  }));
  const crashed = d.errs.some((e) => /Invalid array length/.test(e));
  report.steps.push({
    label,
    count: d.errs.length,
    crashed,
    h: d.h,
    errs: d.errs.slice(-2),
  });
  step(
    label +
      ' errs=' +
      d.errs.length +
      ' crashed=' +
      crashed +
      ' h=' +
      Math.round(d.h || 0),
  );
  return crashed;
};

await snap('after-boot');

const setView = (lon, lat, h) =>
  pg.evaluate(
    (lon, lat, h) => {
      const v = window.__viewer;
      const C3 = v.camera.position.constructor;
      const Carto = v.camera.positionCartographic.constructor;
      const rad = Math.PI / 180;
      const carto = new Carto(lon * rad, lat * rad, h);
      const dest = v.scene.globe.ellipsoid.cartographicToCartesian(
        carto,
        new C3(),
      );
      v.camera.setView({ destination: dest });
      v.scene.requestRender?.();
    },
    lon,
    lat,
    h,
  );

// 分步：先中高度，再 PEK 8000m —— 复现 delivery 的相机序列
for (const [label, lon, lat, h] of [
  ['world-12M', 105, 30, 12_000_000],
  ['mid-100k', 116.6, 40.08, 100_000],
  ['PEK-8000', 116.5975, 40.0799, 8000],
]) {
  await setView(lon, lat, h);
  await sleep(2500);
  if (await snap(label)) break;
}
await sleep(8000);
await snap('after-wait');

const d = await pg.evaluate(
  () => window.__diag || { consoleErrors: [], pageErrors: [] },
);
report.finalConsole = d.consoleErrors;
report.finalPage = d.pageErrors;
await fs.writeFile(
  ROOT + '_logs/probe-ego-crash.json',
  JSON.stringify(report, null, 2),
);
step('DONE -> _logs/probe-ego-crash.json');
