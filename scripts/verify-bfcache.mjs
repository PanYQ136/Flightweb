/**
 * Verify the BFCache pause/resume path does not leave a duplicate timer or a
 * permanently aborted controller.
 *
 * Usage: node scripts/verify-bfcache.mjs [base-url]
 */
import { resolveChromeExecutable } from './chrome-exec.mjs';
import { createRequire } from 'node:module';

const projectRoot = new URL('..', import.meta.url);
const require = createRequire(new URL('package.json', projectRoot));
const puppeteer = require('puppeteer-core');
const { executablePath: EXEC } = resolveChromeExecutable();
const BASE = (process.argv[2] || 'http://127.0.0.1:4314/').replace(/\/$/, '');
const DEMO_REQUEST = 480;
const EXPECTED = DEMO_REQUEST + 22; // 480 requested + 4 attitude + 12 maneuver + 6 extreme probes
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const HARNESS = () => {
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
};

const browser = await puppeteer.launch({
  executablePath: EXEC,
  headless: 'shell',
  args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader'],
});
const page = await browser.newPage();
await page.evaluateOnNewDocument(HARNESS);
await page.goto(`${BASE}/?demo=${DEMO_REQUEST}&verify=1`, {
  waitUntil: 'domcontentloaded',
  timeout: 60_000,
});
await page.waitForFunction(
  () => {
    const stats = window.__flights?.getStats?.();
    return stats?.mode === 'demo' && stats.count === 502;
  },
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
await sleep(300);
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
  { timeout: 60_000, polling: 500 },
);
await sleep(1200);
const resumed = await state();
await browser.close();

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
if (!passed) process.exitCode = 1;
