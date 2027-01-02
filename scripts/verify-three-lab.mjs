/**
 * FlightWeb × three.js「3D 实验室」六场景浏览器验收 + 六视口布局审查。
 *
 * 用法：
 *   node scripts/verify-three-lab.mjs [baseUrl] [--keep]
 *
 * 前置：`SKIP_PUBLIC=1 npx vite build` 后用 `node server.mjs` 启动本地服务
 * （默认 http://127.0.0.1:4325，?demo=1&verify=1 仅回环生效）。
 *
 * 覆盖：
 *   1) 1440×900 真实点击 #mt-three 打开面板，逐一点击六个 tab：
 *      机场 LIVE ground + METAR 风向、航迹垂直放大 3×/1× 与游标、天气 DEMO
 *      云顶/风矢量/风切变与图层开关、姿态 reported/track 投影公式、粒子
 *      freezeAt(2s/5s)=320/800、展厅模型/姿态写入/measure/导出 16:9 与 4:5。
 *   2) 六视口（含 402×874 安全区 top62/bottom34、320×568、812×375）
 *      逐 tab 检查面板在视口/安全区内、无横向溢出、stage 高度与关闭按钮可达。
 *   3) 每个场景截图 + sharp 非空检查；报告写 `_logs/three-lab-verify.json`。
 *      成功默认删除截图；失败或传 `--keep` 时保留 `_logs/three-lab-verify/`。
 */
import { resolveChromeExecutable } from './chrome-exec.mjs';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = new URL('..', import.meta.url);
const projectDir = fileURLToPath(projectRoot);
const require = createRequire(new URL('package.json', projectRoot));
const puppeteer = require('puppeteer-core');
const sharp = require('sharp');
const { executablePath: EXEC } = resolveChromeExecutable();

const args = process.argv.slice(2);
const KEEP = args.includes('--keep');
const baseArg = args.find((a) => /^https?:/.test(a));
const BASE = (baseArg || 'http://127.0.0.1:4325').replace(/\/+$/, '');
const SHOTS_DIR = path.join(projectDir, '_logs', 'three-lab-verify');
const REPORT_PATH = path.join(projectDir, '_logs', 'three-lab-verify.json');
if (existsSync(SHOTS_DIR)) rmSync(SHOTS_DIR, { recursive: true, force: true });
mkdirSync(SHOTS_DIR, { recursive: true });

const checks = [];
const failures = [];
function check(name, pass, detail) {
  const ok = Boolean(pass);
  checks.push({ name, ok, detail: detail === undefined ? null : detail });
  if (!ok) failures.push({ name, detail: detail ?? null });
}
const close = (a, b, eps) => Math.abs(Number(a) - Number(b)) <= eps;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function newTrackedPage(
  browser,
  { width, height, safeArea, minimal = true },
) {
  const page = await browser.newPage();
  await page.setViewport({ width, height, deviceScaleFactor: 1 });
  if (safeArea) {
    const client = await page.createCDPSession();
    await client.send('Emulation.setSafeAreaInsetsOverride', {
      insets: safeArea,
    });
  }
  if (minimal) {
    await page.evaluateOnNewDocument(() => {
      document.addEventListener('DOMContentLoaded', () => {
        const style = document.createElement('style');
        style.textContent =
          '*,*::before,*::after{transition-duration:0s!important;transition-delay:0s!important;animation-duration:0s!important;animation-delay:0s!important}';
        document.head.appendChild(style);
      });
    });
  }
  const errors = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${String(err)}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console: ${msg.text()}`);
  });
  return { page, errors };
}

async function loadApp(page) {
  await page.goto(`${BASE}/?demo=1&verify=1`, {
    waitUntil: 'domcontentloaded',
    timeout: 120000,
  });
  await page.waitForFunction(
    () =>
      typeof window.__threeLab?.open === 'function' &&
      Boolean(document.querySelector('#mt-three')),
    { timeout: 120000, polling: 300 },
  );
}

async function waitForFn(page, fn, timeout = 30000, arg) {
  try {
    await page.waitForFunction(fn, { timeout, polling: 200 }, arg);
    return true;
  } catch {
    return false;
  }
}

async function openLab(page) {
  await page.evaluate(() => document.querySelector('#mt-three').click());
  const opened = await waitForFn(
    page,
    () =>
      Boolean(document.querySelector('#three-lab-panel')) &&
      !document.querySelector('#three-lab-panel').hidden &&
      window.__threeLab.scene === 'airport',
    15000,
  );
  if (!opened) return false;
  return waitSceneReady(page, 'airport');
}

async function clickTab(page, id) {
  const exists = await page.evaluate((tabId) => {
    const btn = document.querySelector(`#tl-tab-${tabId}`);
    if (!btn) return false;
    btn.click();
    return true;
  }, id);
  if (!exists) return false;
  const switched = await waitForFn(
    page,
    (sceneId) =>
      window.__threeLab.scene === sceneId &&
      window.__threeLab.status === 'ready',
    30000,
    id,
  );
  if (!switched) return false;
  return waitSceneReady(page, id);
}

