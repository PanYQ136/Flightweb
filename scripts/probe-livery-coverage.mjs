/**
 * 涂装覆盖缺口定位探针（additive；不改运行时代码、不改任何验收判据）。
 *
 * 从实机页面读取 PEK@8000m 近景下 getModelInventory() 的全量清单，按
 * liveried / no-uv / 机型回退 / manifest 缺口 / 航司未解析 分类，并留存
 * 实机截图供目视核对。用法：node scripts/probe-livery-coverage.mjs [url]
 */
import { resolveChromeExecutable } from './chrome-exec.mjs';
import { createRequire } from 'node:module';
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const projectRoot = new URL('..', import.meta.url);
const require = createRequire(new URL('package.json', projectRoot));
const puppeteer = require('puppeteer-core');
const { executablePath: EXEC } = resolveChromeExecutable();
const BASE = (
  process.argv.slice(2).find((a) => /^https?:/.test(a)) ||
  'http://127.0.0.1:4325/'
).replace(/\/$/, '');
const OUT = new URL('_logs/', projectRoot);
mkdirSync(OUT, { recursive: true });

const { LIVERY_MANIFEST } = await import(
  new URL('src/domain/liveryManifest.js', projectRoot).href
);
// 只读复刻禁改名单，用于分类统计，不参与任何运行时路由。
const NO_UV = new Set(['ask21', 'atr72', 'mq9', 'b787', 'b747']);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
await page.setViewport({ width: 1280, height: 800 });
const assetErrors = [];
page.on('response', (r) => {
  if (r.status() >= 400) assetErrors.push(`${r.status()} ${r.url()}`);
});
const entry = new URL(BASE);
entry.searchParams.set('verify', '1');
await page.goto(entry.toString(), { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.__flights?.getStats?.().count > 0, {
  timeout: 90_000,
  polling: 500,
});
await page.evaluate(() => {
  const v = window.__viewer;
  v.camera.setView({
    destination: window.Cesium.Cartesian3.fromDegrees(116.5975, 40.0799, 8000),
    orientation: { heading: 0, pitch: -Math.PI / 2, roll: 0 },
  });
});
const t0 = Date.now();
let inventory = [];
while (Date.now() - t0 < 90_000) {
  inventory = await page.evaluate(
    () => window.__flights?.getModelInventory?.() ?? [],
  );
  if (inventory.length > 0) break;
  await sleep(2000);
}
await sleep(8000);
inventory = await page.evaluate(
  () => window.__flights?.getModelInventory?.() ?? [],
);
await page.screenshot({
  path: fileURLToPath(new URL('livery-coverage-pek.png', OUT)),
});

const rows = inventory.map((r) => {
  const family = r.modelKey;
  const manifest = Array.isArray(LIVERY_MANIFEST[family])
    ? LIVERY_MANIFEST[family].map((a) => String(a).toUpperCase())
    : [];
  const url = String(r.url || '');
  const lmatch = /^\/models\/liveries\/([^/]+)\/([A-Za-z0-9]+)\.glb$/.exec(url);
  let reason = 'airline-unresolved-or-missing';
  if (r.liveried) reason = 'liveried';
  else if (NO_UV.has(family)) reason = 'no-uv-family';
  else if (!r.exact) reason = 'inexact-fallback';
  else if (manifest.length === 0) reason = 'family-no-manifest';
  return {
    icao24: r.icao24,
    callSign: r.callSign,
    modelKey: family,
    exact: r.exact,
    noUv: r.noUv,
    liveried: r.liveried,
    url,
    manifestCount: manifest.length,
    manifestUrl: lmatch
      ? `/models/liveries/${lmatch[1]}/${lmatch[2]}.glb`
      : null,
    reason,
  };
});
const count = (key) =>
  rows.reduce((acc, r) => {
    acc[String(r[key])] = (acc[String(r[key])] || 0) + 1;
    return acc;
  }, {});
const report = {
  generatedAt: new Date().toISOString(),
  base: BASE,
  spot: { name: 'PEK', lon: 116.5975, lat: 40.0799, height: 8000 },
  waitedMs: Date.now() - t0,
  total: rows.length,
  byReason: count('reason'),
  byFamily: count('modelKey'),
  byExact: count('exact'),
  assetErrors: assetErrors.slice(0, 40),
  rows,
};
writeFileSync(
  new URL('livery-coverage.json', OUT),
  JSON.stringify(report, null, 2),
);
console.log(
  JSON.stringify(
    {
      total: report.total,
      byReason: report.byReason,
      byFamily: report.byFamily,
      byExact: report.byExact,
      assetErrors: report.assetErrors.slice(0, 8),
    },
    null,
    2,
  ),
);
await browser.close();
