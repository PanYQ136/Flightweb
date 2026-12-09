/**
 * R11 GPU 型号显示验收（chrome 通道）。
 * swiftshader 无真实型号 → 期望降级文案；另跑一轮禁扩展页验证降级路径无异常。
 * 用法：node scripts/verify-gpu-label.mjs [url]
 */
import { resolveChromeExecutable } from './chrome-exec.mjs';
import { createRequire } from 'node:module';
import { writeFileSync, mkdirSync } from 'node:fs';
import { runGpuLabelVerify } from './gpu-label-core.mjs';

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
const DISABLE_EXT = `(() => {
  for (const C of [window.WebGLRenderingContext, window.WebGL2RenderingContext]) {
    if (!C) continue;
    const orig = C.prototype.getExtension;
    C.prototype.getExtension = function (n) {
      if (n === 'WEBGL_debug_renderer_info') return null;
      return orig.call(this, n);
    };
  }
})()`;
const reports = {};
for (const mode of ['swiftshader', 'noext']) {
  const page = await browser.newPage();
  if (mode === 'noext') await page.evaluateOnNewDocument(DISABLE_EXT);
  await page.goto(`${BASE}/?verify=1`, { waitUntil: 'domcontentloaded' });
  reports[mode] = await runGpuLabelVerify({
    base: BASE,
    evaluate: (fn) => page.evaluate(fn),
    expectFallback: true,
  });
  await page.close();
}
await browser.close();
const ok = reports.swiftshader.ok && reports.noext.ok;
writeFileSync(
  new URL('gpu-label.json', OUT),
  JSON.stringify({ ok, ...reports }, null, 2),
);
console.log(JSON.stringify({ ok, ...reports }, null, 2));
process.exitCode = ok ? 0 : 1;