async function waitSceneReady(page, id) {
  if (id === 'airport') {
    await waitForFn(
      page,
      () => window.__threeLab.getStats?.()?.state === 'ready',
      30000,
    );
  } else if (id === 'gallery') {
    await waitForFn(
      page,
      () => {
        const s = window.__threeLab.getStats?.();
        return s?.state === 'ready' && Boolean(s.summary) && Boolean(s.preset);
      },
      45000,
    );
  } else {
    await waitForFn(
      page,
      () => window.__threeLab.getStats?.()?.state === 'ready',
      20000,
    );
  }
  await sleep(450);
  const stats = await page.evaluate(() => window.__threeLab.getStats?.());
  return Boolean(stats && stats.state === 'ready');
}

async function stageShot(page, name) {
  const rect = await page.evaluate(() => {
    const r = document
      .querySelector('#three-lab-stage')
      ?.getBoundingClientRect();
    return r ? { x: r.x, y: r.y, width: r.width, height: r.height } : null;
  });
  const fullPath = path.join(SHOTS_DIR, `${name}.png`);
  await page.screenshot({ path: fullPath });
  if (!rect || rect.width < 20 || rect.height < 20) {
    return { nonBlank: false, stdevMax: 0, meanMax: 0, rect };
  }
  const clip = {
    x: Math.max(0, Math.floor(rect.x)),
    y: Math.max(0, Math.floor(rect.y)),
    width: Math.max(1, Math.floor(rect.width)),
    height: Math.max(1, Math.floor(rect.height)),
  };
  const buf = await page.screenshot({ clip });
  const stats = await sharp(buf).stats();
  const rgb = stats.channels.slice(0, 3);
  const stdevMax = Math.max(...rgb.map((c) => c.stdev));
  const meanMax = Math.max(...rgb.map((c) => c.mean));
  return {
    nonBlank: stdevMax > 4 && meanMax > 2,
    stdevMax,
    meanMax,
    rect,
  };
}

async function measureLayout(page) {
  return page.evaluate(() => {
    const panel = document.querySelector('#three-lab-panel');
    const pr = panel.getBoundingClientRect();
    const closeBtn = document.querySelector('#three-lab-close');
    const cr = closeBtn.getBoundingClientRect();
    const tabs = panel.querySelector('.tl-tabs');
    const body = panel.querySelector('.tl-body');
    const br = body.getBoundingClientRect();
    const stageWrap = document
      .querySelector('#three-lab-stage')
      .parentElement.getBoundingClientRect();
    const controls = document.querySelector('#three-lab-controls');
    const overflowEls = [];
    for (const el of panel.querySelectorAll('*')) {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      const cs = getComputedStyle(el);
      if (cs.position === 'absolute' || cs.position === 'fixed') continue;
      if (el.closest('.tl-att-hud') || el.closest('.tl-tabs')) continue;
      if (r.right > window.innerWidth + 1 || r.left < -1) {
        overflowEls.push({
          tag: el.tagName,
          id: el.id,
          cls: String(el.className || '').slice(0, 40),
          left: Math.round(r.left),
          right: Math.round(r.right),
        });
        if (overflowEls.length >= 5) break;
      }
    }
    return {
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      scrollWidth: document.documentElement.scrollWidth,
      panel: {
        left: pr.left,
        top: pr.top,
        right: pr.right,
        bottom: pr.bottom,
        width: pr.width,
        height: pr.height,
      },
      close: {
        left: cr.left,
        top: cr.top,
        right: cr.right,
        bottom: cr.bottom,
        width: cr.width,
        height: cr.height,
      },
      stage: { width: stageWrap.width, height: stageWrap.height },
      body: {
        width: br.width,
        height: br.height,
        scrollWidth: body.scrollWidth,
        clientWidth: body.clientWidth,
        scrollHeight: body.scrollHeight,
        clientHeight: body.clientHeight,
      },
      tabsScrollWidth: tabs.scrollWidth,
      tabsClientWidth: tabs.clientWidth,
      tabsOverflowX: getComputedStyle(tabs).overflowX,
      controlsChildren: controls ? controls.children.length : 0,
      overflowEls,
    };
  });
}

