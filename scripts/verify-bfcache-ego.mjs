/**
 * ego(lite) BFCache acceptance: pagehide must stop the single poll interval,
 * pageshow must rebuild exactly one controller/timer and resume data.
 * Run through `ego-browser nodejs`, not plain node.
 */
const BASE = (
  process.argv?.[2] ||
  process.env.EGO_VERIFY_BASE ||
  'http://127.0.0.1:4320/'
).replace(/\/$/, '');
const DEMO_REQUEST = 480;
const EXPECTED = DEMO_REQUEST + 22; // 480 requested + 4 attitude + 12 maneuver + 6 extreme probes

const HARNESS = `(() => {
  const intervals = new Set();
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  globalThis.setInterval = function (fn, ...rest) {
    const id = origSetInterval.call(globalThis, fn, ...rest);
    intervals.add(id);
    return id;
  };
  globalThis.clearInterval = (id) => {
    intervals.delete(id);
    return origClearInterval.call(globalThis, id);
  };
  globalThis.__harnessIntervals = () => intervals.size;
})();`;

const task = await taskSpace('flight-web bfcache verify');
const page = (await task.pages())[0];

await page.cdp('Page.addScriptToEvaluateOnNewDocument', { source: HARNESS });
await page.goto(`${BASE}/?demo=${DEMO_REQUEST}&verify=1`, {
  waitUntil: 'domcontentloaded',
  timeout: 60_000,
});
await page.waitForFunction(
  () => {
    const stats = window.__flights?.getStats?.();
    return stats?.mode === 'demo' && stats.count === 502;
  },
  undefined,
  { timeout: 120_000, polling: 500 },
);

const state = () =>
  page.evaluate(() => ({
    count: window.__flights?.getStats?.().count ?? null,
    mode: window.__flights?.getStats?.().mode ?? null,
    switching: window.__flightsDebug?.switching ?? null,
    intervals: globalThis.__harnessIntervals?.() ?? null,
  }));

const before = await state();
await page.evaluate(() => {
  const event = new Event('pagehide');
  Object.defineProperty(event, 'persisted', { value: true });
  window.dispatchEvent(event);
});
await page.waitForTimeout(300);
const paused = await state();
await page.evaluate(() => {
  const event = new Event('pageshow');
  Object.defineProperty(event, 'persisted', { value: true });
  window.dispatchEvent(event);
});
await page.waitForFunction(
  () => {
    const count = window.__flights?.getStats?.().count;
    return Number.isFinite(count) && count > 0;
  },
  undefined,
  { timeout: 60_000, polling: 500 },
);
await page.waitForTimeout(1200);
const resumed = await state();

const baseIntervals = before.intervals;
const passed =
  before.mode === 'demo' &&
  before.count === EXPECTED &&
  Number.isFinite(baseIntervals) &&
  baseIntervals >= 1 &&
  paused.intervals === baseIntervals - 1 &&
  resumed.mode === 'demo' &&
  resumed.count === EXPECTED &&
  resumed.intervals === baseIntervals &&
  resumed.switching === false;

console.log(
  JSON.stringify({ url: BASE, before, paused, resumed, passed }, null, 2),
);
await task.finish({ keep: [] }).catch(() => {});
process.exit(passed ? 0 : 1);
