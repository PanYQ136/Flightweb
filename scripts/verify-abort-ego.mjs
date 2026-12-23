/**
 * ego(lite) abort/BFCache regression acceptance:
 * 1. abort after init + pageshow resumes without a second init/ERROR.
 * 2. failed recoverTo reports a failure instead of "already recovered".
 * 3. two pageshow events start only one pump.
 *
 * Run through `ego-browser nodejs`, not plain node.
 */
const BASE = (
  process.argv?.[2] ||
  process.env.EGO_VERIFY_BASE ||
  'http://127.0.0.1:4320/'
).replace(/\/$/, '');
const DEMO_REQUEST = 480;
const EXPECTED = DEMO_REQUEST + 22; // 480 requested + 4 attitude + 12 maneuver + 6 extreme probes

const ERROR_HARNESS = `(() => {
  window.__pageErrors = [];
  const record = (value) => window.__pageErrors.push(String(value));
  addEventListener('error', (event) => record(event.message || event.error));
  addEventListener('unhandledrejection', (event) => record(event.reason));
  const origError = console.error;
  console.error = (...args) => {
    record(args.map(String).join(' '));
    return origError.apply(console, args);
  };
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

const task = await taskSpace('flight-web abort verify');
const page = (await task.pages())[0];
await page.cdp('Page.addScriptToEvaluateOnNewDocument', {
  source: ERROR_HARNESS,
});

async function openDemo() {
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
}

async function dispatchPersisted(type) {
  await page.evaluate((eventType) => {
    const event = new Event(eventType);
    Object.defineProperty(event, 'persisted', { value: true });
    window.dispatchEvent(event);
  }, type);
}

function stateOf() {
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
    pageErrors: window.__pageErrors ?? [],
  }));
}

// ---------------------------------------------------------------------------
// Case 1: abort exactly after init, then resume.
// ---------------------------------------------------------------------------
await openDemo();
await page.evaluate(() => {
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
const beforeSwitch = await stateOf();
await page.evaluate(() => {
  void window.__flightsDebug.switchTo('live');
});
await page.waitForFunction(
  () => window.__flightsDebug?.switching === false,
  undefined,
  { timeout: 120_000, polling: 500 },
);
const afterAbort = await stateOf();
await dispatchPersisted('pageshow');
await page.waitForFunction(
  () => {
    const stats = window.__flights?.getStats?.();
    return stats?.mode === 'live' && Number(stats.count) > 0;
  },
  undefined,
  { timeout: 120_000, polling: 500 },
);
await page.waitForTimeout(1200);
const afterResume = await stateOf();

const case1Passed =
  afterAbort.initCalls === beforeSwitch.initCalls + 1 &&
  afterResume.initCalls === afterAbort.initCalls &&
  afterResume.count > 0 &&
  afterResume.mode === 'live' &&
  afterResume.chipMode !== 'error' &&
  afterResume.pageErrors.length === 0;

// ---------------------------------------------------------------------------
// Case 2: a failed switch must report a failure, not "already recovered".
// ---------------------------------------------------------------------------
await openDemo();
await page.evaluate(() => {
  window.__initCalls = 0;
  const originalInit = window.__flights.init.bind(window.__flights);
  const originalUpdate = window.__flights.update.bind(window.__flights);
  window.__flights.init = async (...args) => {
    window.__initCalls += 1;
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
await page.evaluate(() => {
  void window.__flightsDebug.switchTo('live');
});
await page.waitForFunction(
  () => window.__flightsDebug?.switching === false,
  undefined,
  { timeout: 120_000, polling: 500 },
);
await page.waitForTimeout(300);
const case2State = await stateOf();
const case2Passed =
  case2State.mode === 'demo' &&
  case2State.chipMode === 'error' &&
  case2State.bannerVisible === true &&
  // 语言无关断言：banner 必须携带注入的错误原因，且不得是"恢复成功"文案
  // （i18n 后前缀随 locale 变化，判据语义不变）。
  /forced live update fail/.test(case2State.banner || '') &&
  !/已回到离线演示|已回到離線演示|back on offline demo/i.test(
    case2State.banner || '',
  );

// ---------------------------------------------------------------------------
// Case 3: two persisted pageshow events while the first pump is in flight.
// ---------------------------------------------------------------------------
await openDemo();
await page.evaluate(() => {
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
const beforeDoubleShow = await stateOf();
await dispatchPersisted('pagehide');
await dispatchPersisted('pageshow');
await dispatchPersisted('pageshow');
await page.waitForTimeout(900);
const afterDoubleShow = await stateOf();
const case3Passed =
  afterDoubleShow.mode === 'demo' &&
  afterDoubleShow.count === EXPECTED &&
  afterDoubleShow.updateCalls === beforeDoubleShow.updateCalls + 1 &&
  afterDoubleShow.bannerVisible === false &&
  afterDoubleShow.chipMode !== 'error' &&
  afterDoubleShow.intervals === 1 &&
  afterDoubleShow.pageErrors.length === 0;

await task.finish({ keep: [] }).catch(() => {});
const passed = case1Passed && case2Passed && case3Passed;
console.log(
  JSON.stringify(
    {
      url: BASE,
      case1: {
        beforeSwitch,
        afterAbort,
        afterResume,
        passed: case1Passed,
      },
      case2: { state: case2State, passed: case2Passed },
      case3: {
        before: beforeDoubleShow,
        after: afterDoubleShow,
        passed: case3Passed,
      },
      passed,
    },
    null,
    2,
  ),
);
process.exit(passed ? 0 : 1);
