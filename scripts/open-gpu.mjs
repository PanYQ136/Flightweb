/**
 * 真 GPU 实机启动器：用真窗口 Chrome（不带 SwiftShader 参数）打开航班页，
 * 自检 WebGL 后端是否为真 GPU；软件光栅则明确报警并以非零码退出。
 *
 * 背景：门禁/内置浏览器用 --use-angle=swiftshader（CPU 软光栅）跑稳定性，
 * 那是验收环境，不是给人看的实机。本脚本给人看的那一版，强制真 GPU。
 *
 * 用法：node scripts/open-gpu.mjs [url]
 *   url 默认 http://127.0.0.1:4325/，需先 npm run start 起服务。
 * 窗口关闭后脚本自动结束。
 */
import { createRequire } from 'node:module';
import { resolveChromeExecutable } from './chrome-exec.mjs';

const require = createRequire(import.meta.url);
const puppeteer = require('puppeteer-core');
const { executablePath: EXEC, source: exeSource } = resolveChromeExecutable();
const BASE = (
  process.argv.find((a) => /^https?:/.test(a)) || 'http://127.0.0.1:4325/'
).replace(/\/$/, '');

const browser = await puppeteer.launch({
  executablePath: EXEC,
  headless: false,
  args: [
    '--no-sandbox',
    '--window-size=1600,900',
    '--ignore-gpu-blocklist',
    '--enable-gpu-rasterization',
    // D3D11/GL 后端在本机都会被 Windows 分给 Intel UHD；只有 ANGLE Vulkan
    // 会让 WebGL 落到 RTX 3060。powerPreference 不改（禁改常量）。
    '--use-angle=vulkan',
    '--enable-features=Vulkan',
    '--disable-features=CalculateNativeWinOcclusion',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
  ],
});

try {
  const page = (await browser.pages())[0] || (await browser.newPage());
  await page.setViewport({ width: 1600, height: 900 });
  await page.goto(`${BASE}/?demo=1`, {
    waitUntil: 'domcontentloaded',
    timeout: 90_000,
  });
  await page.waitForFunction(() => window.__renderGpuLabel !== undefined, {
    timeout: 120_000,
    polling: 500,
  });

  const gpu = await page.evaluate(() => {
    // 原始 renderer 走 Cesium 已持有的 context（重复 getContext 可能取不到）。
    const canvas = window.__viewer?.scene?.canvas;
    const gl =
      window.__viewer?.scene?.context?._gl ||
      window.__viewer?.scene?.context?._originalGL ||
      canvas?.getContext?.('webgl2') ||
      canvas?.getContext?.('webgl');
    const dbg = gl?.getExtension?.('WEBGL_debug_renderer_info');
    return {
      renderer: dbg
        ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)
        : (gl?.getParameter?.(gl.RENDERER) ?? null),
      label: window.__renderGpuLabel,
      badge: document.querySelector('#gpu-label')?.textContent?.trim() ?? null,
    };
  });
  // 判据与 R11 徽标同源：软件光栅/通用串会被 cleanGpuRenderer 判成 null，
  // 所以 label 非空即真 GPU；renderer 仅作展示补充。
  const isSoftware = !gpu.label;

  console.log('browser_exe:', EXEC, `(${exeSource})`);
  console.log('renderer   :', gpu.renderer);
  console.log('gpu_label  :', gpu.label);
  console.log('badge      :', gpu.badge);
  if (isSoftware) {
    console.error(
      'ABORT: 当前 WebGL 后端是软件光栅（或不可读），不满足真 GPU 渲染要求。',
    );
    process.exitCode = 1;
    await browser.close();
  } else {
    console.log('OK: 真 GPU 渲染已启用，浏览器窗口保持打开，关闭窗口即结束。');
    await new Promise((resolve) => browser.on('disconnected', resolve));
  }
} catch (err) {
  console.error('ERROR:', String(err));
  process.exitCode = 1;
  await browser.close();
}
