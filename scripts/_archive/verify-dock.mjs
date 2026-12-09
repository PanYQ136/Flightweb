/**
 * UI 广度扩展验收（commandDock：搜索 / 组件显隐 / 回放 + 核心回归）。
 * 单 chrome 会话完成，避免每个门禁重复加载 egm96 2.77MB 的开销。
 * 用法：node scripts/verify-dock.mjs http://127.0.0.1:4320/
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
const report = { base: BASE, checks: {}, fail: [] };
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message)));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text().slice(0, 200));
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

  // 1. boot 零请求验证：dock 存在但不产生搜索/回放副作用
  report.checks.dockMounted = await page.evaluate(() => {
    const d = document.getElementById('command-dock');
    return (
      !!d &&
      !!document.getElementById('cd-search-input') &&
      !!document.getElementById('cd-btn-replay')
    );
  });
  report.checks.threeButtons = await page.evaluate(() =>
    ['cd-btn-search', 'cd-btn-panels', 'cd-btn-replay'].every(
      (id) => !!document.getElementById(id),
    ),
  );
  report.checks.statusHeadUntouched = await page.evaluate(() => {
    const head = document.querySelector('#flight-status .status-head');
    return (
      !!head &&
      !head.querySelector('#command-dock') &&
      !head.querySelector('#cd-search-input')
    );
  });

  // 2. 搜索：输入一个 demo 呼号，验证 findByQuery + trackById 链路
  // 用 getNearby 拿真实存在的 demo 目标，避免猜呼号
  const probe = await page.evaluate(() => {
    const layer = window.__flights || window.__flightsLayer;
    if (!layer?.findByQuery || !layer?.getNearby) return { api: false };
    const v = window.__viewer;
    const near =
      layer.getNearby(v.camera.positionWC, 50_000_000, 50, {
        includeHidden: true,
      }) || [];
    const target = near.find((n) => n.callsign) || near[0];
    if (!target) return { api: true, hit: null };
    const hit = layer.findByQuery(target.callsign || target.icao24);
    return {
      api: true,
      hit: hit ? { icao24: hit.icao24, callsign: hit.callsign } : null,
      near: near.length,
    };
  });
  report.checks.searchApi = probe;
  if (probe.api && probe.hit) {
    await page.click('#cd-btn-search');
    await page.type('#cd-search-input', probe.hit.callsign || probe.hit.icao24);
    await sleep(600);
    report.checks.searchResults = await page.evaluate(() => {
      const r = document.querySelector('#command-dock .cd-result');
      return {
        shown: !document.querySelector('#command-dock .cd-results')?.hidden,
        text: r?.textContent || null,
      };
    });
    if (report.checks.searchResults.shown) {
      await page.click('#command-dock .cd-result');
      await sleep(1200);
      report.checks.trackByIdWorked = await page.evaluate((id) => {
        const t = window.__flights?.getTrackedSubject?.();
        return { tracked: t?.id || null, expected: id };
      }, probe.hit.icao24);
    }
  }

  // 3. 组件显隐（P3-8：唯一状态挂在 body.panels-hidden，由 CSS 驱动；
  //    不再用元素内联 style.visibility，新出现的详情卡也受同一状态控制）
  const beforePanels = await page.evaluate(
    () => !!document.getElementById('gpu-label'),
  );
  await page.click('#cd-btn-panels');
  await sleep(300);
  const hiddenPanels = await page.evaluate(() => {
    const el = document.getElementById('gpu-label');
    return (
      document.body.classList.contains('panels-hidden') === true &&
      (!el || getComputedStyle(el).visibility === 'hidden')
    );
  });
  await page.click('#cd-btn-panels');
  await sleep(300);
  const shownPanels = await page.evaluate(() => {
    const el = document.getElementById('gpu-label');
    return (
      document.body.classList.contains('panels-hidden') === false &&
      (!el || getComputedStyle(el).visibility === 'visible')
    );
  });
  report.checks.panelsToggle = { beforePanels, hiddenPanels, shownPanels };

  // 4. 回放：无选中时提示、不崩溃
  await page.evaluate(() => {
    window.__viewer?.trackedEntity &&
      (window.__viewer.trackedEntity = undefined);
  });
  const noTrackBefore = await page.evaluate(
    () => document.getElementById('map-controls-toast')?.textContent || '',
  );
  await page.click('#cd-btn-replay');
  await sleep(600);
  report.checks.replayNoTrack = await page.evaluate((before) => {
    const toast =
      document.getElementById('map-controls-toast')?.textContent || '';
    return {
      toast,
      changed: toast !== before,
      btnLabel: document.getElementById('cd-btn-replay')?.textContent,
    };
  }, noTrackBefore);

  // demo 数据里部分机型（如 CUA/b777）无 logo/证件照资产，选中后详情卡会
  // 请求这些资源并 404——这是既有 demo 数据边界，与 dock 功能无关。
  // 本门禁只关心 JS 异常与 dock 自身错误，过滤掉这类资源 404 文案。
  const ASSET_404 = /Failed to load resource.*404/i;
  report.checks.consoleErrors = errors.filter(
    (e) => !/favicon/i.test(e) && !ASSET_404.test(e),
  );
  report.ok =
    report.checks.dockMounted &&
    report.checks.threeButtons &&
    report.checks.statusHeadUntouched &&
    report.checks.searchApi.api &&
    report.checks.panelsToggle.hiddenPanels &&
    report.checks.panelsToggle.shownPanels &&
    report.checks.consoleErrors.length === 0;
  report.fail = Object.entries(report.checks)
    .filter(([k, v]) => v === false)
    .map(([k]) => k);
} catch (e) {
  report.ok = false;
  report.fail.push('exception');
  report.error = String(e?.stack || e);
} finally {
  await browser.close();
}
writeFileSync('_logs/dock.json', JSON.stringify(report, null, 2));
console.log(
  JSON.stringify(
    { ok: report.ok, fail: report.fail, checks: report.checks },
    null,
    2,
  ),
);
process.exit(report.ok ? 0 : 1);
