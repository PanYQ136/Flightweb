/**
 * 特写档诊断探针（只读取证，不改门禁）：钉相机到涂装候选机后按 1.5s 采样
 * inventory/visual/getNearby/相机回读，定位「水印与画面不一致」根因。
 * 用法：node scripts/probe-closeup.mjs [url]  → _logs/probe-closeup.json
 */
import { resolveChromeExecutable } from './chrome-exec.mjs';
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const projectRoot = new URL('..', import.meta.url);
const require = createRequire(new URL('package.json', projectRoot));
const puppeteer = require('puppeteer-core');
const { executablePath: EXEC } = resolveChromeExecutable();
const BASE = (
  process.argv.slice(2).find((a) => /^https?:/.test(a)) ||
  'http://127.0.0.1:4320/'
).replace(/\/$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await puppeteer.launch({
  executablePath: EXEC,
  headless: true,
  args: [
    '--no-sandbox',
    '--use-gl=angle',
    '--use-angle=swiftshader',
    '--disable-dev-shm-usage',
    '--window-size=1280,800',
  ],
});
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 });
await page.goto(`${BASE}/?verify=1&gpu=high`, {
  waitUntil: 'domcontentloaded',
  timeout: 120_000,
});
const ev = (fn) => page.evaluate(fn);
const waitFor = async (fn, timeout = 90_000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const v = await ev(fn).catch(() => null);
    if (v) return v;
    await sleep(600);
  }
  return null;
};

const out = { generatedAt: new Date().toISOString(), base: BASE };
out.appReady = Boolean(
  await waitFor(
    `(() => !!(window.__viewer && window.__flights?.getStats && window.__flightsDebug?.switchTo))()`,
  ),
);
await ev(
  `(() => { window.__flightsDebug?.switchTo?.('demo'); return true; })()`,
);
out.demoUp = Boolean(
  await waitFor(
    `(() => { const s = window.__flights?.getStats?.(); return s?.mode === 'demo' && (s?.count ?? 0) > 0; })()`,
    60_000,
  ),
);

out.pick = await ev(`(() => {
  const C = window.Cesium;
  const probe = C.Cartesian3.fromDegrees(10, 50, 0);
  const near = window.__flights.getNearby(probe, 50000000, 320, { includeHidden: false }) || [];
  const cands = [];
  for (const r of near) {
    const s = window.__flights.getContactSpec?.(r.icao24);
    if (s?.liveried && !s.noUv && (r.altitudeM ?? 1e9) < 200 && (r.velocityMps ?? 1e9) < 5) {
      cands.push({ id: r.icao24, alt: r.altitudeM, vel: r.velocityMps, url: s.liveryUrl, d: Math.round(r.distance) });
    }
  }
  window.__pid = cands[0]?.id || null;
  return { count: cands.length, cands: cands.slice(0, 6) };
})()`);

out.pin = await ev(`(() => {
  const v = window.__viewer; const C = window.Cesium;
  const probe = C.Cartesian3.fromDegrees(10, 50, 0);
  const near = window.__flights.getNearby(probe, 50000000, 320, { includeHidden: false }) || [];
  const hit = near.find((r) => r.icao24 === window.__pid);
  if (!hit) return null;
  const ac = C.Cartographic.fromCartesian(hit.position);
  window.__p0 = { lon: ac.longitude * 180 / Math.PI, lat: ac.latitude * 180 / Math.PI, h: ac.height };
  const camPos = C.Cartesian3.fromDegrees(window.__p0.lon, window.__p0.lat - 0.0027, ac.height + 150);
  v.camera.setView({ destination: camPos, orientation: { heading: 0, pitch: (-25 * Math.PI) / 180, roll: 0 } });
  return window.__p0;
})()`);

out.samples = [];
for (let i = 0; i < 10; i += 1) {
  const s = await ev(`(() => {
    const v = window.__viewer; const C = window.Cesium;
    const id = window.__pid;
    const inv = (window.__flights.getModelInventory?.() || []).find((r) => r.icao24 === id) || null;
    const vis = (window.__flights.getFleetVisualState?.() || []).find((r) => r.icao24 === id) || null;
    const cam = v.camera.positionWC;
    const near = window.__flights.getNearby(cam, 500000, 5, { includeHidden: true }) || [];
    const row = near.find((r) => r.icao24 === id) || null;
    const st = window.__flights.getView3dState?.() || {};
    const carto = C.Cartographic.fromCartesian(cam);
    let drift = null;
    if (row && window.__prevPos) {
      drift = C.Cartesian3.distance(row.position, window.__prevPos);
    }
    if (row) window.__prevPos = row.position;
    return {
      t: Date.now(),
      camH: carto.height,
      camLon: (carto.longitude * 180) / Math.PI,
      camLat: (carto.latitude * 180) / Math.PI,
      inv: inv && { ready: inv.ready, visible: inv.visible, url: inv.url, liveried: inv.liveried },
      vis: vis && { modelReady: vis.modelReady, modelShow: vis.modelShow, bbShow: vis.bbShow },
      dCam: row?.distance ?? null,
      driftM: drift,
      nearTop: near.slice(0, 3).map((r) => ({ id: r.icao24, d: Math.round(r.distance) })),
      st: { active: st.active, modelCount: st.modelCount, heightM: st.heightM, topdown: st.topdown },
    };
  })()`);
  out.samples.push(s);
  await sleep(1500);
}
await browser.close().catch(() => null);
writeFileSync(
  fileURLToPath(new URL('_logs/probe-closeup.json', projectRoot)),
  JSON.stringify(out, null, 2),
);
console.log(JSON.stringify(out, null, 2));
