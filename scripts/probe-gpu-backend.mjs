/**
 * 只读探针：确认实机（非 headless 真窗口）Chrome 的 WebGL 后端是真 GPU 还是软件光栅。
 * 不改运行时代码、不改判据；只读取页面上下文并落 _logs/gpu-backend-probe.json。
 *
 * 用法：node scripts/probe-gpu-backend.mjs [url]
 */
import { createRequire } from 'node:module';
import { writeFileSync, mkdirSync } from 'node:fs';
import { resolveChromeExecutable } from './chrome-exec.mjs';

const require = createRequire(import.meta.url);
const puppeteer = require('puppeteer-core');
const EXEC = resolveChromeExecutable().executablePath;
const BASE = (
  process.argv.find((a) => /^https?:/.test(a)) || 'http://127.0.0.1:4325/'
).replace(/\/$/, '');
// 脚本在 scripts/ 下，证据统一落项目根 _logs/（与其余门禁一致）。
const OUT = new URL('../_logs/', import.meta.url);
mkdirSync(OUT, { recursive: true });

const variants = [
  { name: 'default', args: [] },
  {
    name: 'force-d3d11',
    args: ['--use-angle=d3d11', '--ignore-gpu-blocklist'],
  },
];

const results = [];
for (const variant of variants) {
  const browser = await puppeteer.launch({
    executablePath: EXEC,
    headless: false,
    args: [
      '--no-sandbox',
      '--window-size=1280,720',
      '--disable-features=CalculateNativeWinOcclusion',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      ...variant.args,
    ],
  });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 720 });
    await page.goto(`${BASE}/?demo=1&verify=1`, {
      waitUntil: 'domcontentloaded',
      timeout: 90_000,
    });
    await page.waitForFunction(() => window.__renderGpuLabel !== undefined, {
      timeout: 120_000,
      polling: 500,
    });
    const sample = await page.evaluate(() => {
      const canvas = window.__viewer?.scene?.canvas;
      const gl =
        window.__viewer?.scene?.context?._gl ||
        window.__viewer?.scene?.context?._originalGL ||
        canvas?.getContext('webgl2') ||
        canvas?.getContext('webgl');
      const dbg = gl?.getExtension?.('WEBGL_debug_renderer_info');
      return {
        label: window.__renderGpuLabel,
        badge:
          document.querySelector('#gpu-label')?.textContent?.trim() ?? null,
        unmaskedRenderer: dbg
          ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)
          : null,
        plainRenderer: gl?.getParameter?.(gl.RENDERER) ?? null,
        powerPreference: gl?.getContextAttributes?.().powerPreference ?? null,
        isSoftware: /swiftshader|llvmpipe|software|basic render/i.test(
          dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : '',
        ),
      };
    });
    results.push({ variant: variant.name, args: variant.args, ...sample });
  } finally {
    await browser.close();
  }
}

const report = { generatedAt: new Date().toISOString(), url: BASE, results };
writeFileSync(
  new URL('gpu-backend-probe.json', OUT),
  JSON.stringify(report, null, 2),
);
console.log(JSON.stringify(report, null, 2));
