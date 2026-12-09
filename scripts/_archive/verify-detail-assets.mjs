/**
 * 详情卡资产补全验收探针（additive，不改任何既有门禁/判据）。
 *
 * 验证三件事：
 *  1. 选中 demo 目标后，详情卡 logo（/assets/logos/*.png）能 200 加载；
 *  2. 照片候选链最终命中真实资产（naturalWidth > 1，非占位、非 404）；
 *  3. 无 JS 异常（资源 404 与 JS 异常分离——设计内候选 404 不算功能缺陷）。
 *
 * 用法：node scripts/verify-detail-assets.mjs [http://127.0.0.1:4320/]
 * 产出：_logs/detail-assets.json，ok=true 表示资产链路健康。
 */
import puppeteer from 'puppeteer-core';
import { writeFileSync } from 'node:fs';
import { resolveChromeExecutable } from './chrome-exec.mjs';

const BASE = (
  process.argv.find((a) => /^https?:/.test(a)) || 'http://127.0.0.1:4320/'
).replace(/\/$/, '');
const URL0 = `${BASE}/?verify=1&demo=1`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const { executablePath: EXEC } = resolveChromeExecutable();
const browser = await puppeteer.launch({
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
const report = {
  base: BASE,
  at: new Date().toISOString(),
  checks: {},
  fail: [],
};
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 });
  const errors = [];
  const badResponses = [];
  page.on('pageerror', (e) => errors.push(String(e.message)));
  page.on('response', (r) => {
    if (r.status() >= 400) badResponses.push(r.status() + ' ' + r.url());
  });
  await page.goto(URL0, { waitUntil: 'domcontentloaded', timeout: 120_000 });
  await page.waitForFunction(
    () =>
      Number(
        document.querySelector('#flight-status [data-field="count"]')
          ?.textContent || 0,
      ) > 0,
    { timeout: 240_000, polling: 500 },
  );

  // 选中一架有 logo 的目标（用 findByQuery 找一个真实存在的航班）。
  const target = await page.evaluate(() => {
    const layer = window.__flights || window.__flightsLayer;
    const v = window.__viewer;
    const near =
      layer?.getNearby?.(v.camera.positionWC, 50_000_000, 50, {
        includeHidden: true,
      }) || [];
    const t = near.find((n) => n.callsign) || near[0];
    if (!t) return null;
    layer.trackById(t.icao24, { origin: 'user' });
    return { icao24: t.icao24, callsign: t.callsign || null };
  });
  report.checks.haveTarget = !!target;
  if (target) {
    await sleep(8000); // 等详情卡 logo/照片加载与回退链走完（多级回退较慢）
    const assets = await page.evaluate(() => {
      const logo = document.querySelector(
        '.fd-logo, [data-f="logo"], #fd-logo',
      );
      const photo = document.querySelector(
        '.fd-photo, [data-f="photo"], #fd-photo',
      );
      const img = document.querySelector('#flight-detail img');
      const allImgs = [...document.querySelectorAll('#flight-detail img')];
      return {
        logo: allImgs
          .filter((i) => /logos/.test(i.getAttribute('src') || ''))
          .map((i) => ({
            src: i.getAttribute('src'),
            loaded: i.complete && i.naturalWidth > 1,
            w: i.naturalWidth,
          })),
        photos: allImgs
          .filter((i) =>
            /planespotters\.net|api\/photo|plnspttrs\.net|\/photos\//i.test(
              i.getAttribute('src') || '',
            ),
          )
          .map((i) => ({
            src: i.getAttribute('src'),
            loaded: i.complete && i.naturalWidth > 1,
            w: i.naturalWidth,
          })),
        logoEl: !!logo,
        photoEl: !!photo,
        imgEl: !!img,
      };
    });
    report.checks.assets = assets;
    report.checks.logoLoaded = assets.logo.some((x) => x.loaded);
    report.checks.photoLoaded = assets.photos.some((x) => x.loaded);
  }

  // 资源 404 与 JS 异常分离（协议第7条）：照片改为 planespotters 远端单源，
  // 无图/加载失败走 CSS 占位，不再有本地候选链的"过程性 404"。
  // 远端 API/图床的 4xx 与 favicon 不算本地功能缺陷，单独记录；
  // 真正异常 = 本地资源 404（logo 挂载、dist、未知路径）或 JS 异常。
  const REMOTE_PHOTO = /planespotters\.net|plnspttrs\.net|api\/photo/i;
  const realBad = badResponses.filter(
    (b) => !/favicon/i.test(b) && !REMOTE_PHOTO.test(b),
  );
  report.checks.badResponses = badResponses;
  report.checks.realBadResponses = realBad;
  report.checks.consoleErrors = errors;
  report.ok =
    report.checks.haveTarget &&
    report.checks.logoLoaded === true &&
    report.checks.photoLoaded === true &&
    realBad.length === 0 &&
    errors.length === 0;
  if (!report.checks.haveTarget) report.fail.push('no-target');
  if (!report.checks.logoLoaded) report.fail.push('logo-not-loaded');
  if (!report.checks.photoLoaded) report.fail.push('photo-not-loaded');
  if (realBad.length) report.fail.push('unexpected-404');
  if (errors.length) report.fail.push('js-error');
} catch (e) {
  report.ok = false;
  report.fail.push('exception');
  report.error = String(e?.stack || e);
} finally {
  await browser.close();
}
writeFileSync('_logs/detail-assets.json', JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
process.exit(report.ok ? 0 : 1);
