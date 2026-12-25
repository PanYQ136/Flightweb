/**
 * ego(lite) layout acceptance: narrow portrait + wide low-height landscape.
 * Run through `ego-browser nodejs`, not plain node.
 *
 * Usage: ego-browser nodejs < scripts/verify-layout-ego.mjs [base-url]
 * Base URL can also be set with the EGO_VERIFY_BASE env var in the harness
 * process; the default is the Vite dev server.
 */
const BASE = (
  globalThis.__EGO_PARAMS?.[0] ||
  (typeof process !== 'undefined' && process.argv?.[2]) ||
  (typeof process !== 'undefined' && process.env?.EGO_VERIFY_BASE) ||
  'http://127.0.0.1:4320/'
).replace(/\/$/, '');

const CASES = [
  { name: 'narrow-portrait', width: 320, height: 568, maxStatusShare: 0.45 },
  { name: 'wide-landscape', width: 812, height: 375, maxStatusShare: 0.5 },
];

const task = await taskSpace('flight-web layout verify');
const page = await task.newPage();

const results = [];
for (const item of CASES) {
  await page.cdp('Emulation.setDeviceMetricsOverride', {
    width: item.width,
    height: item.height,
    deviceScaleFactor: 1,
    mobile: false,
    screenWidth: item.width,
    screenHeight: item.height,
  });
  await page.goto(`${BASE}/?demo=1&verify=1`, {
    waitUntil: 'domcontentloaded',
    timeout: 60_000,
  });
  await page.waitForFunction(
    () =>
      Number(
        document.querySelector('#flight-status [data-field="count"]')
          ?.textContent || 0,
      ) > 0,
    undefined,
    { timeout: 120_000, polling: 500 },
  );

  const result = await page.evaluate(() => {
    const status = document.querySelector('#flight-status');
    const chip = document.querySelector('#source-chip');
    const banner = document.querySelector('#fallback-banner');
    const statusRect = status.getBoundingClientRect();
    const chipRect = chip.getBoundingClientRect();

    banner.hidden = false;
    banner.textContent =
      'Live-Daten nicht verfügbar (Zeitüberschreitung der Upstream-Anfrage, HTTP 504) · klicken, um zur Offline-Demo zu wechseln';
    const bannerRect = banner.getBoundingClientRect();
    banner.hidden = true;

    const overlap =
      statusRect.left < bannerRect.right &&
      statusRect.right > bannerRect.left &&
      statusRect.top < bannerRect.bottom &&
      statusRect.bottom > bannerRect.top;

    return {
      viewport: { width: innerWidth, height: innerHeight },
      status: {
        top: Math.round(statusRect.top),
        right: Math.round(statusRect.right),
        bottom: Math.round(statusRect.bottom),
        left: Math.round(statusRect.left),
        width: Math.round(statusRect.width),
        height: Math.round(statusRect.height),
      },
      chip: {
        width: Math.round(chipRect.width),
        height: Math.round(chipRect.height),
      },
      banner: {
        top: Math.round(bannerRect.top),
        bottom: Math.round(bannerRect.bottom),
        width: Math.round(bannerRect.width),
        height: Math.round(bannerRect.height),
      },
      overlap,
    };
  });

  const passed =
    result.status.left >= 0 &&
    result.status.right <= result.viewport.width &&
    result.status.top > 0 &&
    result.status.bottom <= result.viewport.height &&
    result.status.height < result.viewport.height * item.maxStatusShare &&
    result.chip.height >= 44 &&
    result.banner.width <= result.viewport.width - 32 &&
    result.banner.height >= 44 &&
    !result.overlap;
  results.push({ name: item.name, ...result, passed });
  console.log(`${item.name}: ${passed ? 'PASS' : 'FAIL'}`);
  if (!passed) console.log(JSON.stringify(result, null, 2));
}

const passed = results.every((item) => item.passed);
console.log(JSON.stringify({ url: BASE, cases: results, passed }, null, 2));
await task.finish({ keep: [] }).catch(() => {});
process.exit(passed ? 0 : 1);
