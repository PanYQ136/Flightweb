/**
 * 真机 GPU 交互演示探针（只读验证，不改运行时）。
 * 真窗口 Vulkan→RTX 3060 渲染，live 模式：GPU 徽标 / 数据源 / 右侧工具 /
 * 天气面板 / 机场详情逐项驱动并截图。证据落 _logs/r16-live-demo.json/png。
 */
import { resolveChromeExecutable } from './chrome-exec.mjs';
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
const require = createRequire(new URL('package.json', import.meta.url));
const puppeteer = require('puppeteer-core');
const { executablePath: EXEC } = resolveChromeExecutable();

const browser = await puppeteer.launch({
  executablePath: EXEC,
  headless: false,
  args: [
    '--no-sandbox',
    '--window-size=1600,900',
    '--ignore-gpu-blocklist',
    '--enable-gpu-rasterization',
    '--use-angle=vulkan',
    '--enable-features=Vulkan',
    '--disable-features=CalculateNativeWinOcclusion',
  ],
});
const page = await browser.newPage();
await page.setViewport({ width: 1600, height: 900 });
await page.goto('http://127.0.0.1:4301/', { waitUntil: 'domcontentloaded' });
await new Promise((r) => setTimeout(r, 20000));

const base = await page.evaluate(() => ({
  gpuBadge: document.getElementById('gpu-label')?.textContent,
  gpuProbe: globalThis.__gpuProbe?.() || null,
  stats: window.__flights?.getStats?.() || null,
  source: document.querySelector('.status-head')?.innerText?.slice(0, 120),
}));

// 测距激活
await page.click('#mt-measure');
await new Promise((r) => setTimeout(r, 400));
const measureOn = await page.evaluate(() =>
  document.getElementById('mt-measure')?.getAttribute('aria-pressed'),
);
await page.click('#mt-measure'); // 关闭测距，避免残留圈
await new Promise((r) => setTimeout(r, 300));

// 天气面板展开（底部 dx-weather）
await page.click('#dx-weather');
await new Promise((r) => setTimeout(r, 500));
const weatherOpen = await page.evaluate(
  () => !document.getElementById('weather-suite')?.hidden,
);

// 机场详情（上海浦东，METAR 有数据）
await page.evaluate(() => globalThis.__variflight?.airport('ZSPD'));
await new Promise((r) => setTimeout(r, 2500));
const airport = await page.evaluate(() => ({
  hidden: document.getElementById('airport-detail')?.hidden,
  title: document.querySelector('#airport-detail .ad-head strong')?.textContent,
  metarRow: [...document.querySelectorAll('#airport-detail .ad-row')]
    .find((r) => /METAR/.test(r.innerText))
    ?.innerText?.slice(0, 120),
  nearbyCount: document.querySelectorAll('#airport-detail .ad-section li')
    ?.length,
}));

await page.screenshot({ path: '_logs/r16-live-demo.png' });

const report = { base, measureOn, weatherOpen, airport };
writeFileSync('_logs/r16-live-demo.json', JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
await browser.close();
