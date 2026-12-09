import { resolveChromeExecutable } from './chrome-exec.mjs';
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
const require = createRequire(new URL('package.json', import.meta.url));
const puppeteer = require('puppeteer-core');
const { executablePath: EXEC } = resolveChromeExecutable();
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
await page.setViewport({ width: 1280, height: 800 });
const errs = [];
const net = [];
page.on('pageerror', (e) => errs.push(String(e.message)));
page.on('requestfailed', (r) => {
  const u = r.url();
  if (/metar|open-meteo|rainviewer|nhc/.test(u))
    net.push(u.slice(0, 80) + ' ' + r.failure()?.errorText);
});
await page.goto('http://127.0.0.1:4301/?verify=1&demo=10', {
  waitUntil: 'domcontentloaded',
});
await new Promise((r) => setTimeout(r, 5000));
const base = await page.evaluate(() => ({
  mapControlsBtns: document.querySelectorAll('#map-controls button').length,
  dockBtns: [...document.querySelectorAll('#command-dock .cd-btn')].map(
    (b) => b.id,
  ),
  mapTools: document.querySelectorAll('#map-tools button').length,
  dockExtras: document.querySelectorAll('#dock-extras button').length,
  weatherBtns: document.querySelectorAll('#weather-suite button').length,
  weatherHidden: document.getElementById('weather-suite')?.hidden,
  airportHidden: document.getElementById('airport-detail')?.hidden,
  api: typeof globalThis.__variflight,
}));
// 点天气开关面板
await page.click('#dx-weather');
await new Promise((r) => setTimeout(r, 300));
const weatherShown = await page.evaluate(
  () => !document.getElementById('weather-suite')?.hidden,
);
// 打开机场详情（ZBAA）
await page.evaluate(() => globalThis.__variflight?.airport('ZBAA'));
await new Promise((r) => setTimeout(r, 1500));
const airport = await page.evaluate(() => ({
  hidden: document.getElementById('airport-detail')?.hidden,
  title: document.querySelector('#airport-detail .ad-head strong')?.textContent,
  rows: document.querySelectorAll('#airport-detail .ad-row').length,
  text: document
    .querySelector('#airport-detail .ad-body')
    ?.innerText?.slice(0, 300),
}));
// 测距按钮
await page.click('#mt-measure');
await new Promise((r) => setTimeout(r, 200));
const measure = await page.evaluate(() =>
  document.getElementById('mt-measure')?.getAttribute('aria-pressed'),
);
await page.screenshot({ path: '_logs/r14-suite.png' });
const report = {
  base,
  weatherShown,
  airport,
  measure,
  errs: errs.slice(0, 8),
  net: net.slice(0, 8),
};
writeFileSync('_logs/r14-probe.json', JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
await browser.close();
