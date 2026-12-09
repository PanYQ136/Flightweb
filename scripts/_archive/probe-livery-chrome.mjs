import { resolveChromeExecutable } from './chrome-exec.mjs';
import { createRequire } from 'node:module';
const require = createRequire(new URL('../package.json', import.meta.url));
const puppeteer = require('puppeteer-core');
const { executablePath: EXEC } = resolveChromeExecutable();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await puppeteer.launch({
  executablePath: EXEC,
  headless: 'new',
  args: ['--no-sandbox', '--use-gl=swiftshader', '--enable-unsafe-swiftshader'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1600, height: 900 });
const errs = [];
page.on(
  'console',
  (m) => m.type() === 'error' && errs.push(m.text().slice(0, 160)),
);
await page.goto('http://127.0.0.1:4312/?demo=1&verify=1', {
  waitUntil: 'domcontentloaded',
});
await page.waitForFunction(() => window.__flights?.getStats?.().count === 320, {
  timeout: 90000,
  polling: 500,
});
await page.evaluate(() => {
  window.__viewer.camera.setView({
    destination: Cesium.Cartesian3.fromDegrees(116.5975, 40.0799, 8000),
    orientation: { heading: 0, pitch: -1.5707, roll: 0 },
  });
});
await sleep(16000);
const out = await page.evaluate(() => {
  const inv = window.__flights?.getModelInventory?.() ?? [];
  return {
    count: inv.length,
    rows: inv.slice(0, 10).map((m) => ({
      cs: m.callSign,
      key: m.modelKey,
      liveried: m.liveried,
      url: String(m.url || '').slice(-26),
    })),
    diag: (window.__diag?.assetErrors ?? []).slice(0, 6),
  };
});
console.log(JSON.stringify({ ...out, errs: errs.slice(0, 4) }, null, 2));
await browser.close();
