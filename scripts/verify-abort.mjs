/**
 * Regression harness for the three BFCache/abort paths:
 * 1. abort after init, then pageshow: no second init, data resumes, no ERROR.
 * 2. recoverTo returns false: show a failure banner, never claim recovery.
 * 3. two pageshow events: one pump only, no duplicate update, no banner.
 *
 * Usage: node scripts/verify-abort.mjs [base-url]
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

async function openDemo() {
  const page = await browser.newPage();
  await page.evaluateOnNewDocument(HARNESS);
  const consoleErrors = [];
  page.on('pageerror', (error) => consoleErrors.push(String(error.message)));
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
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
  return { page, consoleErrors };
}

async function dispatchPersisted(page, type) {
  await page.evaluate((eventType) => {
    const event = new Event(eventType);
    Object.defineProperty(event, 'persisted', { value: true });
    window.dispatchEvent(event);
  }, type);
}

function stateOf(page) {
  return page.evaluate(() => ({
    mode: window.__flightsDebug?.mode ?? null,
    count: window.__flights?.getStats?.().count ?? null,
    chip: document.querySelector('#source-chip')?.textContent ?? null,
    chipMode: document.querySelector('#source-chip')?.dataset.mode ?? null,
    banner: document.querySelector('#fallback-banner')?.textContent ?? null,
    bannerVisible: window.__flightsDebug?.bannerVisible?.() ?? null,
    initCalls: window.__initCalls ?? null,
    updateCalls: window.__updateCalls ?? null,
    intervals: globalThis.__harnessIntervals?.() ?? null,
  }));
}

// ---------------------------------------------------------------------------
// Case 1: abort exactly after init, then resume.
// ---------------------------------------------------------------------------
const case1 = await openDemo();
await case1.page.evaluate(() => {
  window.__initCalls = 0;
  const originalInit = window.__flights.init.bind(window.__flights);
  window.__flights.init = async (...args) => {
    window.__initCalls += 1;
    const result = await originalInit(...args);
    if (window.__abortAfterInit) {
      window.__abortAfterInit = false;
      const event = new Event('pagehide');
      Object.defineProperty(event, 'persisted', { value: true });
      window.dispatchEvent(event);
    }
    return result;
  };
  window.__abortAfterInit = true;
});
const beforeSwitch = await stateOf(case1.page);
await case1.page.evaluate(() => window.__flightsDebug.switchTo('live'));
const afterAbort = await stateOf(case1.page);
await dispatchPersisted(case1.page, 'pageshow');
await case1.page.waitForFunction(
  () => {
    const stats = window.__flights?.getStats?.();
    return stats?.mode === 'live' && Number(stats.count) > 0;
  },
  { timeout: 120_000, polling: 500 },
);
await sleep(1200);
const afterResume = await stateOf(case1.page);

const case1Passed =
  afterAbort.initCalls === beforeSwitch.initCalls + 1 &&
  afterResume.initCalls === afterAbort.initCalls &&
  afterResume.count > 0 &&
  afterResume.mode === 'live' &&
  afterResume.chipMode !== 'error' &&
  case1.consoleErrors.length === 0;
/** Cleanup must never swallow the verdict: a page that already died (tab
 * discarded under memory pressure, target gone) still leaves the case's
 * assertions intact. */
const closeQuietly = async (page) => {
  try {
    await page.close();
  } catch {
    // Target already gone — nothing to clean up.
  }
};

await closeQuietly(case1.page);

// ---------------------------------------------------------------------------
// Case 2: a failed switch must report a failure, not "already recovered".
// ---------------------------------------------------------------------------
const case2 = await openDemo();
await case2.page.evaluate(() => {
  const originalInit = window.__flights.init.bind(window.__flights);
  const originalUpdate = window.__flights.update.bind(window.__flights);
  window.__flights.init = async (...args) => {
    window.__initCalls = (window.__initCalls || 0) + 1;
    if (
      window.__forceRecoveryFail &&
      String(window.__flights.source).includes('Demo')
    ) {
      throw new Error('forced recovery init fail');
    }
    return originalInit(...args);
  };
  window.__flights.update = async (...args) => {
    if (
      window.__forceLiveFail &&
      !String(window.__flights.source).includes('Demo')
    ) {
      throw new Error('forced live update fail');
    }
    return originalUpdate(...args);
  };
  window.__forceLiveFail = true;
  window.__forceRecoveryFail = true;
});
await case2.page.evaluate(() => window.__flightsDebug.switchTo('live'));
await sleep(300);
const case2State = await stateOf(case2.page);
const case2Passed =
  case2State.mode === 'demo' &&
  case2State.chipMode === 'error' &&
  case2State.bannerVisible === true &&
  // 语言无关断言：banner 必须携带注入的错误原因，且不得是"恢复成功"文案。
  /forced live update fail/.test(case2State.banner || '') &&
  !/已回到离线演示|已回到離線演示|back on offline demo/i.test(
    case2State.banner || '',
  );
await closeQuietly(case2.page);

// ---------------------------------------------------------------------------
// Case 3: two persisted pageshow events while the first pump is in flight.
// ---------------------------------------------------------------------------
const case3 = await openDemo();
await case3.page.evaluate(() => {
  window.__updateCalls = 0;
  const originalUpdate = window.__flights.update.bind(window.__flights);
  window.__flights.update = (...args) => {
    window.__updateCalls += 1;
    return new Promise((resolve) => {
      setTimeout(() => resolve(originalUpdate(...args)), 350);
    });
  };
  window.__delayUpdates = true;
});
const beforeDoubleShow = await stateOf(case3.page);
await dispatchPersisted(case3.page, 'pagehide');
await dispatchPersisted(case3.page, 'pageshow');
await dispatchPersisted(case3.page, 'pageshow');
await sleep(900);
const afterDoubleShow = await stateOf(case3.page);
const case3Passed =
  afterDoubleShow.mode === 'demo' &&
  afterDoubleShow.count === EXPECTED &&
  afterDoubleShow.updateCalls === beforeDoubleShow.updateCalls + 1 &&
  afterDoubleShow.bannerVisible === false &&
  afterDoubleShow.chipMode !== 'error' &&
  Number.isFinite(beforeDoubleShow.intervals) &&
  beforeDoubleShow.intervals >= 1 &&
  afterDoubleShow.intervals === beforeDoubleShow.intervals &&
  case3.consoleErrors.length === 0;
await closeQuietly(case3.page);

await browser.close();

const passed = case1Passed && case2Passed && case3Passed;
console.log(
  JSON.stringify(
    {
      url: BASE,
      case1: {
        beforeSwitch,
        afterAbort,
        afterResume,
        consoleErrors: case1.consoleErrors,
        passed: case1Passed,
      },
      case2: { state: case2State, passed: case2Passed },
      case3: {
        before: beforeDoubleShow,
        after: afterDoubleShow,
        consoleErrors: case3.consoleErrors,
        passed: case3Passed,
      },
      passed,
    },
    null,
    2,
  ),
);
if (!passed) process.exitCode = 1;
