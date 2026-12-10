/**
 * R1 四源手动切换 + 降级标记 + 跟随保留 验收（ego 通道）。
 * 走 `node scripts/run-ego.mjs scripts/verify-source-ego.mjs [url]`。
 * 判定：菜单四项可达；逐源切换后 requested/actual/degraded 口径自洽；
 * demo 往返不串味；跟随目标在新快照仍存在时必须保留；interval 零孤儿。
 */
const ROOT =
  (globalThis.__EGO_PROJECT_ROOT || process.cwd()).replaceAll('\\', '/') + '/';
const BASE = (
  process.argv?.[2] ||
  process.env.EGO_VERIFY_BASE ||
  'http://127.0.0.1:4320/'
).replace(/\/$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const task = await taskSpace('flight-web source verify');
const page = (await task.pages())[0];
await page.cdp('Emulation.setDeviceMetricsOverride', {
  width: 1280,
  height: 800,
  deviceScaleFactor: 1,
  mobile: false,
});
await page.goto(`${BASE}/?verify=1`, { waitUntil: 'domcontentloaded' });

const waitFor = async (fn, timeout = 90_000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const v = await page.evaluate(fn).catch(() => null);
    if (v) return v;
    await sleep(300);
  }
  return null;
};
const state = () =>
  page.evaluate(() => {
    const s = window.__flights?.getStats?.() ?? {};
    const chip = document.querySelector('#source-chip');
    const menu = document.querySelector('#source-menu');
    return {
      mode: s.mode ?? null,
      count: s.count ?? 0,
      source: s.source ?? null,
      feed: window.__flightsDebug?.feed ?? null,
      chip: chip?.textContent?.trim() ?? null,
      chipFeed: chip?.dataset.feed ?? null,
      chipDegraded: chip?.dataset.degraded ?? null,
      menuOpen: menu ? !menu.hidden : false,
      menuItems: menu ? menu.querySelectorAll('button').length : 0,
      tracked: window.__flights?.getTrackedInfo?.()?.icao24 ?? null,
      intervals: window.__ledger?.intervals?.size ?? null,
    };
  });

const report = { generatedAt: new Date().toISOString(), base: BASE, steps: {} };
const liveUp = await waitFor(() => {
  const s = window.__flights?.getStats?.();
  return s?.mode === 'live' && (s?.count ?? 0) > 0;
}, 150_000);
report.steps.liveUp = Boolean(liveUp);

// 菜单可达性
await page.evaluate(() => document.querySelector('#source-chip')?.click());
await sleep(400);
report.steps.menu = await state();

const rounds = [];
for (const feed of ['adsbfi', 'adsblol', 'opensky', 'demo', 'opensky']) {
  await page.evaluate((f) => {
    const menu = document.querySelector('#source-menu');
    if (menu?.hidden) document.querySelector('#source-chip')?.click();
    menu?.querySelector(`button[data-feed="${f}"]`)?.click();
  }, feed);
  const settled = await waitFor(
    `(() => {
      const d = window.__flightsDebug;
      const s = window.__flights?.getStats?.();
      return Boolean(
        d && d.switching === false && s &&
        d.feed === ${JSON.stringify(feed)} && (s.count ?? 0) > 0
      );
    })()`,
    90_000,
  );
  await sleep(1200);
  const st = await state();
  rounds.push({ feed, settled: Boolean(settled), ...st });
}
report.steps.rounds = rounds;

// 跟随保留：live 下跟一架，再换源；新快照仍含该 id 则必须仍跟随。
await page.evaluate(() => window.__flightsDebug.switchFeed('opensky'));
await waitFor(() => window.__flightsDebug?.switching === false);
const follow = await page.evaluate(() => {
  const near = window.__flights?.getNearby?.(
    window.__viewer?.camera?.positionCartographic
      ? {
          lat:
            (window.__viewer.camera.positionCartographic.latitude * 180) /
            Math.PI,
          lon:
            (window.__viewer.camera.positionCartographic.longitude * 180) /
            Math.PI,
        }
      : { lat: 26, lon: 119 },
    2_000_000,
    5,
    { includeHidden: true },
  );
  const id = near?.[0]?.icao24 || null;
  if (id) window.__flights?.trackById?.(id);
  return id;
});
await sleep(800);
const beforeSwitch = await state();
await page.evaluate(() => window.__flightsDebug.switchFeed('adsbfi'));
await waitFor(() => window.__flightsDebug?.switching === false);
await sleep(1200);
const afterSwitch = await state();
const stillPresent = await page.evaluate((id) => {
  if (!id) return false;
  const near = window.__flights?.getNearby?.(
    { lat: 26, lon: 119 },
    2_000_000,
    50,
    { includeHidden: true },
  );
  return (near || []).some((r) => r.icao24 === id);
}, follow);
report.steps.follow = {
  id: follow,
  before: beforeSwitch.tracked,
  after: afterSwitch.tracked,
  stillPresent,
};

const spread = (a) => (a.length ? Math.max(...a) - Math.min(...a) : 0);
const ok =
  Boolean(liveUp) &&
  report.steps.menu.menuOpen === true &&
  report.steps.menu.menuItems === 4 &&
  rounds.every((r) => r.settled && r.chipFeed === r.feed) &&
  rounds.every((r) =>
    r.feed === 'demo'
      ? r.mode === 'demo' && r.chip === 'DEMO'
      : r.mode === 'live' && r.chip?.startsWith('LIVE'),
  ) &&
  rounds.every((r) =>
    r.feed === 'demo' || r.feed === 'opensky'
      ? true
      : r.source?.includes(r.feed === 'adsbfi' ? 'adsb.fi' : 'adsb.lol') ||
        r.chipDegraded === '1',
  ) &&
  (!follow || !stillPresent || afterSwitch.tracked === follow) &&
  spread(rounds.map((r) => r.intervals).filter((n) => n != null)) <= 1;
report.ok = ok;
const fs = await import('node:fs');
fs.mkdirSync(ROOT + '_logs', { recursive: true });
fs.writeFileSync(
  ROOT + '_logs/source-ego.json',
  JSON.stringify(report, null, 2),
);
console.log(JSON.stringify(report, null, 2));
process.exitCode = ok ? 0 : 1;
