/**
 * Check the compact layout at the narrow portrait and wide low-height
 * landscape viewports used by the mobile report.
 * Usage: node scripts/verify-layout.mjs [base-url]
 */
import { resolveChromeExecutable } from './chrome-exec.mjs';
import { createRequire } from 'node:module';

const projectRoot = new URL('..', import.meta.url);
const require = createRequire(new URL('package.json', projectRoot));
const puppeteer = require('puppeteer-core');
const { executablePath: EXEC } = resolveChromeExecutable();
const BASE = (process.argv[2] || 'http://127.0.0.1:4314/').replace(/\/$/, '');

const CASES = [
  { name: 'narrow-portrait', width: 320, height: 568, maxStatusShare: 0.45 },
  { name: 'phone-390', width: 390, height: 844, maxStatusShare: 0.4 },
  { name: 'wide-landscape', width: 812, height: 375, maxStatusShare: 0.5 },
];

const browser = await puppeteer.launch({
  executablePath: EXEC,
  headless: 'shell',
  args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader'],
});

const results = [];
for (const item of CASES) {
  const page = await browser.newPage();
  await page.setViewport({
    width: item.width,
    height: item.height,
    deviceScaleFactor: 1,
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
    { timeout: 120_000, polling: 500 },
  );

  const result = await page.evaluate(() => {
    const status = document.querySelector('#flight-status');
    const chip = document.querySelector('#source-chip');
    const banner = document.querySelector('#fallback-banner');
    const statusRect = status.getBoundingClientRect();
    const chipRect = chip.getBoundingClientRect();

    banner.hidden = false;
    // P3-7：用真实词表里最长的德语文案（含长 reason），覆盖多语言溢出，
    // 不再用自造短中文串假通过。
    banner.textContent =
      'Live-Daten nicht verfügbar (Zeitüberschreitung der Upstream-Anfrage, HTTP 504) · klicken, um zur Offline-Demo zu wechseln';
    const bannerRect = banner.getBoundingClientRect();
    banner.hidden = true;

    const overlap =
      statusRect.left < bannerRect.right &&
      statusRect.right > bannerRect.left &&
      statusRect.top < bannerRect.bottom &&
      statusRect.bottom > bannerRect.top;

    // R2：打开源菜单量它的真实矩形——必须在视口内，且不得宽于屏幕。
    chip.click();
    const menu = document.querySelector('#source-menu');
    const menuRect = menu && !menu.hidden ? menu.getBoundingClientRect() : null;
    const menuInfo = menuRect
      ? {
          left: Math.round(menuRect.left),
          top: Math.round(menuRect.top),
          right: Math.round(menuRect.right),
          bottom: Math.round(menuRect.bottom),
          width: Math.round(menuRect.width),
          height: Math.round(menuRect.height),
          scrollable: menu.scrollHeight > menu.clientHeight + 1,
        }
      : null;
    if (menu && !menu.hidden) chip.click();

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
      menu: menuInfo,
    };
  });

  const menuOk =
    result.menu != null &&
    result.menu.left >= 0 &&
    result.menu.right <= result.viewport.width &&
    result.menu.top >= 0 &&
    result.menu.bottom <= result.viewport.height &&
    result.menu.width <= result.viewport.width - 16;

  const passed =
    result.status.left >= 0 &&
    result.status.right <= result.viewport.width &&
    result.status.top > 0 &&
    result.status.bottom <= result.viewport.height &&
    result.status.height < result.viewport.height * item.maxStatusShare &&
    result.chip.height >= 44 &&
    result.banner.width <= result.viewport.width - 32 &&
    result.banner.height >= 44 &&
    !result.overlap &&
    menuOk;
  results.push({ name: item.name, ...result, passed });
  await page.close();
}

await browser.close();

const passed = results.every((item) => item.passed);
console.log(JSON.stringify({ url: BASE, cases: results, passed }, null, 2));
if (!passed) process.exitCode = 1;
