/**
 * Focused control probe: view button state machine + nearest-aircraft follow
 * + tracked target staying at the canvas center.
 *
 * Run: node scripts/run-ego.mjs scripts/probe-map-follow.mjs http://127.0.0.1:4301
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

const task = await taskSpace('flight-web map follow probe');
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
const view = () =>
  evaluate(
    `(() => document.querySelector('#mc-view')?.dataset.view ?? null)()`,
  );
const tracked = () =>
  evaluate(`(() => {
    const e = window.__viewer?.trackedEntity;
    return e ? { tag: e.gevTrackedId || null, id: e.id || null } : null;
  })()`);
const selected = () =>
  evaluate(`(() => window.__flights?.getTrackedSubject?.()?.id || null)()`);
const camera = () =>
  evaluate(`(() => {
    const c = window.__viewer.camera;
    return {
      pitchDeg: c.pitch * 180 / Math.PI,
      heightM: c.positionCartographic?.height ?? null,
    };
  })()`);
const centerProjection = () =>
  evaluate(`(() => {
    const v = window.__viewer;
    const e = v.trackedEntity;
    if (!e) return { ok: false, reason: 'no tracked entity' };
    const now = v.clock.currentTime;
    const resolve = (value) => {
      if (typeof value === 'function') return value(now);
      return value?.getValue?.(now) ?? value ?? null;
    };
    const pos = resolve(e.position);
    const display = resolve(e.gevDisplayPosition);
    const visual = resolve(e.gevVisualPosition);
    const canvas = v.scene.canvas;
    const project = (p) => {
      if (!p) return null;
      const c = v.scene.cartesianToCanvasCoordinates(p);
      return c ? {
        x: c.x,
        y: c.y,
        dx: c.x - canvas.clientWidth / 2,
        dy: c.y - canvas.clientHeight / 2,
      } : null;
    };
    const p = project(pos);
    return {
      ok: !!p,
      ...(p || {}),
      cx: canvas.clientWidth / 2,
      cy: canvas.clientHeight / 2,
      position: p,
      display: project(display),
      visual: project(visual),
    };
  })()`);
const nearest = () =>
  evaluate(`(() => {
    const v = window.__viewer;
    const c = v.scene.canvas;
    const here = v.camera.pickEllipsoid(
      new Cesium.Cartesian2(c.clientWidth / 2, c.clientHeight / 2),
      Cesium.Ellipsoid.WGS84,
    );
    if (!here) return null;
    const rows = window.__flights?.getNearby?.(here, Infinity, 50) || [];
    const air = rows.find((r) => !Number.isFinite(r.altitudeM) || r.altitudeM > 0) || rows[0] || null;
    return air ? { icao24: air.icao24, distance: air.distance } : null;
  })()`);

const report = { generatedAt: new Date().toISOString(), base: BASE, steps: {} };
const SHOTS = 'D:/System/文档/Doubao/实时航班-视角跟随-20261125';
const fsProbe = await import('node:fs');
fsProbe.mkdirSync(SHOTS, { recursive: true });
report.up = Boolean(
  await waitFor(() => (window.__flights?.getStats?.()?.count ?? 0) > 0),
);
await settle(4);
report.steps.initial = {
  view: await view(),
  tracked: await tracked(),
  selected: await selected(),
};

// 1) initial top-down -> oblique -> no-selection follow must pick nearest.
await evaluate(
  `(() => { document.querySelector('#mc-view').click(); return true; })()`,
);
await settle(4);
report.steps.oblique = {
  view: await view(),
  pitchDeg: (await camera()).pitchDeg,
};
await page.screenshot({ path: `${SHOTS}/01-oblique.png` });
report.steps.nearestBefore = await nearest();
await evaluate(
  `(() => { document.querySelector('#mc-view').click(); return true; })()`,
);
await settle(8);
report.steps.followNearest = {
  view: await view(),
  tracked: await tracked(),
  selected: await selected(),
  nearest: report.steps.nearestBefore,
  center: await centerProjection(),
};
await page.screenshot({ path: `${SHOTS}/02-follow-nearest.png` });

// 2) leaving follow must actually release EntityView and set top-down.
await evaluate(
  `(() => { document.querySelector('#mc-view').click(); return true; })()`,
);
await settle(4);
report.steps.exitFollow = {
  view: await view(),
  tracked: await tracked(),
  pitchDeg: (await camera()).pitchDeg,
};

// 3) returning from top-down -> oblique -> follow must reattach the SAME
// selection, even though another aircraft may now be nearest.
const selectedBeforeReturn = await selected();
await evaluate(
  `(() => { document.querySelector('#mc-view').click(); return true; })()`,
);
await settle(3);
await evaluate(
  `(() => { document.querySelector('#mc-view').click(); return true; })()`,
);
await settle(6);
report.steps.followSelectedReattach = {
  view: await view(),
  selectedBefore: selectedBeforeReturn,
  tracked: await tracked(),
  selected: await selected(),
  center: await centerProjection(),
};

// 4) clear selection, then follow from a clean state must pick nearest again.
await evaluate(
  `(() => { window.__flights?.stopTracking?.({ origin: 'user' }); return true; })()`,
);
await settle(4);
report.steps.afterClear = {
  view: await view(),
  pitchDeg: (await camera()).pitchDeg,
  tracked: await tracked(),
  selected: await selected(),
};
await evaluate(
  `(() => { document.querySelector('#mc-view').click(); return true; })()`,
); // topdown -> oblique
await settle(3);
report.steps.nearestAfterClear = await nearest();
await evaluate(
  `(() => { document.querySelector('#mc-view').click(); return true; })()`,
); // oblique -> follow nearest
await settle(8);
report.steps.followNearestAfterClear = {
  view: await view(),
  tracked: await tracked(),
  selected: await selected(),
  nearest: report.steps.nearestAfterClear,
  center: await centerProjection(),
};

// 5) selected-but-not-nearest: exit follow, re-enter must keep the selected
// aircraft rather than silently switching to the nearest one.
report.steps.selectedFar = await evaluate(`(() => {
  const v = window.__viewer;
  const c = v.scene.canvas;
  const here = v.camera.pickEllipsoid(
    new Cesium.Cartesian2(c.clientWidth / 2, c.clientHeight / 2),
    Cesium.Ellipsoid.WGS84,
  );
  const rows = window.__flights?.getNearby?.(here, Infinity, 50) || [];
  const near = rows.find((r) => !Number.isFinite(r.altitudeM) || r.altitudeM > 0) || rows[0];
  const far = rows.filter((r) => r.icao24 !== near?.icao24).slice(-1)[0];
  if (!far?.icao24) return null;
  const ok = window.__flights.trackById(far.icao24, { origin: 'user' });
  return ok ? { icao24: far.icao24, distance: far.distance, near: near?.icao24 } : null;
})()`);
await settle(6);
const farId = report.steps.selectedFar?.icao24 || null;
report.steps.selectedFarFollow = {
  view: await view(),
  tracked: await tracked(),
  selected: await selected(),
  expected: farId,
};
await evaluate(
  `(() => { document.querySelector('#mc-view').click(); return true; })()`,
); // follow -> topdown
await settle(3);
await evaluate(
  `(() => { document.querySelector('#mc-view').click(); return true; })()`,
); // topdown -> oblique
await settle(3);
await evaluate(
  `(() => { document.querySelector('#mc-view').click(); return true; })()`,
); // oblique -> follow selected
await settle(6);
report.steps.selectedFarReattach = {
  view: await view(),
  tracked: await tracked(),
  selected: await selected(),
  center: await centerProjection(),
};
await page.screenshot({ path: `${SHOTS}/03-follow-selected-far.png` });

// 6) clearing a far selection must also clear the detached entity; follow from
// a clean state must pick the nearest, not resurrect the old far contact.
await evaluate(
  `(() => { window.__flights?.stopTracking?.({ origin: 'user' }); return true; })()`,
);
await settle(4);
report.steps.afterFarClear = {
  view: await view(),
  pitchDeg: (await camera()).pitchDeg,
  tracked: await tracked(),
  selected: await selected(),
  stale: farId,
};
await evaluate(
  `(() => { document.querySelector('#mc-view').click(); return true; })()`,
); // topdown -> oblique
await settle(3);
report.steps.nearestAfterFarClear = await nearest();
await evaluate(
  `(() => { document.querySelector('#mc-view').click(); return true; })()`,
); // oblique -> follow nearest
await settle(8);
report.steps.followNearestAfterFarClear = {
  view: await view(),
  tracked: await tracked(),
  selected: await selected(),
  nearest: report.steps.nearestAfterFarClear,
  stale: farId,
  center: await centerProjection(),
};

// 7) close-up: many wheel notches still keep the followed target dead-center.
await evaluate(`(() => {
  const canvas = window.__viewer?.scene?.canvas;
  if (!canvas) return false;
  for (let i = 0; i < 40; i++) {
    canvas.dispatchEvent(new WheelEvent('wheel', {
      deltaY: -120,
      deltaMode: 0,
      clientX: canvas.clientWidth / 2,
      clientY: canvas.clientHeight / 2,
      bubbles: true,
      cancelable: true,
    }));
  }
  return true;
})()`);
await settle(8);
report.steps.closeCenter = {
  center: await centerProjection(),
  rangeM: await evaluate(
    `(() => {
      const v = window.__viewer;
      if (!v.trackedEntity) return null;
      const p = v.trackedEntity.position?.getValue?.(v.clock.currentTime);
      return p ? Cesium.Cartesian3.distance(v.camera.positionWC, p) : null;
    })()`,
  ),
};
await page.screenshot({ path: `${SHOTS}/04-follow-close.png` });

report.pageErrors = [];
console.log(JSON.stringify(report, null, 2));

const fs = await import('node:fs');
fs.mkdirSync('D:/System/文档/Doubao/实时航班-视角跟随-20261125', {
  recursive: true,
});
fs.writeFileSync(
  'D:/System/文档/Doubao/实时航班-视角跟随-20261125/view-follow-probe.json',
  JSON.stringify(report, null, 2),
);
process.exitCode =
  report.up &&
  report.steps.followNearest.view === 'follow' &&
  report.steps.followNearest.tracked?.tag &&
  report.steps.followNearest.tracked.tag ===
    `flights:${report.steps.followNearest.nearest?.icao24}` &&
  report.steps.followNearest.center.visual &&
  Math.abs(report.steps.followNearest.center.visual.dx) <= 2 &&
  Math.abs(report.steps.followNearest.center.visual.dy) <= 2 &&
  report.steps.exitFollow.view === 'topdown' &&
  report.steps.exitFollow.tracked === null &&
  report.steps.followSelectedReattach.view === 'follow' &&
  report.steps.followSelectedReattach.tracked?.tag &&
  report.steps.followSelectedReattach.selected === selectedBeforeReturn &&
  report.steps.afterClear.view === 'topdown' &&
  Math.abs((report.steps.afterClear.pitchDeg ?? 0) + 90) <= 1 &&
  report.steps.followNearestAfterClear.tracked?.tag ===
    `flights:${report.steps.followNearestAfterClear.nearest?.icao24}` &&
  report.steps.selectedFarFollow.view === 'follow' &&
  report.steps.selectedFarFollow.tracked?.tag ===
    `flights:${report.steps.selectedFar?.icao24}` &&
  report.steps.selectedFarReattach.tracked?.tag ===
    `flights:${report.steps.selectedFar?.icao24}` &&
  report.steps.selectedFarReattach.selected ===
    report.steps.selectedFar?.icao24 &&
  report.steps.selectedFarReattach.center.visual &&
  Math.abs(report.steps.selectedFarReattach.center.visual.dx) <= 2 &&
  Math.abs(report.steps.selectedFarReattach.center.visual.dy) <= 2 &&
  report.steps.afterFarClear.view === 'topdown' &&
  Math.abs((report.steps.afterFarClear.pitchDeg ?? 0) + 90) <= 1 &&
  report.steps.afterFarClear.tracked === null &&
  report.steps.afterFarClear.selected === null &&
  report.steps.followNearestAfterFarClear.tracked?.tag ===
    `flights:${report.steps.followNearestAfterFarClear.nearest?.icao24}` &&
  report.steps.followNearestAfterFarClear.selected ===
    report.steps.followNearestAfterFarClear.nearest?.icao24 &&
  report.steps.followNearestAfterFarClear.center.visual &&
  Math.abs(report.steps.followNearestAfterFarClear.center.visual.dx) <= 2 &&
  Math.abs(report.steps.followNearestAfterFarClear.center.visual.dy) <= 2 &&
  report.steps.closeCenter.center.visual &&
  Math.abs(report.steps.closeCenter.center.visual.dx) <= 2 &&
  Math.abs(report.steps.closeCenter.center.visual.dy) <= 2
    ? 0
    : 1;
