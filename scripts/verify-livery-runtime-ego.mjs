/**
 * 运行态涂装映射验收（ego 通道）。
 *
 * 验证 4 个真实错配场景：AIB 不再冒充 AIC、QXE 不再落别家代表涂装、
 * 两字码 IATA 呼号能解析、未知三字码不借别家涂装。QXE 若在演示机队里
 * 出现，还会选中它抓一张 3D 截图；没有合适机型时只记录候选，不伪造视觉。
 */
const OUT =
  (globalThis.__FLIGHTWEB_PATHS?.artifact || 'D:/System/文档/Doubao') +
  '/实时航班-涂装映射修复-20261129/screenshots/';
const BASE = (
  process.argv?.[2] ||
  process.env.EGO_VERIFY_BASE ||
  'http://127.0.0.1:5173/'
).replace(/\/$/, '');
const fs = await import('node:fs');
fs.mkdirSync(OUT, { recursive: true });

const task = await taskSpace('flight-web runtime livery verify');
const page = (await task.pages())[0];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

await page.cdp('Emulation.setDeviceMetricsOverride', {
  width: 1280,
  height: 800,
  deviceScaleFactor: 1,
  mobile: false,
});

async function loadDemo(count) {
  await page.goto(`${BASE}/?verify=1&demo=${count}`, {
    waitUntil: 'domcontentloaded',
  });
  await sleep(9000);
}

let candidates = [];
let usedCount = 0;
let preferred = null;
for (const count of [320, 600, 1000]) {
  await loadDemo(count);
  candidates = await page.evaluate(() =>
    (window.__flights?.findCandidates?.('QXE', { limit: 50 }) || []).map(
      (row) => ({
        icao24: row.icao24,
        label: row.label,
        typeCode: row.typeCode,
        aircraftClass: row.aircraftClass,
      }),
    ),
  );
  usedCount = count;
  preferred = candidates.find((row) =>
    /^(CRJ2|CRJ7|DH8|DASH8)/i.test(String(row.typeCode || '')),
  );
  if (preferred) break;
}

const target = preferred || candidates[0] || null;

let before = null;
let after = null;
let detail = null;
let logoState = null;
if (target) {
  before = await page.evaluate(
    (id) => window.__flights.getContactSpec(id),
    target.icao24,
  );
  await page.evaluate(
    (id) => window.__flights.trackById(id, { origin: 'verify' }),
    target.icao24,
  );
  await sleep(2600);
  after = await page.evaluate(() => window.__flights.getTrackedModelInfo());
  detail = await page.evaluate(() => window.__flights.getTrackedDetail());
  logoState = await page.evaluate(() => {
    const img = document.querySelector('.fd-logo');
    const badge = document.querySelector('.fd-logo-badge');
    return {
      src: img?.getAttribute('src') || null,
      hidden: img?.hidden ?? null,
      complete: img?.complete ?? null,
      naturalWidth: img?.naturalWidth ?? null,
      badgeHidden: badge?.hidden ?? null,
      badgeText: badge?.textContent || null,
    };
  });
  await page
    .screenshot({ path: OUT + 'runtime-QXE-selected.png' })
    .catch(() => {});
}

const moduleProbes = await page.evaluate(async () => {
  const specMod = await import('/src/layers/flights/modelSpec.js');
  const airMod = await import('/src/domain/airlineRegistry.js');
  const rows = [
    ['AIB123', 'A320'],
    ['QXE123', 'CRJ7'],
    ['CA1234', 'A320'],
    ['ZZZ123', 'CRJ7'],
  ];
  return rows.map(([callsign, typeCode]) => {
    const spec = specMod.selectedPaintModelSpec({
      klass: 'airliner',
      typeCode,
      callsign,
    });
    return {
      callsign,
      typeCode,
      airline: airMod.airlineFromCallsign(callsign),
      liveryCode: airMod.airlineLiveryCode(callsign),
      url: spec.url,
      livery: spec.livery,
      liveryGuess: spec.liveryGuess,
      selectedBase: spec.selectedBase,
      approximate: spec.approximate,
    };
  });
});

const expected = {
  AIB123: '/models/liveries/a320/AIB.glb',
  QXE123: '/models/liveries/crj7/QXE.glb',
  CA1234: null, // 只断言解析到 CCA，不硬编码具体家族文件
  ZZZ123: null,
};
const probesOk =
  moduleProbes[0].url === expected.AIB123 &&
  moduleProbes[0].liveryGuess === false &&
  moduleProbes[1].url === expected.QXE123 &&
  moduleProbes[1].liveryGuess === false &&
  moduleProbes[2].airline?.icao === 'CCA' &&
  moduleProbes[2].liveryCode === 'CCA' &&
  moduleProbes[3].livery === false &&
  moduleProbes[3].liveryGuess === false &&
  moduleProbes[3].selectedBase === true;

const report = {
  generatedAt: new Date().toISOString(),
  base: BASE,
  usedDemoCount: usedCount,
  qxeCandidates: candidates,
  qxePreferredType: preferred?.typeCode || null,
  qxeSelected: target
    ? {
        target,
        before,
        after,
        detail: detail
          ? {
              callsign: detail.callsign,
              airline: detail.airline,
              airlineIcao: detail.airlineIcao,
              typeCode: detail.typeCode,
            }
          : null,
        logoState,
      }
    : null,
  moduleProbes,
  ok: probesOk,
};
fs.writeFileSync(
  OUT + '../logs/runtime-livery-verify.json',
  `${JSON.stringify(report, null, 2)}\n`,
);
console.log(JSON.stringify(report, null, 2));
process.exitCode = probesOk ? 0 : 1;
