/**
 * 实机模型机头/机尾方向验收：ATT8 航向 90°（向东）、平飞爬升。
 * 相机放在正南 320 m、朝北看，屏幕右侧=东；机头应朝右。再放正北朝南，机头应朝左。
 * 用 preRender 覆盖跟踪相机，确保截图视角固定。
 * 走 `node scripts/run-ego.mjs scripts/verify-nose-tail-ego.mjs`。
 */
const OUT =
  (globalThis.__FLIGHTWEB_PATHS?.artifact || 'D:/System/文档/Doubao') +
  '/实时航班-机头机尾-20261130/';
const BASE = 'http://127.0.0.1:4320/';
const fs = await import('node:fs');
fs.mkdirSync(OUT + 'screenshots', { recursive: true });

const task = await taskSpace('flight-web nose tail verify');
const page = (await task.pages())[0];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await page.cdp('Emulation.setDeviceMetricsOverride', {
  width: 1280,
  height: 800,
  deviceScaleFactor: 1,
  mobile: false,
});
await page.goto(`${BASE}?verify=1&demo=1000`, {
  waitUntil: 'domcontentloaded',
  timeout: 60_000,
});
await page.waitForFunction(
  () =>
    Number(
      document.querySelector('#flight-status [data-field="count"]')
        ?.textContent || 0,
    ) > 0,
  undefined,
  { timeout: 120_000, polling: 1000 },
);
await sleep(8000);

const target = await page.evaluate(() => {
  const all = window.__flights?.getAnalystRecords?.(2000) || [];
  const p = all.find((row) => row.callsign === 'ATT8');
  return p
    ? {
        icao24: p.icao24,
        callsign: p.callsign,
        lat: p.lat,
        lon: p.lon,
        altitudeM: p.altitudeM,
        heading: p.heading,
        speedMps: p.speedMps,
        verticalRateMps: p.verticalRateMps,
      }
    : null;
});
await page.evaluate(
  (id) => window.__flights.trackById(id, { origin: 'verify' }),
  target.icao24,
);
await sleep(9000);

const setup = await page.evaluate((t) => {
  const v = window.__viewer;
  const C3 = v.camera.positionWC.constructor;
  const ellipsoid = v.scene.globe.ellipsoid;
  const found = [];
  const walk = (collection, depth = 0) => {
    if (!collection || depth > 6) return;
    const arr =
      collection._primitives || (Array.isArray(collection) ? collection : null);
    if (!arr) return;
    for (const p of arr) {
      if (!p) continue;
      if (p.constructor?.name === 'Model') {
        const c = p.boundingSphere?.center;
        if (c) {
          found.push({
            model: p,
            id: String(p.id ?? ''),
            center: [c.x, c.y, c.z],
            d: Math.hypot(
              c.x - C3.fromDegrees(t.lon, t.lat, t.altitudeM).x,
              c.y - C3.fromDegrees(t.lon, t.lat, t.altitudeM).y,
              c.z - C3.fromDegrees(t.lon, t.lat, t.altitudeM).z,
            ),
          });
        }
      }
      walk(p, depth + 1);
    }
  };
  walk(v.scene.primitives);
  found.sort((a, b) => a.d - b.d);
  const best = found.find((row) => row.id === t.icao24) || found[0];
  if (!best) return { error: 'no model', found: found.length };
  window.__noseModel = best.model;
  window.__noseBest = best;
  const carto = ellipsoid.cartesianToCartographic(
    new C3(best.center[0], best.center[1], best.center[2]),
  );
  window.__noseCarto = {
    lon: carto.longitude,
    lat: carto.latitude,
    height: carto.height,
  };
  return {
    best: { id: best.id, d: Math.round(best.d), center: best.center },
    carto: window.__noseCarto,
    modelCount: found.length,
    trackedEntity: Boolean(v.trackedEntity),
  };
}, target);

