const fs = await import('node:fs');
const OUT =
  (globalThis.__FLIGHTWEB_PATHS?.artifact || 'D:/System/文档/Doubao') +
  '/flight-web-fix-20261129/verify-near/';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const task = await taskSpace('csn near verify');
const page = (await task.pages())[0];
await page.cdp('Emulation.setDeviceMetricsOverride', {
  width: 1280,
  height: 800,
  deviceScaleFactor: 1,
  mobile: false,
});
await page.goto('http://127.0.0.1:4317/?verify=1&demo=1000', {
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
const cands = await page.evaluate(() => {
  const all = window.__flights?.getAnalystRecords?.(3000) || [];
  const out = [];
  for (const p of all) {
    if (p?.onGround) continue;
    const s = window.__flights.getContactSpec?.(p.icao24);
    if (!s) continue;
    if (s.typeCode === 'B789' || s.typeCode === 'B78X')
      out.push({
        icao: p.icao24,
        cs: p.callsign,
        al: s.airlineIcao || null,
        t: s.typeCode,
      });
  }
  return out.slice(0, 20);
});
console.log(JSON.stringify(cands));
fs.writeFileSync(OUT + 'csn-candidates.json', JSON.stringify(cands, null, 1));
const target =
  cands.find((c) => String(c.cs || '').startsWith('CSN')) || cands[0];
if (target) {
  await page.evaluate(
    (id) => window.__flights.trackById(id, { origin: 'verify' }),
    target.icao,
  );
  for (let i = 0; i < 24; i++) {
    await sleep(600);
    const info = await page.evaluate(() =>
      window.__flights.getTrackedModelInfo(),
    );
    if (info?.url) {
      console.log(JSON.stringify(info));
      break;
    }
  }
  await sleep(2500);
  const info = await page.evaluate(() =>
    window.__flights.getTrackedModelInfo(),
  );
  console.log('FINAL ' + JSON.stringify(info));
  await page.screenshot({ path: OUT + 'csn-follow.png' });
}