async function runDesktopScenarios(browser) {
  const { page, errors } = await newTrackedPage(browser, {
    width: 1440,
    height: 900,
    minimal: true,
  });
  const shots = {};
  try {
    await loadApp(page);
    const opened = await openLab(page);
    check('desktop: 点击 #mt-three 打开 3D 实验室且机场舞台就绪', opened);
    if (!opened) return { shots, errors };

    // ── 1. 机场局部 3D ──────────────────────────────────────────
    const airport = await page.evaluate(() => ({
      stats: window.__threeLab.getStats(),
      badge: document.querySelector('#three-lab-badge')?.textContent || '',
      info: document.querySelector('#three-lab-info')?.textContent || '',
      debugState: window.__threeLab.getState(),
      hudHidden: (() => {
        const ids = [
          'flight-status',
          'map-controls',
          'map-tools',
          'gpu-badge',
          'weather-suite',
          'flight-detail',
          'command-dock',
        ];
        return ids.every((id) => {
          const el = document.getElementById(id);
          if (!el) return true;
          return getComputedStyle(el).visibility === 'hidden';
        });
      })(),
      canvasCount: document.querySelectorAll('#three-lab-stage canvas').length,
    }));
    check(
      'airport: 真实接口或显式 DEMO 数据就绪且跑道 > 0',
      airport.stats?.state === 'ready' &&
        airport.stats.runways > 0 &&
        (airport.stats.source === 'live' || airport.stats.source === 'demo'),
      {
        runways: airport.stats?.runways,
        pavements: airport.stats?.pavements,
        source: airport.stats?.source,
        badge: airport.badge,
      },
    );
    check(
      'airport: 数据来源徽标可见（LIVE 或 DEMO 标注）',
      /LIVE|DEMO/.test(airport.badge),
      airport.badge,
    );
    if (airport.stats?.wind) {
      const w = airport.stats.wind;
      const expectedTo = (w.fromDeg + 180) % 360;
      const maxLen = Math.max(100, airport.stats.radiusM * 0.55);
      check(
        'airport: 风向箭头 = 来向+180° 且长度在 6%–25% 区间',
        close(w.toDeg, expectedTo, 0.01) &&
          w.lengthM >= 0.06 * maxLen - 0.5 &&
          w.lengthM <= 0.25 * maxLen + 0.5,
        { fromDeg: w.fromDeg, toDeg: w.toDeg, lengthM: w.lengthM, maxLen },
      );
    } else {
      check('airport: 无风数据时未伪造风向箭头', airport.stats?.wind === null);
    }
    check(
      'airport: 面板打开时 HUD 全部隐藏且仅 1 个 canvas',
      airport.hudHidden && airport.canvasCount === 1,
      { hudHidden: airport.hudHidden, canvasCount: airport.canvasCount },
    );
    check(
      'airport: WebGL 已绘制（calls/triangles > 0）',
      airport.stats?.host?.calls > 0 && airport.stats?.host?.triangles > 0,
      airport.stats?.host,
    );
    shots.airport = await stageShot(page, 'airport-zbga');
    check('airport: 截图舞台画面非空', shots.airport.nonBlank, shots.airport);

    // 切换 ZSSS 验证面板选择器/加载链路；再切回 ZBAA 供后续复用。
    await page.evaluate(() => window.__threeLab.loadAirport('ZSSS'));
    const zsssReady = await waitForFn(
      page,
      () =>
        window.__threeLab.getState()?.airport?.icao === 'ZSSS' &&
        window.__threeLab.getStats?.()?.state === 'ready',
      30000,
    );
    const zsss = await page.evaluate(() => ({
      stats: window.__threeLab.getStats(),
      badge: document.querySelector('#three-lab-badge')?.textContent || '',
    }));
    check(
      'airport: 切换 ZSSS 成功并刷新数据来源',
      zsssReady && zsss.stats?.runways > 0 && /LIVE|DEMO/.test(zsss.badge),
      {
        runways: zsss.stats?.runways,
        source: zsss.stats?.source,
        badge: zsss.badge,
      },
    );

    // ── 2. 航迹 3D ──────────────────────────────────────────────
    const trackReady = await clickTab(page, 'track');
    check('track: tab 切换并舞台就绪', trackReady);
    const track = await page.evaluate(() => {
      const api = window.__threeLab;
      api.setVerticalScale(3);
      const a = api.getStats();
      api.setVerticalScale(1);
      const b = api.getStats();
      api.setVerticalScale(3);
      api.setCursor(1700000000);
      const c0 = api.getStats().cursor;
      api.setCursor(1700000350);
      const cMid = api.getStats().cursor;
      api.setCursor(1700000700);
      const cEnd = api.getStats().cursor;
      api.setCursor(1700000350);
      return { a, b, c0, cMid, cEnd };
    });
    const ratio = track.a.displayHeightM / track.b.displayHeightM;
    check(
      'track: 垂直放大 V=3 与 V=1 高度比 = 3±0.05',
      close(ratio, 3, 0.05) && track.a.displayHeightM > 0,
      { h3: track.a.displayHeightM, h1: track.b.displayHeightM, ratio },
    );
    check(
      'track: DEMO 进近轨迹阶段包含下降与平飞',
      track.a.phases?.descent > 0 && track.a.phases?.level >= 4,
      track.a.phases,
    );
    check(
      'track: 游标支持起点/中点/终点插值',
      track.c0?.index === 0 &&
        track.cEnd?.index === track.a.rawPointCount - 1 &&
        track.cMid?.index > 0 &&
        track.cMid?.index < track.a.rawPointCount - 1 &&
        close(track.cMid?.t, 1700000350, 0.01),
      {
        start: track.c0?.index,
        mid: track.cMid?.index,
        end: track.cEnd?.index,
        midT: track.cMid?.t,
      },
    );
    check(
      'track: DEMO 徽标与 canvas 绘制正常',
      /DEMO/.test(
        await page.$eval('#three-lab-badge', (el) => el.textContent),
      ) && track.a.host?.calls > 0,
      track.a.host,
    );
    shots.track = await stageShot(page, 'track-v3-mid');
    check('track: 截图舞台画面非空', shots.track.nonBlank, shots.track);

    // ── 3. 天气 3D ──────────────────────────────────────────────
    const weatherReady = await clickTab(page, 'weather');
    check('weather: tab 切换并舞台就绪', weatherReady);
    const weather = await page.evaluate(() => {
      const api = window.__threeLab;
      const base = api.getStats();
      const off = api.setLayers({ cloud: false, wind: false, shear: true });
      const on = api.setLayers({ cloud: true, wind: true, shear: true });
      return { base, off, on };
    });
    check(
      'weather: 始终为 DEMO 参数化且徽标可见',
      weather.base?.demo === true &&
        /DEMO/.test(
          await page.$eval('#three-lab-badge', (el) => el.textContent),
        ),
      { demo: weather.base?.demo },
    );
    check(
      'weather: 云团 520 / 风矢量 36 / 三层风切变 / 云顶 ≤16km',
      weather.base?.puffCount === 520 &&
        weather.base?.windCount === 36 &&
        weather.base?.shear?.layers?.length === 3 &&
        weather.base?.maxCloudTopKm > 0 &&
        weather.base?.maxCloudTopKm <= 16,
      {
        puffCount: weather.base?.puffCount,
        windCount: weather.base?.windCount,
        maxCloudTopKm: weather.base?.maxCloudTopKm,
        layers: weather.base?.shear?.layers?.map((l) => l.id),
      },
    );
    const card = weather.base?.cardinal || [];
    const nWind = card.find((c) => c.name === 'N');
    const eWind = card.find((c) => c.name === 'E');
    check(
      'weather: 北半球风矢量逆时针（N 向西、E 向北）',
      nWind &&
        eWind &&
        nWind.east < 0 &&
        Math.abs(nWind.north) < 1e-6 &&
        eWind.north > 0 &&
        Math.abs(eWind.east) < 1e-6,
      { nWind, eWind },
    );
    check(
      'weather: 图层开关生效（cloud/wind off → on）',
      weather.off?.layers?.cloud === false &&
        weather.off?.layers?.wind === false &&
        weather.on?.layers?.cloud === true &&
        weather.on?.layers?.wind === true,
      { off: weather.off?.layers, on: weather.on?.layers },
    );
    check(
      'weather: 深分层风切变已计算',
      weather.base?.shear?.deep?.mpsPerKm > 0 &&
        weather.base?.shear?.deep?.ktPer1000ft > 0,
      weather.base?.shear?.deep,
    );
    shots.weather = await stageShot(page, 'weather-demo');
    check('weather: 截图舞台画面非空', shots.weather.nonBlank, shots.weather);

    // ── 4. 姿态仪表 ────────────────────────────────────────────
    const attitudeReady = await clickTab(page, 'attitude');
    check('attitude: tab 切换并舞台就绪', attitudeReady);
    const attitude = await page.evaluate(() => {
      const api = window.__threeLab;
      api.setAttitude({
        mode: 'reported',
        pitchDeg: 10,
        bankDeg: 0,
        headingDeg: 90,
        vsMps: 0,
      });
      const a = api.getStats();
      api.setAttitude({
        mode: 'reported',
        pitchDeg: 10,
        bankDeg: 30,
        headingDeg: 90,
        vsMps: 0,
      });
      const b = api.getStats();
      api.setAttitude({
        mode: 'track',
        headingDeg: 90,
        gsMps: 70,
        turnRateDegPerSec: 3,
        vsMps: 0,
      });
      const c = api.getStats();
      return { a, b, c };
    });
    const p0 = attitude.a.projection;
    const W = p0.canvasCss.width;
    const H = p0.canvasCss.height;
    const f = H / (2 * Math.tan((35 * Math.PI) / 180 / 2));
    const expectHorizon10 = H / 2 + f * Math.tan((10 * Math.PI) / 180);
    const expectLadderMinus10 = H / 2 + f * Math.tan((20 * Math.PI) / 180);
    check(
      'attitude: reported 投影公式（俯仰 +10°）与像素容差 ±1.5px',
      close(p0.focalPx, f, 0.5) &&
        close(p0.horizonY, expectHorizon10, 1.5) &&
        close(p0.ladder10Y, H / 2, 1.5) &&
        close(p0.ladderMinus10Y, expectLadderMinus10, 1.5),
      {
        focalPx: p0.focalPx,
        expectF: f,
        horizonY: p0.horizonY,
        expectHorizon10,
        ladder10Y: p0.ladder10Y,
        ladderMinus10Y: p0.ladderMinus10Y,
        expectLadderMinus10,
        W,
        H,
      },
    );
    check(
      'attitude: 右坡 30° 时地平线斜率 30°',
      close(attitude.b?.projection?.horizonSlopeDeg, 30, 0.01) &&
        attitude.b?.attitude?.bankDeg === 30,
      {
        slope: attitude.b?.projection?.horizonSlopeDeg,
        bank: attitude.b?.attitude?.bankDeg,
      },
    );
    const estimatedBank =
      (Math.atan((70 * ((3 * Math.PI) / 180)) / 9.80665) * 180) / Math.PI;
    check(
      'attitude: track 模式不伪造俯仰（null）且坡度≈atan(gs·ω/g)',
      attitude.c?.attitude?.mode === 'track' &&
        attitude.c?.attitude?.pitchDeg === null &&
        attitude.c?.attitude?.reported === false &&
        attitude.c?.attitude?.showHorizon === false &&
        close(attitude.c?.attitude?.bankDeg, estimatedBank, 0.01),
      {
        mode: attitude.c?.attitude?.mode,
        pitch: attitude.c?.attitude?.pitchDeg,
        bank: attitude.c?.attitude?.bankDeg,
        estimatedBank,
      },
    );
    shots.attitude = await stageShot(page, 'attitude-track');
    check(
      'attitude: 截图舞台画面非空',
      shots.attitude.nonBlank,
      shots.attitude,
    );
    await page.evaluate(() => {
      window.__threeLab.setAttitude({
        mode: 'reported',
        pitchDeg: 10,
        bankDeg: 30,
        headingDeg: 90,
        vsMps: 0,
      });
    });
    await sleep(250);
    shots.attitudeReported = await stageShot(page, 'attitude-reported');
    check(
      'attitude: reported 截图舞台画面非空',
      shots.attitudeReported.nonBlank,
      shots.attitudeReported,
    );

    // ── 5. 尾迹 / 气流粒子 ──────────────────────────────────────
    const particlesReady = await clickTab(page, 'particles');
    check('particles: tab 切换并舞台就绪', particlesReady);
    await sleep(600);
    const particles = await page.evaluate(() => {
      const api = window.__threeLab;
      const live = api.getStats();
      api.setRunning(false);
      const livePaused = api.getStats();
      const f2 = api.freezeAt(2);
      const s2 = api.getStats();
      const f5 = api.freezeAt(5);
      const s5 = api.getStats();
      return { live, livePaused, f2, s2, f5, s5 };
    });
    check(
      'particles: 实时播放中 active/emitted 递增',
      particles.livePaused?.running === false &&
        particles.live?.emitted > 0 &&
        particles.live?.activeCount > 0,
      {
        liveActive: particles.live?.activeCount,
        liveEmitted: particles.live?.emitted,
        sim: particles.live?.simTimeS,
      },
    );
    check(
      'particles: freezeAt(2s) active=320（±1）',
      Math.abs(particles.s2?.activeCount - 320) <= 1 &&
        particles.s2?.running === false &&
        particles.s2?.emitted === particles.s2?.activeCount,
      {
        active: particles.s2?.activeCount,
        emitted: particles.s2?.emitted,
        sim: particles.s2?.simTimeS,
      },
    );
    check(
      'particles: freezeAt(5s) active=800（±1）',
      Math.abs(particles.s5?.activeCount - 800) <= 1 &&
        particles.s5?.emitted === particles.s5?.activeCount,
      {
        active: particles.s5?.activeCount,
        emitted: particles.s5?.emitted,
        sim: particles.s5?.simTimeS,
      },
    );
    check(
      'particles: 池容量 2048 / 期望值 / 尾迹宽@5s=3.95m / DEMO 标注',
      particles.s5?.capacity === 2048 &&
        particles.s5?.expectedActive?.at2s === 320 &&
        particles.s5?.expectedActive?.at5s === 800 &&
        particles.s5?.expectedActive?.steady === 1920 &&
        close(particles.s5?.widthAt5s, 3.95, 1e-6) &&
        /DEMO/.test(
          await page.$eval('#three-lab-badge', (el) => el.textContent),
        ),
      {
        capacity: particles.s5?.capacity,
        expected: particles.s5?.expectedActive,
        widthAt5s: particles.s5?.widthAt5s,
      },
    );
    shots.particles = await stageShot(page, 'particles-freeze5');
    check(
      'particles: 截图舞台画面非空',
      shots.particles.nonBlank,
      shots.particles,
    );

    // ── 6. 展厅（FSLTL 底模/涂装、测指标、回归出图） ───────────
    const galleryReady = await clickTab(page, 'gallery');
    check('gallery: tab 切换并 FSLTL 预设加载就绪', galleryReady);
    const gallery = await page.evaluate(async () => {
      const api = window.__threeLab;
      const loaded = api.getStats();
      const presetRes = await api.setPreset('b738-ces');
      const loadedB = api.getStats();
      const back = await api.setPreset('a320-cca');
      api.setPose({ gear: 0.5, flaps: 0.8 });
      const measure = await api.measure();
      const wide = await api.exportImage('wide');
      const tall = await api.exportImage('tall');
      return {
        loaded,
        presetRes,
        loadedB,
        back,
        pose: api.getStats().pose,
        measure,
        wide,
        tall,
        finalStats: api.getStats(),
      };
    });
    check(
      'gallery: A320 国航预设加载（FSLTL 底模 + 图集，无回退）',
      gallery.loaded?.summary?.meshCount > 0 &&
        gallery.loaded?.fallbackUsed === false &&
        gallery.loaded?.preset?.id === 'a320-cca' &&
        gallery.loaded?.pose?.applied > 0,
      {
        preset: gallery.loaded?.preset?.id,
        meshCount: gallery.loaded?.summary?.meshCount,
        triangles: gallery.loaded?.summary?.triangles,
        retarget: gallery.loaded?.summary?.retarget,
        pose: gallery.loaded?.pose,
        fallbackUsed: gallery.loaded?.fallbackUsed,
      },
    );
    check(
      'gallery: 切换 B738 东航预设成功并保留姿态通道',
      gallery.loadedB?.preset?.id === 'b738-ces' &&
        gallery.loadedB?.summary?.meshCount > 0 &&
        gallery.loadedB?.pose?.applied > 0,
      {
        preset: gallery.loadedB?.preset?.id,
        meshCount: gallery.loadedB?.summary?.meshCount,
        pose: gallery.loadedB?.pose,
      },
    );
    check(
      'gallery: 姿态滑杆 gear=0.5/flaps=0.8 已写入',
      close(gallery.pose?.gear, 0.5, 0.001) &&
        close(gallery.pose?.flaps, 0.8, 0.001) &&
        gallery.pose?.applied > 0,
      gallery.pose,
    );
    const m = gallery.measure;
    check(
      'gallery: measure(640×360) 阈值全部通过',
      m?.ok === true &&
        m.coverage >= 0.02 &&
        m.coverage <= 0.65 &&
        m.centroidOffsetPct <= 12 &&
        m.luminanceStd >= 8 &&
        m.colors >= 20 &&
        m.marginMinPct >= 2,
      m && {
        ok: m.ok,
        coverage: m.coverage,
        centroidOffsetPct: m.centroidOffsetPct,
        luminanceStd: m.luminanceStd,
        colors: m.colors,
        marginMinPct: m.marginMinPct,
        failures: m.failures,
      },
    );
    check(
      'gallery: 导出 16:9 1200×675 成功且指标通过',
      gallery.wide?.width === 1200 &&
        gallery.wide?.height === 675 &&
        gallery.wide?.bytes > 10000 &&
        gallery.wide?.ok === true,
      gallery.wide && {
        width: gallery.wide.width,
        height: gallery.wide.height,
        bytes: gallery.wide.bytes,
        ok: gallery.wide.ok,
        dHash: gallery.wide.dHash,
        failures: gallery.wide.failures,
        coverage: gallery.wide.metrics?.coverage,
      },
    );
    check(
      'gallery: 导出 4:5 1080×1350 成功且指标通过',
      gallery.tall?.width === 1080 &&
        gallery.tall?.height === 1350 &&
        gallery.tall?.bytes > 10000 &&
        gallery.tall?.ok === true,
      gallery.tall && {
        width: gallery.tall.width,
        height: gallery.tall.height,
        bytes: gallery.tall.bytes,
        ok: gallery.tall.ok,
        dHash: gallery.tall.dHash,
        failures: gallery.tall.failures,
        coverage: gallery.tall.metrics?.coverage,
      },
    );
    shots.gallery = await stageShot(page, 'gallery-a320-cca');
    check('gallery: 截图舞台画面非空', shots.gallery.nonBlank, shots.gallery);

    // 关闭面板并确认 stage 释放 / HUD 恢复。
    await page.evaluate(() => window.__threeLab.close());
    await waitForFn(
      page,
      () =>
        document.querySelector('#three-lab-panel').hidden === true &&
        document.querySelectorAll('#three-lab-stage canvas').length === 0,
      5000,
    );
    const closed = await page.evaluate(() => ({
      panelHidden: document.querySelector('#three-lab-panel').hidden,
      canvases: document.querySelectorAll('#three-lab-stage canvas').length,
      mtVisible: (() => {
        const el = document.querySelector('#map-tools');
        return el ? getComputedStyle(el).visibility !== 'hidden' : false;
      })(),
    }));
    check(
      'close: 关闭面板后释放 canvas 并恢复 HUD',
      closed.panelHidden && closed.canvases === 0 && closed.mtVisible,
      closed,
    );
  } catch (error) {
    check('desktop 场景执行', false, String(error?.stack || error));
  } finally {
    await page.close().catch(() => {});
  }
  return { shots, errors };
}

