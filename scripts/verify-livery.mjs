/**
 * R3 涂装边界验收（chrome 通道，含涂装 404 注入）。
 * 用法：node scripts/verify-livery.mjs [url]
 */
import { resolveChromeExecutable } from './chrome-exec.mjs';
import { createRequire } from 'node:module';
import { writeFileSync, mkdirSync } from 'node:fs';
import { runLiveryVerify, ERROR_COUNTER } from './livery-core.mjs';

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
await page.evaluateOnNewDocument(ERROR_COUNTER);
await page.goto(`${BASE}/?verify=1`, { waitUntil: 'domcontentloaded' });
// 注入 handler 具名：恢复时先摘监听再关拦截，避免在途请求 finalize 时
// 对已关闭的拦截面调 continue() 抛 "Request Interception is not enabled"。
const livery404Handler = (req) => {
  if (/\/assets\/liveries\/|\/models\/liveries\//.test(req.url()))
    req.respond({ status: 404, contentType: 'text/plain', body: 'gone' });
  else req.continue();
};
const report = await runLiveryVerify({
  base: BASE,
  evaluate: (fn) => page.evaluate(fn),
  interceptLivery: async () => {
    await page.setRequestInterception(true);
    page.on('request', livery404Handler);
  },
  restoreNetwork: async () => {
    page.off('request', livery404Handler);
    await page.setRequestInterception(false);
  },
});
await browser.close();
writeFileSync(new URL('livery.json', OUT), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
process.exitCode = report.ok ? 0 : 1;
