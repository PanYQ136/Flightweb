/**
 * 近景涂装全量接线验收：demo 里挑一架「清单内航司」的 B789 跟随，
 * 断言实际加载的是 /models/fsltl/b789/liveries/<CODE>.glb（或 CSN 专用版），
 * 并截图留证。找不到清单内航司时，回退验证第一架 B789 仍用底模。
 *
 * node scripts/run-ego.mjs scripts/verify-near-livery-ego.mjs [baseUrl] [outDir]
 */
const BASE = (globalThis.__EGO_PARAMS?.[0] || 'http://127.0.0.1:4317/').replace(
  /\/$/,
  '',
);
const OUT = (
  globalThis.__EGO_PARAMS?.[1] ||
  (globalThis.__FLIGHTWEB_PATHS?.artifact || 'D:/System/文档/Doubao') +
    '/flight-web-fix-20261129/verify-near/'
).replace(/\/?$/, '/');
const fs = await import('node:fs');
fs.mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const errors = [];
const task = await taskSpace('flight-web near livery verify');
const page = (await task.pages())[0];
page.on?.('pageerror', (e) => errors.push(String(e)));
await page.cdp('Emulation.setDeviceMetricsOverride', {
  width: 1280,
  height: 800,
  deviceScaleFactor: 1,
  mobile: false,
});

await page.goto(`${BASE}/?verify=1&demo=1000`, {
  waitUntil: 'domcontentloaded',
  timeout: 60000,
});
await page.waitForFunction(
  () =>
    Number(
      document.querySelector('#flight-status [data-field="count"]')
        ?.textContent || 0,
    ) > 0,
  undefined,
  { timeout: 120000, polling: 1000 },
);
await sleep(7000);

// 已接入清单：直接读前端模块，保证与运行时同源
const manifest = await page.evaluate(async () => {
  const mod = await import('/src/layers/flights/assets/b789LiveryManifest.js');
  return Object.keys(mod.B789_LIVERIES || {});
});

const candidates = await page.evaluate((codes) => {
  const set = new Set(codes);
  const all = window.__flights?.getAnalystRecords?.(3000) || [];
  const rows = [];
  for (const p of all) {
    if (p?.onGround) continue;
    const spec = window.__flights.getContactSpec?.(p.icao24);
    if (!spec || (spec.typeCode !== 'B789' && spec.typeCode !== 'B78X'))
      continue;
    const cs = String(p.callsign || '').toUpperCase();
    const code = cs.slice(0, 3);
    rows.push({
      icao24: p.icao24,
      callsign: p.callsign,
      code,
      inManifest: set.has(code),
    });
  }
  return rows;
}, manifest);

const hit = candidates.find((c) => c.inManifest);
const target = hit || candidates[0];

let info = null;
if (target) {
  await page.evaluate(
    (id) => window.__flights.trackById(id, { origin: 'verify' }),
    target.icao24,
  );
  for (let i = 0; i < 24; i++) {
    await sleep(600);
    info = await page.evaluate(() => window.__flights.getTrackedModelInfo());
    if (info?.url) break;
  }
  await sleep(2500);
  info =
    (await page.evaluate(() => window.__flights.getTrackedModelInfo())) || info;
  await page.screenshot({ path: `${OUT}livery-follow.png` }).catch(() => {});
  await page.evaluate(() =>
    window.__flights.stopTracking({ origin: 'verify' }),
  );
}

const report = {
  generatedAt: new Date().toISOString(),
  manifestSize: manifest.length,
  b789InDemo: candidates.length,
  target,
  url: info?.url || null,
  liveried: info?.liveried ?? null,
  selectedBase: info?.selectedBase ?? null,
  ready: info?.ready ?? null,
  visible: info?.visible ?? null,
  expected: hit ? `/liveries/${hit.code}.glb` : 'fallback-base',
  ok: Boolean(hit) && String(info?.url || '').includes(`/${hit.code}.glb`),
  pageErrors: errors,
};
fs.writeFileSync(
  `${OUT}livery-follow-report.json`,
  JSON.stringify(report, null, 1),
);
console.log(JSON.stringify(report));