const LAYOUT_VIEWS = [
  {
    name: 'desktop-1440x900',
    width: 1440,
    height: 900,
    tabs: ['airport', 'track'],
  },
  { name: 'laptop-1280x800', width: 1280, height: 800, tabs: ['airport'] },
  {
    name: 'landscape-812x375',
    width: 812,
    height: 375,
    tabs: ['airport', 'track', 'attitude'],
  },
  {
    name: 'iphone17pro-402x874-safe',
    width: 402,
    height: 874,
    safeArea: { top: 62, bottom: 34, left: 0, right: 0 },
    tabs: ['airport', 'track', 'weather', 'attitude', 'particles', 'gallery'],
  },
  { name: 'phone-390x844', width: 390, height: 844, tabs: ['airport'] },
  {
    name: 'small-320x568',
    width: 320,
    height: 568,
    tabs: ['airport', 'track', 'weather', 'attitude', 'particles', 'gallery'],
  },
];

async function runLayoutView(browser, view) {
  const { page, errors } = await newTrackedPage(browser, {
    width: view.width,
    height: view.height,
    safeArea: view.safeArea,
    minimal: false,
  });
  const tabs = {};
  try {
    await loadApp(page);
    const btn = await page.evaluate(() => {
      const el = document.querySelector('#mt-three');
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    });
    check(
      `${view.name}: #mt-three 在视口内可点`,
      btn.w >= 24 &&
        btn.h >= 24 &&
        btn.x >= -0.5 &&
        btn.y >= -0.5 &&
        btn.x + btn.w <= view.width + 0.5 &&
        btn.y + btn.h <= view.height + 0.5,
      btn,
    );
    const opened = await openLab(page);
    check(`${view.name}: 面板打开且机场就绪`, opened);
    if (!opened) return;
    for (const id of view.tabs) {
      if (id !== 'airport') {
        const ready = await clickTab(page, id);
        check(`${view.name} ${id}: 场景就绪`, ready);
        if (!ready) continue;
      }
      const layout = await measureLayout(page);
      tabs[id] = layout;
      const safeTop = view.safeArea?.top || 0;
      const safeBottom = view.safeArea?.bottom || 0;
      check(
        `${view.name} ${id}: scrollWidth<=innerWidth`,
        layout.scrollWidth <= layout.innerWidth,
        { scrollWidth: layout.scrollWidth, innerWidth: layout.innerWidth },
      );
      check(
        `${view.name} ${id}: 面板在视口与安全区内`,
        layout.panel.left >= -1 &&
          layout.panel.right <= layout.innerWidth + 1 &&
          layout.panel.top >= safeTop - 0.5 &&
          layout.panel.bottom <= layout.innerHeight - safeBottom + 0.5 &&
          layout.panel.height >= 200,
        {
          panel: layout.panel,
          safeTop,
          safeBottom,
          innerWidth: layout.innerWidth,
          innerHeight: layout.innerHeight,
        },
      );
      check(
        `${view.name} ${id}: 关闭按钮在面板内且 ≥32px`,
        layout.close.width >= 32 &&
          layout.close.height >= 32 &&
          layout.close.left >= layout.panel.left - 1 &&
          layout.close.right <= layout.panel.right + 1 &&
          layout.close.top >= layout.panel.top - 1 &&
          layout.close.bottom <= layout.panel.bottom + 1,
        layout.close,
      );
      check(
        `${view.name} ${id}: 舞台高度≥130px 且控件存在`,
        layout.stage.width >= 100 &&
          layout.stage.height >= 130 &&
          layout.controlsChildren > 0 &&
          layout.body.height >= 80,
        {
          stage: layout.stage,
          controlsChildren: layout.controlsChildren,
          body: layout.body,
        },
      );
      check(
        `${view.name} ${id}: 无横向溢出元素且 body 不横向滚动`,
        layout.overflowEls.length === 0 &&
          layout.body.scrollWidth <= layout.body.clientWidth + 1,
        {
          overflowEls: layout.overflowEls,
          bodyScrollWidth: layout.body.scrollWidth,
          bodyClientWidth: layout.body.clientWidth,
        },
      );
      check(
        `${view.name} ${id}: tab 条超宽时仅自身可横向滚动`,
        layout.tabsScrollWidth <= layout.tabsClientWidth + 1 ||
          ['auto', 'scroll'].includes(layout.tabsOverflowX),
        {
          tabsScrollWidth: layout.tabsScrollWidth,
          tabsClientWidth: layout.tabsClientWidth,
          tabsOverflowX: layout.tabsOverflowX,
        },
      );
    }
  } catch (error) {
    check(`${view.name}: 布局审查执行`, false, String(error?.stack || error));
  } finally {
    await page.close().catch(() => {});
  }
  check(`${view.name}: 无页面错误`, errors.length === 0, errors);
  return tabs;
}

