/**
 * R1 四源切换验收（chrome 通道）。判定与 verify-source-ego.mjs 同口径。
 * 用法：node scripts/verify-source.mjs [url]
 */
import { resolveChromeExecutable } from './chrome-exec.mjs';
import { createRequire } from 'node:module';
import { writeFileSync, mkdirSync } from 'node:fs';

const projectRoot = new URL('..', import.meta.url);
const require = createRequire(new URL('package.json', projectRoot));
const puppeteer = require('puppeteer-core');
const { executablePath: EXEC } = resolveChromeExecutable();
const BASE = (
  process.argv.slice(2).find((a) => /^https?:/.test(a)) ||
  'http://127.0.0.1:4320/'
).replace(/\/$/, '');
const OUT = new URL('_logs/', projectRoot);
mkdirSync(OUT, { recursive: true });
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
report.steps.liveUp = Boolean(
  await waitFor(() => {
    const s = window.__flights?.getStats?.();
    return s?.mode === 'live' && (s?.count ?? 0) > 0;
  }, 150_000),
);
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
      return Boolean(d && d.switching === false && s &&
        d.feed === ${JSON.stringify(feed)} && (s.count ?? 0) > 0);
    })()`,
    90_000,
  );
  await sleep(1200);
  rounds.push({ feed, settled: Boolean(settled), ...(await state()) });
}
report.steps.rounds = rounds;
await browser.close();
const spread = (a) => (a.length ? Math.max(...a) - Math.min(...a) : 0);
report.ok =
  report.steps.liveUp &&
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
  spread(rounds.map((r) => r.intervals).filter((n) => n != null)) <= 1;
writeFileSync(new URL('source.json', OUT), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
process.exitCode = report.ok ? 0 : 1;
