/**
 * commandDock 两个缺陷修复的定向探针（不改任何既有门禁/判据）。
 *
 *  缺陷1（回放竞态）：startReplay 在 await history.load() 让出事件循环期间
 *    replaying 未置位，快速双击会并发两次 startReplay → 双 rAF 链共用 rafId。
 *    修复：同步锁 replayStarting，第一个同步语句置位、覆盖 await 窗口。
 *  缺陷2（picked 陈旧）：renderResults 空查询/无匹配分支没清 picked，
 *    输入变为无匹配后按 Enter 会跟随旧飞机。
 *    修复：renderResults 开头清 picked。
 *
 * 用法：node scripts/probe-dock-race.mjs [http://127.0.0.1:4320/]
 * 产出：_logs/probe-dock-race.json，ok=true 表示两个修复均生效。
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
  page.on('pageerror', (e) => errors.push(String(e.message)));
  await page.goto(URL0, { waitUntil: 'domcontentloaded', timeout: 120_000 });
  await page.waitForFunction(
    () =>
      Number(
        document.querySelector('#flight-status [data-field="count"]')
          ?.textContent || 0,
      ) > 0,
    { timeout: 240_000, polling: 500 },
  );

  /* ── 缺陷2：picked 陈旧 ─────────────────────────────────────── */
  // 用 getNearby 拿一个真实呼号，确保先命中，再把它改成无匹配串。
  const hit = await page.evaluate(() => {
    const layer = window.__flights || window.__flightsLayer;
    const v = window.__viewer;
    const near =
      layer?.getNearby?.(v.camera.positionWC, 50_000_000, 50, {
        includeHidden: true,
      }) || [];
    const target = near.find((n) => n.callsign) || near[0];
    if (!target) return null;
    const h = layer.findByQuery(target.callsign || target.icao24);
    return h ? { icao24: h.icao24, callsign: h.callsign } : null;
  });
  report.checks.haveTarget = !!hit;
  if (hit) {
    const query = hit.callsign || hit.icao24;
    // 先输入命中串 → picked 被设；再追加一个不可能匹配的尾巴 → 走无匹配分支。
    await page.click('#cd-btn-search');
    await page.type('#cd-search-input', query);
    await sleep(400);
    const matched = await page.evaluate(
      () => !!document.querySelector('#command-dock .cd-result'),
    );
    await page.type('#cd-search-input', '__ZZZ_NO_MATCH__');
    await sleep(400);
    const state = await page.evaluate(() => ({
      noResult: !!document.querySelector('#command-dock .cd-noresult'),
      trackedBefore: window.__flights?.getTrackedSubject?.()?.id || null,
    }));
    await page.keyboard.press('Enter');
    await sleep(600);
    const trackedAfter = await page.evaluate(
      () => window.__flights?.getTrackedSubject?.()?.id || null,
    );
    // 修复生效判据：无匹配提示出现，且按 Enter 后 tracked 没变成旧命中目标。
    report.checks.pickedStale = {
      matched,
      noResult: state.noResult,
      trackedBefore: state.trackedBefore,
      trackedAfter,
      staleFollowHappened:
        matched && state.noResult && trackedAfter === hit.icao24,
      passed: !(matched && state.noResult && trackedAfter === hit.icao24),
    };
    await page.evaluate(() => {
      const i = document.getElementById('cd-search-input');
      if (i) i.value = '';
    });
    await page.keyboard.press('Escape');
  }

  /* ── 缺陷1：回放双击竞态 ─────────────────────────────────────── */
  // 选一架飞机。boot 零请求保证初始 series 未命中，回放必走 await load。
  const target = await page.evaluate(() => {
    const layer = window.__flights || window.__flightsLayer;
    const v = window.__viewer;
    const near =
      layer?.getNearby?.(v.camera.positionWC, 50_000_000, 50, {
        includeHidden: true,
      }) || [];
    const t = near.find((n) => n.icao24) || near[0];
    if (!t) return null;
    layer.trackById(t.icao24, { origin: 'user' });
    return { icao24: t.icao24 };
  });
  report.checks.haveReplayTarget = !!target;
  if (target) {
    // hook window.fetch：统计 history.load 触发的 /api/flights/track/local 请求。
    // 修复前：双击在 await 窗口内并发两次 startReplay → 2 次请求；
    // 修复后：同步锁挡住第二次 → 恰好 1 次请求。
    await page.evaluate(() => {
      window.__trackReqCount = 0;
      const origFetch = window.fetch.bind(window);
      window.fetch = (input, init) => {
        const u =
          typeof input === 'string' ? input : input?.url || String(input);
        if (u.includes('/api/flights/track/local')) window.__trackReqCount += 1;
        return origFetch(input, init);
      };
    });
    // 关键：同步连点两次，第二次落在第一次的 await 窗口内。
    await page.evaluate(() => {
      const b = document.getElementById('cd-btn-replay');
      b.click();
      b.click();
    });
    await sleep(2500);
    const race = await page.evaluate(() => ({
      trackReqCount: window.__trackReqCount || 0,
      btnLabel: document.getElementById('cd-btn-replay')?.textContent,
    }));
    // 修复生效判据：恰好 1 次请求（无并发重复 load）。
    report.checks.replayRace = {
      ...race,
      passed: race.trackReqCount === 1,
    };
    // 清理：停止回放，避免残留 rAF 影响后续。
    if (race.btnLabel === '■') {
      await page.click('#cd-btn-replay');
      await sleep(200);
    }
  }

  const ASSET_404 = /Failed to load resource.*404/i;
  report.checks.consoleErrors = errors.filter(
    (e) => !/favicon/i.test(e) && !ASSET_404.test(e),
  );
  report.ok =
    report.checks.haveTarget &&
    report.checks.pickedStale?.passed === true &&
    report.checks.haveReplayTarget &&
    report.checks.replayRace?.passed === true &&
    report.checks.consoleErrors.length === 0;
  for (const [k, v] of Object.entries(report.checks)) {
    if (v === false) report.fail.push(k);
  }
  if (report.checks.pickedStale?.passed === false)
    report.fail.push('pickedStale');
  if (report.checks.replayRace?.passed === false)
    report.fail.push('replayRace');
} catch (e) {
  report.ok = false;
  report.fail.push('exception');
  report.error = String(e?.stack || e);
} finally {
  await browser.close();
}
writeFileSync('_logs/probe-dock-race.json', JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
process.exit(report.ok ? 0 : 1);
