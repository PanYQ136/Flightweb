/**
 * ego 崩溃规避实验：测试不同相机操作方式，找出不触发 Cesium
 * createPotentiallyVisibleSet RangeError 的写法。每次用新 task/page 隔离。
 * 用法：node scripts/run-ego.mjs scripts/probe-ego-avoid.mjs
 */
const ROOT = 'D:/FlightWeb/flight-web/';
const URL0 = 'http://127.0.0.1:4320/?demo=1&verify=1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const step = (s) => process.stderr.write('[probe-avoid] ' + s + '\n');
const fs = await import('node:fs/promises');

const DIAG = `
  window.__diag = { consoleErrors: [], pageErrors: [] };
  const _oe = console.error;
  console.error = (...a) => { window.__diag.consoleErrors.push(a.map(String).join(' ').slice(0,300)); _oe(...a); };
  addEventListener('error', (e) => window.__diag.pageErrors.push(String(e.message || e.error)));
`;

// 四种候选：setView+requestRender(现状) / setView only / flyTo with duration / setView then wait longer before render
const MODES = ['setview-render', 'setview-only', 'flyto-02', 'setview-nolook'];
const results = [];

for (const mode of MODES) {
  const task = await taskSpace('ego avoid ' + mode);
  const pg = (await task.pages())[0];
  await pg.cdp('Page.enable').catch(() => {});
  await pg.cdp('Page.addScriptToEvaluateOnNewDocument', { source: DIAG });
  step('MODE ' + mode + ': goto');
  await pg.goto(URL0, { waitUntil: 'domcontentloaded', timeout: 90_000 });
  await pg.waitForFunction(() => !!window.__viewer, undefined, {
    timeout: 180_000,
    polling: 500,
  });
  await sleep(6000);
  const before = await pg.evaluate(
    () => (window.__diag?.consoleErrors || []).length,
  );

  await pg.evaluate((mode) => {
    const v = window.__viewer;
    const C3 = v.camera.position.constructor;
    const Carto = v.camera.positionCartographic.constructor;
    const rad = Math.PI / 180;
    const carto = new Carto(105 * rad, 30 * rad, 12_000_000);
    const dest = v.scene.globe.ellipsoid.cartographicToCartesian(
      carto,
      new C3(),
    );
    if (mode === 'flyto-02') {
      v.camera.flyTo({ destination: dest, duration: 0.2 });
    } else {
      v.camera.setView({ destination: dest });
      if (mode === 'setview-render') v.scene.requestRender?.();
    }
  }, mode);
  await sleep(5000);
  const after = await pg.evaluate(() => ({
    count: (window.__diag?.consoleErrors || []).length,
    crashed: (window.__diag?.consoleErrors || []).some((e) =>
      /Invalid array length/.test(e),
    ),
    h: window.__viewer?.camera?.positionCartographic?.height ?? null,
    err: (window.__diag?.consoleErrors || []).slice(-1)[0] || '',
  }));
  results.push({ mode, before, ...after });
  step(
    mode +
      ' before=' +
      before +
      ' after=' +
      after.count +
      ' crashed=' +
      after.crashed +
      ' h=' +
      Math.round(after.h || 0),
  );
  await task.finish({ keep: [] }).catch(() => {});
}

await fs.writeFile(
  ROOT + '_logs/probe-ego-avoid.json',
  JSON.stringify(results, null, 2),
);
step('DONE -> _logs/probe-ego-avoid.json');
