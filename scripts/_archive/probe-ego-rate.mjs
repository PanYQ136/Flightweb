/**
 * ego 崩溃复现率统计：同一 setView 操作重复 N 轮（每轮新 task 隔离），
 * A 组不钉 near，B 组钉 near=1。比较两组崩溃率，判定 near 钉死是否有效真修。
 * 用法：node scripts/run-ego.mjs scripts/probe-ego-rate.mjs
 */
const ROOT = 'D:/FlightWeb/flight-web/';
const URL0 = 'http://127.0.0.1:4320/?demo=1&verify=1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const step = (s) => process.stderr.write('[rate] ' + s + '\n');
const fs = await import('node:fs/promises');

const DIAG = `
  window.__diag = { consoleErrors: [] };
  const _oe = console.error;
  console.error = (...a) => { window.__diag.consoleErrors.push(a.map(String).join(' ').slice(0,300)); _oe(...a); };
`;
const ROUNDS = 4;
const results = [];

for (const pin of [false, true]) {
  for (let i = 0; i < ROUNDS; i++) {
    const task = await taskSpace('rate pin=' + pin + ' r=' + i);
    const pg = (await task.pages())[0];
    await pg.cdp('Page.enable').catch(() => {});
    await pg.cdp('Page.addScriptToEvaluateOnNewDocument', { source: DIAG });
    await pg.goto(URL0, { waitUntil: 'domcontentloaded', timeout: 90_000 });
    await pg.waitForFunction(() => !!window.__viewer, undefined, {
      timeout: 180_000,
      polling: 500,
    });
    await sleep(5500);
    if (pin) {
      await pg.evaluate(() => {
        if (window.__viewer?.camera?.frustum)
          window.__viewer.camera.frustum.near = 1;
      });
    }
    // 连续快速 setView，制造并发时序（delivery 的真实模式）
    await pg.evaluate(() => {
      const v = window.__viewer;
      const C3 = v.camera.position.constructor;
      const Carto = v.camera.positionCartographic.constructor;
      const rad = Math.PI / 180;
      for (const [lon, lat, h] of [
        [105, 30, 12e6],
        [116.6, 40.08, 1e5],
        [116.5975, 40.0799, 8000],
      ]) {
        const c = new Carto(lon * rad, lat * rad, h);
        const d = v.scene.globe.ellipsoid.cartographicToCartesian(c, new C3());
        v.camera.setView({ destination: d });
        v.scene.requestRender?.();
      }
    });
    await sleep(5000);
    const r = await pg.evaluate(() => ({
      errs: (window.__diag?.consoleErrors || []).length,
      crashed: (window.__diag?.consoleErrors || []).some((e) =>
        /Invalid array length/.test(e),
      ),
      near: window.__viewer?.camera?.frustum?.near ?? null,
    }));
    results.push({ pin, round: i, ...r });
    step(
      'pin=' +
        pin +
        ' r=' +
        i +
        ' crashed=' +
        r.crashed +
        ' errs=' +
        r.errs +
        ' near=' +
        r.near,
    );
    await task.finish({ keep: [] }).catch(() => {});
  }
}
const summary = {
  noPin: {
    crashed: results.filter((r) => !r.pin && r.crashed).length,
    total: ROUNDS,
  },
  pinNear1: {
    crashed: results.filter((r) => r.pin && r.crashed).length,
    total: ROUNDS,
  },
  results,
};
await fs.writeFile(
  ROOT + '_logs/probe-ego-rate.json',
  JSON.stringify(summary, null, 2),
);
step(
  'DONE noPin=' +
    summary.noPin.crashed +
    '/' +
    ROUNDS +
    ' pinNear1=' +
    summary.pinNear1.crashed +
    '/' +
    ROUNDS,
);
