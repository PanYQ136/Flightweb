/**
 * R7 图标统一验收（chrome 通道）。
 * 用法：node scripts/verify-icons.mjs [url]
 */
import { resolveChromeExecutable } from './chrome-exec.mjs';
import { createRequire } from 'node:module';
import { writeFileSync, mkdirSync } from 'node:fs';
import { runIconsVerify } from './icons-core.mjs';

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
await page.goto(`${BASE}/?verify=1&demo=1`, { waitUntil: 'domcontentloaded' });
const report = await runIconsVerify({
  base: BASE,
  evaluate: (fn) => page.evaluate(fn),
});
await browser.close();
writeFileSync(new URL('icons.json', OUT), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
process.exitCode = report.ok ? 0 : 1;
