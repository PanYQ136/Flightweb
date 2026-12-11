/**
 * 运行态验收：12 条机动姿态航路（ATT5–ATT16）是否真的在飞、姿态是否被渲染层采用。
 * 读取探针在 t0/t1 两个时刻的位置、高度、升降率、航向与渲染姿态，并抽样截图。
 * 走 `node scripts/run-ego.mjs scripts/verify-attitude-maneuvers-ego.mjs`。
 */
const OUT =
  (globalThis.__FLIGHTWEB_PATHS?.artifact || 'D:/System/文档/Doubao') +
  '/实时航班-姿态扩展-20261130/';
const BASE = (
  globalThis.__EGO_PARAMS?.[0] ||
  process.env.EGO_VERIFY_BASE ||
  'http://127.0.0.1:4320/'
).replace(/\/$/, '');
const fs = await import('node:fs');
fs.mkdirSync(OUT + 'screenshots', { recursive: true });

const task = await taskSpace('flight-web attitude maneuvers verify');
const page = (await task.pages())[0];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

await page.cdp('Emulation.setDeviceMetricsOverride', {
  width: 1280,
  height: 800,
  deviceScaleFactor: 1,
  mobile: false,
});

await page.goto(`${BASE}/?verify=1&demo=1000`, {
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
await sleep(36000);

const read = () =>
  page.evaluate(() => {
    const all = window.__flights?.getAnalystRecords?.(2000) || [];
    const rows = [];
    for (const p of all) {
      if (!/^a1c0/i.test(p?.icao24 || '')) continue;
      const spec = window.__flights.getContactSpec?.(p.icao24) || {};
      rows.push({
        icao24: p.icao24,
        callsign: p.callsign,
        lat: p.lat,
        lon: p.lon,
        altitudeM: p.altitudeM,
        speedMps: p.speedMps,
        verticalRateMps: p.verticalRateMps,
        headingDeg: p.heading,
        onGround: p.onGround,
        typeCode: spec.typeCode,
        aircraftClass: spec.aircraftClass,
        modelKey: spec.modelKey,
        turnRateDps: spec.turnRateDps,
        targetPitchDeg: spec.pitchDeg,
        targetRollDeg: spec.rollDeg,
      });
    }
    return rows.sort((a, b) => a.callsign.localeCompare(b.callsign));
  });

const t0 = await read();
await sleep(32000);
const t1 = await read();

const byId = new Map(t1.map((row) => [row.icao24, row]));
const samples = t0.map((a) => {
  const b = byId.get(a.icao24) || {};
  const dAlt = (b.altitudeM ?? 0) - (a.altitudeM ?? 0);
  const dHead = (((b.headingDeg ?? 0) - (a.headingDeg ?? 0) + 540) % 360) - 180;
  return {
    callsign: a.callsign,
    icao24: a.icao24,
    typeCode: a.typeCode,
    movedDeg: Math.hypot((b.lat ?? 0) - a.lat, (b.lon ?? 0) - a.lon),
    dAltMIn32s: Math.round(dAlt),
    dHeadingDegIn32s: Math.round(dHead),
    speedMps: b.speedMps,
    verticalRateMps: b.verticalRateMps,
    turnRateDps: b.turnRateDps,
    targetPitchDeg: b.targetPitchDeg,
    targetRollDeg: b.targetRollDeg,
    modelKey: b.modelKey,
  };
});

// 抽样跟随截图：螺旋上升、懒八字、大坡度掉头、半滚倒转
const shots = ['ATT5', 'ATT11', 'ATT13', 'ATT15'];
const shotResults = [];
for (const callsign of shots) {
  const row = t1.find((item) => item.callsign === callsign);
  if (!row) {
    shotResults.push({ callsign, ok: false, reason: 'not found' });
    continue;
  }
  await page.evaluate(
    (id) => window.__flights.trackById(id, { origin: 'verify' }),
    row.icao24,
  );
  await sleep(4500);
  await page.evaluate(() => {
    for (let i = 0; i < 2; i += 1) window.__viewer?.scene?.render?.();
  });
  await sleep(400);
  const path = `${OUT}screenshots/maneuver-${callsign}.png`;
  await page.screenshot({ path }).catch(() => {});
  const info = await page.evaluate(() =>
    window.__flights.getTrackedModelInfo(),
  );
  shotResults.push({ callsign, ok: true, path, info });
}

// U 型俯冲单独重载抓首帧：新页面进度 0.21，正处在最大下降段。
await page.goto(`${BASE}/?verify=1&demo=1000`, {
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
await sleep(1800);
const dive = await page.evaluate(() => {
  const all = window.__flights?.getAnalystRecords?.(2000) || [];
  return all.find((p) => p.callsign === 'ATT7') || null;
});
if (dive) {
  await page.evaluate(
    (id) => window.__flights.trackById(id, { origin: 'verify' }),
    dive.icao24,
  );
  await sleep(3200);
  await page.evaluate(() => {
    for (let i = 0; i < 2; i += 1) window.__viewer?.scene?.render?.();
  });
  await sleep(400);
  const path = `${OUT}screenshots/maneuver-ATT7-dive.png`;
  await page.screenshot({ path }).catch(() => {});
  const info = await page.evaluate(() =>
    window.__flights.getTrackedModelInfo(),
  );
  shotResults.push({ callsign: 'ATT7', ok: true, path, info });
} else {
  shotResults.push({ callsign: 'ATT7', ok: false, reason: 'not found' });
}

const result = {
  generatedAt: new Date().toISOString(),
  baseUrl: BASE,
  probeCount: t1.length,
  samples,
  shots: shotResults,
};
fs.writeFileSync(
  `${OUT}attitude-maneuvers-runtime.json`,
  JSON.stringify(result, null, 2),
);
console.log(JSON.stringify(result, null, 2));
