/**
 * Diagnostic probe for tracked-camera wheel zoom consistency.
 *
 * Run: node scripts/run-ego.mjs scripts/probe-wheel-diagnostics.mjs http://127.0.0.1:4301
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

const task = await taskSpace('flight-web wheel diagnostics');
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
const settle = async (rounds = 10) => {
  for (let i = 0; i < rounds; i++) {
    await evaluate(RENDER(12)).catch(() => null);
    await sleep(250);
  }
};
const waitFor = async (fn, timeout = 90_000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    await evaluate(RENDER(6)).catch(() => null);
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
// topdown -> oblique -> follow-nearest
await evaluate(
  `(() => { document.querySelector('#mc-view').click(); return true; })()`,
);
await settle(3);
await evaluate(
  `(() => { document.querySelector('#mc-view').click(); return true; })()`,
);
await settle(8);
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
      cameraPosition: { x: c.position.x, y: c.position.y, z: c.position.z },
      cameraPositionMag: Cesium.Cartesian3.magnitude(c.position),
      cameraPositionWCMag: Cesium.Cartesian3.magnitude(c.positionWC),
      targetDistanceWC: p ? Cesium.Cartesian3.distance(c.positionWC, p) : null,
      transformIdentity: Cesium.Matrix4.equals(c.transform, Cesium.Matrix4.IDENTITY),
      direction: { x: c.direction.x, y: c.direction.y, z: c.direction.z },
    };
  })()`);

const wheel = (deltaY = -120) =>
  evaluate(`(() => {
    const canvas = window.__viewer.scene.canvas;
    const ev = new WheelEvent('wheel', {
      deltaY: ${deltaY},
      deltaMode: 0,
      clientX: canvas.clientWidth / 2,
      clientY: canvas.clientHeight / 2,
      bubbles: true,
      cancelable: true,
    });
    const dispatched = canvas.dispatchEvent(ev);
    return { dispatched, defaultPrevented: ev.defaultPrevented };
  })()`);

const report = { steps: {}, up: false, pageErrors: [] };
report.steps.initial = await snapshot();
report.steps.oneEventBefore = await snapshot();
report.steps.oneEventDispatch = await wheel();
report.steps.oneEventAfter = await snapshot();
await settle(2);
report.steps.oneEventSettled = await snapshot();

// Five sequential events, one per render/settle, to measure per-event ratio.
const seq = [];
for (let i = 0; i < 5; i++) {
  seq.push({ before: await snapshot(), dispatch: await wheel() });
  seq.push({ after: await snapshot() });
  await settle(1);
}
report.steps.sequential = seq;

// 40 synchronous events in one evaluate, with per-event range sampling.
report.steps.sync40 = await evaluate(`(() => {
  const v = window.__viewer;
  const canvas = v.scene.canvas;
  const rows = [];
  for (let i = 0; i < 40; i++) {
    const c = v.camera;
    const before = Cesium.Cartesian3.magnitude(c.position);
    const ev = new WheelEvent('wheel', {
      deltaY: -120, deltaMode: 0,
      clientX: canvas.clientWidth / 2, clientY: canvas.clientHeight / 2,
      bubbles: true, cancelable: true,
    });
    canvas.dispatchEvent(ev);
    const after = Cesium.Cartesian3.magnitude(v.camera.position);
    rows.push({ i, before, after, prevented: ev.defaultPrevented });
  }
  return rows;
})()`);
await settle(3);
report.steps.sync40Settled = await snapshot();

// 40 events spaced by 16 ms (~one frame), also sampled.
report.steps.spaced40 = [];
for (let i = 0; i < 40; i++) {
  report.steps.spaced40.push({
    before: await snapshot(),
    dispatch: await wheel(),
    after: await snapshot(),
  });
  await sleep(16);
}
await settle(3);
report.steps.spaced40Settled = await snapshot();

report.up = !!report.steps.initial.tracked;
report.pageErrors = [];
console.log(JSON.stringify(report, null, 2));
process.exitCode = report.up ? 0 : 1;
