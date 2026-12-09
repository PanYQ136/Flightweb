/**
 * Wheel-zoom consistency probe.
 *
 * Measures the tracked camera offset after trusted CDP wheel events at:
 * - one notch
 * - 10 notches slow (80 ms apart)
 * - 10 notches fast (no delay)
 * - 40 notches fast / 40 notches spaced
 * - the 1 m stop and one notch back out
 *
 * Run: node scripts/run-ego.mjs scripts/probe-wheel-consistency.mjs http://127.0.0.1:4301
 */
const BASE = (
  globalThis.__EGO_PARAMS?.[0] ||
  process.argv?.[2] ||
  process.env.EGO_VERIFY_BASE ||
  'http://127.0.0.1:4301'
).replace(/\/$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const RENDER = (n) =>
  `(() => { const v = window.__viewer; for (let i = 0; i < ${n}; i++) { try { v.render(); } catch (e) {} } return v.scene.frameState?.frameNumber ?? null; })()`;

const task = await taskSpace('flight-web wheel consistency');
const page = (await task.pages())[0];
await page.cdp('Emulation.setDeviceMetricsOverride', {
  width: 1440,
  height: 900,
  deviceScaleFactor: 1,
  mobile: false,
});
await page.goto(`${BASE}/?verify=1&probe=${Date.now()}`, {
  waitUntil: 'domcontentloaded',
});
const evaluate = (fn) => page.evaluate(fn);
const settle = async (rounds = 6) => {
  for (let i = 0; i < rounds; i++) {
    await evaluate(RENDER(8)).catch(() => null);
    await sleep(250);
  }
};
const waitFor = async (fn, timeout = 90_000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    await evaluate(RENDER(4)).catch(() => null);
    const v = await evaluate(fn).catch(() => null);
    if (v) return v;
    await sleep(300);
  }
  return null;
};

await waitFor(
  `(() => !!window.__viewer && !!window.__flights && !!document.querySelector('#mc-view'))()`,
);
await waitFor(() => (window.__flights?.getStats?.()?.count ?? 0) > 0);
await evaluate(
  `(() => { document.querySelector('#mc-view').click(); return true; })()`,
);
await settle(2);
await evaluate(
  `(() => { document.querySelector('#mc-view').click(); return true; })()`,
);
await settle(5);
await waitFor(`(() => !!window.__viewer?.trackedEntity)()`);

const snapshot = () =>
  evaluate(`(() => {
    const v = window.__viewer;
    const c = v.camera;
    const e = v.trackedEntity;
    const now = v.clock.currentTime;
    const p = e?.position?.getValue?.(now);
    return {
      tracked: e?.gevTrackedId ?? null,
      localRangeM: Cesium.Cartesian3.magnitude(c.position),
      targetDistanceWC: p ? Cesium.Cartesian3.distance(c.positionWC, p) : null,
      transformIdentity: Cesium.Matrix4.equals(c.transform, Cesium.Matrix4.IDENTITY),
      view: document.querySelector('#mc-view')?.dataset.view ?? null,
    };
  })()`);

const reset = () =>
  evaluate(`(() => {
    const c = window.__viewer.camera;
    c.lookAtTransform(c.transform, new Cesium.Cartesian3(0, -224, 168));
    window.__viewer.scene.requestRender();
    return Cesium.Cartesian3.magnitude(c.position);
  })()`);
const center = () =>
  evaluate(`(() => {
    const v = window.__viewer;
    const e = v.trackedEntity;
    const now = v.clock.currentTime;
    const visual = e?.gevVisualPosition?.();
    const display = e?.gevDisplayPosition?.();
    const canvas = v.scene.canvas;
    const xy = visual ? v.scene.cartesianToCanvasCoordinates(visual) : null;
    return {
      ...(xy ? {
        cx: canvas.clientWidth / 2,
        cy: canvas.clientHeight / 2,
        x: xy.x,
        y: xy.y,
        dx: xy.x - canvas.clientWidth / 2,
        dy: xy.y - canvas.clientHeight / 2,
      } : { ok: false }),
      visualDistanceWC: visual
        ? Cesium.Cartesian3.distance(v.camera.positionWC, visual)
        : null,
      displayDistanceWC: display
        ? Cesium.Cartesian3.distance(v.camera.positionWC, display)
        : null,
    };
  })()`);

const wheel = async (count, gapMs = 0) => {
  for (let i = 0; i < count; i++) {
    await page.cdp('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: 712,
      y: 450,
      deltaX: 0,
      deltaY: -120,
      button: 'none',
      buttons: 0,
      clickCount: 0,
    });
    if (gapMs > 0) await sleep(gapMs);
  }
};

const report = { steps: {}, up: false, pageErrors: [] };
report.steps.initial = await snapshot();
await wheel(1);
await sleep(300);
report.steps.oneNotch = await snapshot();

await reset();
await sleep(200);
report.steps.beforeSlow10 = await snapshot();
await wheel(10, 80);
await sleep(500);
report.steps.slow10 = await snapshot();

await reset();
await sleep(200);
report.steps.beforeFast10 = await snapshot();
await wheel(10, 0);
await sleep(500);
report.steps.fast10 = await snapshot();

await reset();
await sleep(200);
report.steps.beforeFast40 = await snapshot();
await wheel(40, 0);
await sleep(500);
report.steps.fast40 = await snapshot();
report.steps.centerAtStop = await center();

await reset();
await sleep(200);
report.steps.beforeSpaced40 = await snapshot();
for (let i = 0; i < 40; i++) {
  await wheel(1, 0);
  await sleep(16);
}
await sleep(500);
report.steps.spaced40 = await snapshot();

// At the 1 m stop, one notch inward is a no-op; one notch out must move by 1.18.
await wheel(1, 0);
await sleep(300);
report.steps.stopIn = await snapshot();
await wheel(1, 0);
await wheel(0, 0);
await page.cdp('Input.dispatchMouseEvent', {
  type: 'mouseWheel',
  x: 712,
  y: 450,
  deltaX: 0,
  deltaY: 120,
  button: 'none',
  buttons: 0,
  clickCount: 0,
});
await sleep(300);
report.steps.stopOut = await snapshot();
report.steps.centerAfterOut = await center();

report.up = !!report.steps.initial.tracked;
report.pageErrors = [];
console.log(JSON.stringify(report, null, 2));
const fs = await import('node:fs');
fs.mkdirSync('D:/System/文档/Doubao/实时航班-滚轮缩放-20261125', {
  recursive: true,
});
fs.writeFileSync(
  'D:/System/文档/Doubao/实时航班-滚轮缩放-20261125/wheel-consistency.json',
  JSON.stringify(report, null, 2),
);
process.exitCode = report.up ? 0 : 1;