const report = {
  ok: false,
  base: BASE,
  generatedAt: new Date().toISOString(),
  shots: {},
  layout: {},
  checks,
  failures,
};
let browser = null;
try {
  browser = await puppeteer.launch({
    executablePath: EXEC,
    headless: true,
    args: [
      '--no-sandbox',
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--disable-dev-shm-usage',
    ],
  });
  const desktop = await runDesktopScenarios(browser);
  report.shots = desktop.shots;
  check(
    'desktop: 无页面/控制台错误',
    desktop.errors.length === 0,
    desktop.errors,
  );
  for (const view of LAYOUT_VIEWS) {
    report.layout[view.name] = await runLayoutView(browser, view);
  }
} catch (error) {
  check('脚本执行', false, String(error?.stack || error));
} finally {
  if (browser) await browser.close().catch(() => {});
}
report.ok = failures.length === 0;
writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));
if (report.ok && !KEEP) {
  rmSync(SHOTS_DIR, { recursive: true, force: true });
}
console.log(
  JSON.stringify(
    {
      ok: report.ok,
      passed: checks.filter((c) => c.ok).length,
      total: checks.length,
      failures,
      shots: report.shots,
      report: REPORT_PATH,
      shotsKept: existsSync(SHOTS_DIR),
    },
    null,
    2,
  ),
);
process.exitCode = report.ok ? 0 : 1;
