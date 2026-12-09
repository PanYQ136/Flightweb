/**
 * R4 视野 3D 化验收（chrome 通道）。用法：node scripts/verify-view3d.mjs [url]
 */
import { resolveChromeExecutable } from './chrome-exec.mjs';
import { createRequire } from 'node:module';
import { writeFileSync, mkdirSync } from 'node:fs';
import { runView3dVerify } from './view3d-core.mjs';

const projectRoot = new URL('..', import.meta.url);
const require = createRequire(new URL('package.json', projectRoot));
const puppeteer = require('puppeteer-core');
const { executablePath: EXEC } = resolveChromeExecutable();
const BASE = (
  process.argv.slice(2).find((a) => /^https?:/.test(a)) ||
  'http://127.0.0.1:4320/'
).replace(/\/$/, '');
const OUT = new URL('_logs/', projectRoot);
mkdirSync(OUT, { recursive: true });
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
// ?gpu=medium 钉住分档（A9 口径）：swiftshader 下自动降档会把预算压到 low，
// 验收要测的是 medium 的 150 上限与近者优先，不是降档本身。
await page.goto(`${BASE}/?verify=1&gpu=medium`, {
  waitUntil: 'domcontentloaded',
});
const report = await runView3dVerify({
  base: BASE,
  evaluate: (fn) => page.evaluate(fn),
  tier: 'medium',
});
await browser.close();
writeFileSync(new URL('view3d.json', OUT), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
process.exitCode = report.ok ? 0 : 1;
