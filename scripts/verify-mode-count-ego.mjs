/**
 * ego(lite) mode/count acceptance: ?demo=480 survives live->demo transitions.
 * Run through `ego-browser nodejs`, not plain node.
 */
const BASE = (
  process.argv?.[2] ||
  process.env.EGO_VERIFY_BASE ||
  'http://127.0.0.1:4320/'
).replace(/\/$/, '');
const DEMO_REQUEST = 480;
const EXPECTED = DEMO_REQUEST + 22; // 480 requested + 4 attitude + 12 maneuver + 6 extreme probes

const task = await taskSpace('flight-web mode-count verify');
const page = (await task.pages())[0];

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
await page.waitForFunction(
  () => window.__flightsDebug?.switching === false,
  undefined,
  { timeout: 120_000, polling: 500 },
);
await page.waitForTimeout(1000);
let afterLive = await snapshot();

if (afterLive.mode === 'demo') {
  afterLive = await snapshot();
} else {
  await page.evaluate(() => {
    void window.__flightsDebug.switchTo('demo');
  });
  await page.waitForFunction(
    () => {
      const stats = window.__flights?.getStats?.();
      return (
        window.__flightsDebug?.switching === false &&
        stats?.mode === 'demo' &&
        stats.count === 502
      );
    },
    undefined,
    { timeout: 120_000, polling: 500 },
  );
  await page.waitForTimeout(1000);
}

const after = await snapshot();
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
    { url: BASE, expected: EXPECTED, before, afterLive, after, passed },
    null,
    2,
  ),
);
await task.finish({ keep: [] }).catch(() => {});
process.exit(passed ? 0 : 1);
