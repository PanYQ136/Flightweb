/**
 * R10 步骤1（先诊断、不改代码）：图3 同等俯视缩放下记录六字段。
 * 走 `node scripts/run-ego.mjs scripts/view3d-diagnose-ego.mjs [url]`。
 * 产物：_logs/view3d-diagnose.json（view3dActive/gpuTier/cameraHeight/
 * modelCount/inViewFlights/liveryRequests，多档高度×俯视 pitch −90°）。
 */
const ROOT = 'D:/FlightWeb/flight-web/';
const BASE = (
  process.argv?.[2] ||
  process.env.EGO_VERIFY_BASE ||
  'http://127.0.0.1:4320/'
).replace(/\/$/, '');
const task = await taskSpace('flight-web view3d diagnose');
const page = (await task.pages())[0];
await page.cdp('Emulation.setDeviceMetricsOverride', {
  width: 1280,
  height: 800,
  deviceScaleFactor: 1,
  mobile: false,
});
await page.goto(`${BASE}/?verify=1&gpu=high`, {
  waitUntil: 'domcontentloaded',
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// ego 窗口被遮挡时页面 rAF/定时器冻结：验收驱动层同步泵帧（不改应用代码）。
const RENDER = (n) =>
  `(() => { const v = window.__viewer; for (let i = 0; i < ${n}; i++) { try { v.render(); } catch (e) {} } return v.scene.frameState?.frameNumber ?? null; })()`;
const settle = async (rounds = 8) => {
  for (let i = 0; i < rounds; i++) {
    await page.evaluate(RENDER(15)).catch(() => null);
    await sleep(450);
  }
};
const waitFor = async (fn, timeout = 120000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const v = await page.evaluate(fn).catch(() => null);
    if (v) return v;
    await sleep(400);
  }
  return null;
};
await waitFor(() => {
  const s = window.__flights?.getStats?.();
  return s?.mode === 'live' && (s?.count ?? 0) > 0;
});
await page.evaluate(
  `(() => { window.__flightsDebug?.switchTo?.('demo'); return true; })()`,
);
const demoUp = await waitFor(
  `(() => { const s = window.__flights?.getStats?.(); return s?.mode === 'demo' && (s?.count ?? 0) > 0; })()`,
);
const rows = [];
for (const h of [400000, 300000, 200000, 100000, 50000, 20000, 9144, 8000]) {
  await page.evaluate(`(() => {
    const v = window.__viewer;
    const Carto = Object.getPrototypeOf(v.camera.positionCartographic).constructor;
    // 图3 同等俯视：中心钉在演示航路密集区（10°E,50°N），否则视锥内无目标。
    v.camera.setView({
      destination: v.scene.globe.ellipsoid.cartographicToCartesian(new Carto(10 * Math.PI / 180, 50 * Math.PI / 180, ${h})),
      orientation: { heading: 0, pitch: -Math.PI / 2, roll: 0 },
    });
    return true;
  })()`);
  await settle(8);
  const row = await page.evaluate(`(() => {
    const v = window.__viewer;
    const st = window.__flights?.getView3dState?.() || {};
    const cull = v.camera.frustum.computeCullingVolume(v.camera.positionWC, v.camera.directionWC, v.camera.upWC);
    const Intersect = { OUTSIDE: -1, INTERSECTING: 0, INSIDE: 1 };
    let inView = 0;
    const cols = (v.scene.primitives._primitives || []).filter(
      (p) => typeof p?.length === 'number' && typeof p?.get === 'function',
    );
    const Sphere = window.Cesium?.BoundingSphere;
    for (const col of cols)
      for (let i = 0; i < col.length; i++) {
        const b = col.get(i);
        if (!b || !b.id || b.show === false) continue;
        const vis = Sphere
          ? cull.computeVisibility(new Sphere(b.position, 100))
          : Intersect.INSIDE;
        if (vis !== Intersect.OUTSIDE) inView++;
      }
    const liveryRequests = performance.getEntriesByType('resource').filter(r => /\\/models\\/liveries\\//.test(r.name)).length;
    return {
      view3dActive: st.active === true,
      gpuTier: globalThis.__GEV_GPU_TIER || null,
      cameraHeight: v.camera.positionCartographic.height,
      modelCount: st.modelCount ?? 0,
      inViewFlights: inView,
      liveryRequests,
    };
  })()`);
  rows.push({ requestedHeightM: h, pitchDeg: -90, ...row });
}
const fs = await import('node:fs');
fs.mkdirSync(ROOT + '_logs', { recursive: true });
const out = { generatedAt: new Date().toISOString(), base: BASE, demoUp, rows };
fs.writeFileSync(
  ROOT + '_logs/view3d-diagnose.json',
  JSON.stringify(out, null, 2),
);
console.log(JSON.stringify(out, null, 2));
