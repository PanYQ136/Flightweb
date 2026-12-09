/**
 * R8/T7 同视角截图证据（chrome 通道）。
 * 用法：node scripts/verify-shots.mjs [url]
 * 产物：_logs/shot-low.png / shot-band.png / shot-topdown.png + _logs/shots.json
 */
import { resolveChromeExecutable } from './chrome-exec.mjs';
import { createRequire } from 'node:module';
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runShots } from './shots-core.mjs';

const projectRoot = new URL('..', import.meta.url);
const require = createRequire(new URL('package.json', projectRoot));
const puppeteer = require('puppeteer-core');
const { executablePath: EXEC, source: EXEC_SOURCE } = resolveChromeExecutable();
const BASE = (
  process.argv.slice(2).find((a) => /^https?:/.test(a)) ||
  'http://127.0.0.1:4320/'
).replace(/\/$/, '');
const OUT = new URL('_logs/', projectRoot);
mkdirSync(OUT, { recursive: true });

const log = (stage) =>
  console.error(`[shots] ${stage} @${new Date().toISOString()}`);
let browser;
let report;
try {
  log(`launch exec=${EXEC_SOURCE}`);
  browser = await puppeteer.launch({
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
  log('newPage');
  await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 });
  log('viewport');
  await page.goto(`${BASE}/?verify=1&gpu=high`, {
    waitUntil: 'domcontentloaded',
    timeout: 120_000,
  });
  log('goto done');
  report = await runShots({
    base: BASE,
    evaluate: (fn) => page.evaluate(fn),
    screenshot: (opts) => page.screenshot(opts),
    outDir: fileURLToPath(OUT),
  });
  report.executable = { path: EXEC, source: EXEC_SOURCE };
} catch (e) {
  report = {
    generatedAt: new Date().toISOString(),
    base: BASE,
    ok: false,
    fatal: String(e?.stack || e),
  };
} finally {
  if (browser) await browser.close().catch(() => null);
}

writeFileSync(new URL('shots.json', OUT), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
process.exitCode = report.ok ? 0 : 1;
