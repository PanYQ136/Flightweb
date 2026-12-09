/**
 * UI dock 视觉证据：截一张带命令坞的页面（demo 选中一架有资产的飞机）。
 * 用法：node scripts/shot-dock.mjs
 */
import puppeteer from 'puppeteer-core';
import { resolveChromeExecutable } from './chrome-exec.mjs';
const { executablePath: EXEC } = resolveChromeExecutable();
const b = await puppeteer.launch({
  executablePath: EXEC,
  headless: true,
  args: [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--use-gl=angle',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
  ],
});
const p = await b.newPage();
await p.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 });
await p.goto('http://127.0.0.1:4320/?verify=1&demo=1', {
  waitUntil: 'domcontentloaded',
  timeout: 120000,
});
await p.waitForFunction(
  () =>
    Number(
      document.querySelector('#flight-status [data-field="count"]')
        ?.textContent || 0,
    ) > 0,
  { timeout: 240000, polling: 500 },
);
await p.click('#cd-btn-search');
await p.type('#cd-search-input', 'FIN');
await new Promise((r) => setTimeout(r, 800));
await p.screenshot({ path: '_logs/shot-dock.png' });
console.log('saved _logs/shot-dock.png');
await b.close();
