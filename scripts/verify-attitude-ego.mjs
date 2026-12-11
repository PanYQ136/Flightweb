/**
 * 运行态姿态验收：从 demo 里挑一个升降率最大的空中目标，选中后等 3D 模型
 * 就绪，读取渲染层写入的 pitch/roll，并截图留证。
 *
 * 走 `node scripts/run-ego.mjs scripts/verify-attitude-ego.mjs`。
 */
const OUT =
  (globalThis.__FLIGHTWEB_PATHS?.artifact || 'D:/System/文档/Doubao') +
  '/实时航班-姿态-20261129/';
const BASE = (
  globalThis.__EGO_PARAMS?.[0] ||
  process.env.EGO_VERIFY_BASE ||
  'http://127.0.0.1:4320/'
).replace(/\/$/, '');
const LIVE = globalThis.__EGO_PARAMS?.[1] === 'live';
const fs = await import('node:fs');
fs.mkdirSync(OUT + 'screenshots', { recursive: true });

const task = await taskSpace('flight-web attitude verify');
const page = (await task.pages())[0];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

await page.cdp('Emulation.setDeviceMetricsOverride', {
  width: 1280,
  height: 800,
  deviceScaleFactor: 1,
  mobile: false,
});

await page.goto(LIVE ? `${BASE}/?verify=1` : `${BASE}/?verify=1&demo=1000`, {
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

const candidates = await page.evaluate(() => {
  const all = window.__flights?.getAnalystRecords?.(2000) || [];
  const rows = [];
  for (const p of all) {
    if (p?.onGround) continue;
    const speed = Number(p.speedMps);
    const vs = Number(p.verticalRateMps);
    if (!(speed > 30) || !Number.isFinite(vs)) continue;
    const spec = window.__flights.getContactSpec?.(p.icao24);
    if (!spec?.modelKey) continue;
    const pitch = (Math.atan2(vs, Math.max(speed, 1)) * 180) / Math.PI;
    rows.push({
      icao24: p.icao24,
      callsign: p.callsign,
      typeCode: spec.typeCode,
      aircraftClass: spec.aircraftClass,
      modelKey: spec.modelKey,
      exact: spec.exact,
      speedMps: speed,
      verticalRateMps: vs,
      targetPitchDeg: pitch,
      turnRateDps: spec.turnRateDps,
      pitchDeg: spec.pitchDeg,
      rollDeg: spec.rollDeg,
    });
  }
  return rows
    .sort(
      (a, b) =>
        Math.abs(b.targetPitchDeg) - Math.abs(a.targetPitchDeg) ||
        Math.abs(b.turnRateDps || 0) - Math.abs(a.turnRateDps || 0),
    )
    .slice(0, 8);
});
const diagnostics = await page.evaluate(() => {
  const all = window.__flights?.getAnalystRecords?.(2000) || [];
  return {
    hasFlights: Boolean(window.__flights),
    allCount: all.length,
    airborneCount: all.filter((p) => !p?.onGround).length,
    withSpeed: all.filter((p) => Number(p?.speedMps) > 30).length,
    sample: all.slice(0, 3).map((p) => ({
      icao24: p.icao24,
      callsign: p.callsign,
      typeCode: p.typeCode,
      onGround: p.onGround,
      speedMps: p.speedMps,
      verticalRateMps: p.verticalRateMps,
    })),
  };
});

const target = candidates[0] || null;
let after = null;
let trackedDetail = null;
if (target) {
  await page.evaluate(
    (id) => window.__flights.trackById(id, { origin: 'verify' }),
    target.icao24,
  );
  await sleep(4200);
  after = await page.evaluate(() => window.__flights.getTrackedModelInfo());
  trackedDetail = await page.evaluate(() =>
    window.__flights.getTrackedDetail(),
  );
  await page
    .screenshot({
      path: `${OUT}screenshots/attitude-runtime.png`,
    })
    .catch(() => {});
}

const result = {
  generatedAt: new Date().toISOString(),
  baseUrl: BASE,
  diagnostics,
  candidates,
  target,
  after,
  trackedDetail,
  screenshot: target ? `${OUT}screenshots/attitude-runtime.png` : null,
};
fs.writeFileSync(
  `${OUT}attitude-runtime.json`,
  JSON.stringify(result, null, 2),
);
console.log(JSON.stringify(result, null, 2));
