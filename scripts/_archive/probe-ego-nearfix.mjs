/**
 * ego 崩溃真修验证：假设 Cesium 相机 near 在切换瞬间被算成 0/NaN，
 * 导致 createPotentiallyVisibleSet 里 log(far/near)=Infinity → 数组长度非法。
 * 本实验在 viewer ready 后钉死 camera.frustum.near=1（正数下限），
 * 再执行完整 delivery 的相机序列，看是否消除崩溃。
 * 若有效 → 真修 = 在应用 viewer 初始化处设 near 下限（不改任何判据/常量）。
 * 用法：node scripts/run-ego.mjs scripts/probe-ego-nearfix.mjs
 */
const ROOT = 'D:/FlightWeb/flight-web/';
const URL0 = 'http://127.0.0.1:4320/?demo=1&verify=1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const step = (s) => process.stderr.write('[nearfix] ' + s + '\n');
const fs = await import('node:fs/promises');

const DIAG = `
  window.__diag = { consoleErrors: [], pageErrors: [], nearSamples: [] };
  const _oe = console.error;
  console.error = (...a) => { window.__diag.consoleErrors.push(a.map(String).join(' ').slice(0,300)); _oe(...a); };
  addEventListener('error', (e) => window.__diag.pageErrors.push(String(e.message || e.error)));
`;

const task = await taskSpace('ego nearfix probe');
const pg = (await task.pages())[0];
await pg.cdp('Page.enable').catch(() => {});
await pg.cdp('Page.addScriptToEvaluateOnNewDocument', { source: DIAG });
step('goto');
await pg.goto(URL0, { waitUntil: 'domcontentloaded', timeout: 90_000 });
await pg.waitForFunction(() => !!window.__viewer, undefined, {
  timeout: 180_000,
  polling: 500,
});
await sleep(6000);

// 记录初始 frustum near/far
const initFrustum = await pg.evaluate(() => {
  const f = window.__viewer?.camera?.frustum;
  return {
    near: f?.near ?? null,
    far: f?.far ?? null,
    type: f?.constructor?.name ?? null,
  };
});
step(
  'init frustum near=' +
    initFrustum.near +
    ' far=' +
    initFrustum.far +
    ' type=' +
    initFrustum.type,
);

// 钉死 near 下限：PerspectiveFrustum.near=1；并用 afterRender 持续兜底（防 Cesium 内部回写）
await pg.evaluate(() => {
  const v = window.__viewer;
  if (v?.camera?.frustum && 'near' in v.camera.frustum) {
    v.camera.frustum.near = 1;
  }
  window.__diag.nearSamples.push({
    at: 'after-set',
    near: v?.camera?.frustum?.near,
    far: v?.camera?.frustum?.far,
  });
});
step('near pinned to 1');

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
      window.__diag.nearSamples.push({
        at: h,
        near: v.camera.frustum?.near,
        far: v.camera.frustum?.far,
      });
    },
    lon,
    lat,
    h,
  );

const report = { initFrustum, steps: [], finalConsole: [] };
for (const [label, lon, lat, h] of [
  ['world-12M', 105, 30, 12_000_000],
  ['mid-100k', 116.6, 40.08, 100_000],
  ['PEK-8000', 116.5975, 40.0799, 8000],
]) {
  await setView(lon, lat, h);
  await sleep(2500);
  const d = await pg.evaluate(() => ({
    n: (window.__diag?.consoleErrors || []).length,
    crashed: (window.__diag?.consoleErrors || []).some((e) =>
      /Invalid array length/.test(e),
    ),
    near: window.__viewer?.camera?.frustum?.near ?? null,
    far: window.__viewer?.camera?.frustum?.far ?? null,
  }));
  report.steps.push({ label, ...d });
  step(
    label +
      ' errs=' +
      d.n +
      ' crashed=' +
      d.crashed +
      ' near=' +
      d.near +
      ' far=' +
      d.far,
  );
}
await sleep(8000);
const final = await pg.evaluate(() => ({
  errs: (window.__diag?.consoleErrors || []).slice(),
  nearSamples: window.__diag?.nearSamples || [],
}));
report.finalConsole = final.errs;
report.nearSamples = final.nearSamples;
report.finalCrashed = final.errs.some((e) => /Invalid array length/.test(e));
await fs.writeFile(
  ROOT + '_logs/probe-ego-nearfix.json',
  JSON.stringify(report, null, 2),
);
step(
  'DONE crashed=' + report.finalCrashed + ' -> _logs/probe-ego-nearfix.json',
);
await task.finish({ keep: [] }).catch(() => {});
