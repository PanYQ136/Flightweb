/**
 * Verify that ?demo=N keeps its fleet size across a live/demo transition,
 * including the offline recovery path.
 *
 * Usage: node scripts/verify-mode-count.mjs [base-url]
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

const browser = await puppeteer.launch({
  executablePath: EXEC,
  headless: 'shell',
  protocolTimeout: 180_000,
  args: [
    '--use-gl=angle',
    '--use-angle=swiftshader',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--enable-unsafe-swiftshader',
  ],
});
const page = await browser.newPage();
const consoleErrors = [];
page.on('console', (message) => {
  if (message.type() === 'error') consoleErrors.push(message.text());
});
page.on('pageerror', (error) => consoleErrors.push(String(error)));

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

const snapshot = () =>
  page.evaluate(() => {
    const stats = window.__flights?.getStats?.() ?? {};
    return {
      mode: stats.mode ?? null,
      count: stats.count ?? null,
      chip: document.querySelector('#source-chip')?.textContent?.trim() ?? null,
      chipMode: document.querySelector('#source-chip')?.dataset.mode ?? null,
      updated:
        document.querySelector('#flight-status [data-field="updated"]')
          ?.textContent ?? null,
    };
  });

const before = await snapshot();
await page.evaluate(() => {
  void window.__flightsDebug.switchTo('live');
});
await page.waitForFunction(() => window.__flightsDebug?.switching === false, {
  timeout: 120_000,
  polling: 500,
});
await sleep(1000);
let afterLive = await snapshot();

if (afterLive.mode === 'demo') {
  // Upstream was unavailable; recoverTo should have restored the demo count.
  afterLive = await snapshot();
} else {
  await page.evaluate(() => window.__flightsDebug.switchTo('demo'));
  await page.waitForFunction(
    () => {
      const stats = window.__flights?.getStats?.();
      return (
        window.__flightsDebug?.switching === false &&
        stats?.mode === 'demo' &&
        stats.count === 502
      );
    },
    { timeout: 120_000, polling: 500 },
  );
  await sleep(1000);
}

const after = await snapshot();
await browser.close();

const passed =
  before.mode === 'demo' &&
  before.count === EXPECTED &&
  after.mode === 'demo' &&
  after.count === EXPECTED &&
  after.chipMode === 'demo' &&
  after.chip === 'DEMO' &&
  // i18n：demo 的 updated 标签随 locale（en 基线 'Offline demo' / zh '离线演示'）。
  /^(Offline demo|离线演示|離線演示)$/.test(after.updated || '');

console.log(
  JSON.stringify(
    {
      url: BASE,
      expected: EXPECTED,
      before,
      afterLive,
      after,
      consoleErrors,
      passed,
    },
    null,
    2,
  ),
);

if (!passed) process.exitCode = 1;