const shoot = async (headingDeg, name) => {
  await page.evaluate((heading) => {
    const v = window.__viewer;
    const C3 = v.camera.positionWC.constructor;
    const ellipsoid = v.scene.globe.ellipsoid;
    const rad = Math.PI / 180;
    const R = 6371008.8;
    const dLat = 320 / R;
    const dir = Math.cos(heading * rad);
    const setCam = () => {
      const m = window.__noseModel;
      const center = m?.boundingSphere?.center;
      if (!center) return;
      const c = ellipsoid.cartesianToCartographic(
        new C3(center.x, center.y, center.z),
      );
      v.camera.setView({
        destination: C3.fromRadians(
          c.longitude,
          c.latitude - dLat * dir,
          c.height + 45,
        ),
        orientation: {
          heading: heading * rad,
          pitch: -8 * rad,
          roll: 0,
        },
      });
    };
    if (window.__nosePreRender) {
      v.scene.preRender.removeEventListener(window.__nosePreRender);
    }
    window.__nosePreRender = setCam;
    v.scene.preRender.addEventListener(setCam);
    setCam();
    for (let i = 0; i < 4; i += 1) v.scene.render();
  }, headingDeg);
  await sleep(600);
  const path = `${OUT}screenshots/${name}`;
  await page.screenshot({ path });
  return path;
};

const path1 = await shoot(0, 'nose-south-looking-north.png');
const path2 = await shoot(180, 'nose-north-looking-south.png');

// 对照：临时恢复旧的全量 180° 偏移，同机位应看到机头反向。
await page.evaluate(() => {
  const m = window.__noseModel;
  if (m) m._gevHeadingOffsetDeg = 180;
  for (let i = 0; i < 4; i += 1) window.__viewer?.scene?.render?.();
});
await sleep(500);
const pathOld = `${OUT}screenshots/nose-old-180-offset.png`;
await page.screenshot({ path: pathOld });
await page.evaluate(() => {
  const m = window.__noseModel;
  if (m) m._gevHeadingOffsetDeg = 0;
});

const pose = await page.evaluate(() => {
  const v = window.__viewer;
  const m = window.__noseModel;
  const c = m?.boundingSphere?.center;
  const canvas = c ? v.scene.cartesianToCanvasCoordinates(c) : null;
  const cam = v.camera.positionCartographic;
  return {
    camera: {
      lonDeg: (cam.longitude * 180) / Math.PI,
      latDeg: (cam.latitude * 180) / Math.PI,
      height: cam.height,
      headingDeg: (v.camera.heading * 180) / Math.PI,
      pitchDeg: (v.camera.pitch * 180) / Math.PI,
    },
    model: {
      show: m?.show,
      ready: m?.ready,
      scale: m?._computedScale,
      center: c ? [c.x, c.y, c.z] : null,
      distance: c
        ? Math.hypot(
            c.x - v.camera.positionWC.x,
            c.y - v.camera.positionWC.y,
            c.z - v.camera.positionWC.z,
          )
        : null,
      canvas: canvas ? [canvas.x, canvas.y] : null,
    },
    info: window.__flights.getTrackedModelInfo?.(),
    modelMatrixColumns: m?.modelMatrix
      ? {
          x: [m.modelMatrix[0], m.modelMatrix[1], m.modelMatrix[2]],
          y: [m.modelMatrix[4], m.modelMatrix[5], m.modelMatrix[6]],
          z: [m.modelMatrix[8], m.modelMatrix[9], m.modelMatrix[10]],
          t: [m.modelMatrix[12], m.modelMatrix[13], m.modelMatrix[14]],
        }
      : null,
  };
});

const result = {
  generatedAt: new Date().toISOString(),
  target,
  setup,
  screenshots: [path1, path2, pathOld],
  pose,
  interpretation: {
    first: '相机在正南、朝北；屏幕右=东。机头朝右=正确，朝左=机头机尾反了。',
    second: '相机在正北、朝南；屏幕右=西。机头朝左=正确，朝右=反了。',
  },
};
fs.writeFileSync(`${OUT}nose-tail.json`, JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
