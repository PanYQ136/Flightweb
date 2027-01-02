/**
 * 详情卡 3D 机模集成验收（生产构建 + server.mjs 静态服务）。
 *
 * 用法：node scripts/verify-flight-card-model-ui.mjs [baseUrl]
 * 前置：`SKIP_PUBLIC=1 npx vite build` 后运行 `node server.mjs`（默认 127.0.0.1:4325）。
 *
 * 覆盖：
 *   1) 打开 ?demo=1&verify=1，卡片未打开前不加载 three（无新增 JS chunk）；
 *   2) 投喂合成航班描述符（仅替换 `__flightDetailCard` 的 update 以便压过 pump 的
 *      null 重放）→ 展开卡片 → 点开「3D 机模」块 → 懒加载 viewer chunk + 模型加载成功
 *      （FSLTL official 底模 + 姿态表；canvas 生成、尺寸对齐、状态 loading→ready、只开这一个块）；
 *   3) 换机型（A320 → B738）→ 复用 viewer 重新加载新底模，canvas 仍只有 1 个；
 *   4) 收起/展开卡片不重复加载（幂等 resume）；隐藏/再选航班后切到 CSN/A320；
 *      同一架飞机改投进近/地面 → 姿态联动 gear/flaps 更新且不重载模型；
 *   5) 5 个视口下无横向溢出，卡片/舞台/canvas 尺寸随视口重排（ResizeObserver）。
 * 截图：_logs/flight-card-model-ui-*.jpg（验收通过后可删，失败留档）。
 */
import { resolveChromeExecutable } from './chrome-exec.mjs';
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const projectRoot = new URL('..', import.meta.url);
const require = createRequire(new URL('package.json', projectRoot));
const puppeteer = require('puppeteer-core');
const { executablePath: EXEC } = resolveChromeExecutable();
const BASE = (
  process.argv.slice(2).find((a) => /^https?:/.test(a)) ||
  'http://127.0.0.1:4325'
).replace(/\/$/, '');
const OUT = new URL('_logs/', projectRoot);
mkdirSync(OUT, { recursive: true });
const shotPath = (name) => fileURLToPath(new URL(name, OUT));

const DESCRIPTOR_A = {
  icao24: 'a1b2c3',
  callsign: 'CCA1501',
  typeCode: 'A320',
  registration: 'B-1234',
  airlineIcao: 'CCA',
  altitudeM: 9500,
  velocityMps: 230,
  verticalRateMps: 0.5,
  track: 90,
  latitude: 39.9,
  longitude: 116.6,
  onGround: false,
  squawk: '1200',
  source: 'DEMO',
  sourceMode: 'demo',
  updatedMs: 1_700_000_000_000,
  lastContactAtMs: 1_700_000_000_000,
  route: {
    origin: { iata: 'PEK', icao: 'ZBAA', name: 'Beijing Capital' },
    destination: { iata: 'SHA', icao: 'ZSSS', name: 'Shanghai Hongqiao' },
  },
};
const DESCRIPTOR_B = {
  ...DESCRIPTOR_A,
  icao24: 'b4c5d6',
  callsign: 'CES5101',
  typeCode: 'B738',
  registration: 'B-5678',
  airlineIcao: 'CES',
};
const DESCRIPTOR_A2 = {
  ...DESCRIPTOR_A,
  icao24: 'd7e8f9',
  callsign: 'CSN3101',
  registration: 'B-9012',
  airlineIcao: 'CSN',
};
// 同一架 CSN/A320 的进近低空状态：用于验证 FSLTL 姿态（起落架放下 / 襟翼 30%）
const DESCRIPTOR_A2_APPROACH = {
  ...DESCRIPTOR_A2,
  altitudeM: 300,
  velocityMps: 72,
  verticalRateMps: -4,
};
// 同一架 CSN/A320 的地面状态（起落架放下 / 襟翼 60%）
const DESCRIPTOR_A2_GROUND = {
  ...DESCRIPTOR_A2,
  onGround: true,
  altitudeM: 0,
  velocityMps: 4,
  verticalRateMps: 0,
};

const VIEWPORTS = [
  { name: 'narrow-320', width: 320, height: 568 },
  { name: 'phone-390', width: 390, height: 844 },
  { name: 'landscape-812', width: 812, height: 375 },
  { name: 'desktop-1280', width: 1280, height: 800 },
  { name: 'desktop-1440', width: 1440, height: 900 },
];

const checks = [];
const failures = [];
function check(name, pass, detail) {
  const ok = Boolean(pass);
  checks.push({ name, ok, detail });
  if (!ok) failures.push(name);
}

const pageErrors = [];
let browser = null;
const report = {
  ok: false,
  base: BASE,
  checks,
  stages: {},
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isHarnessNoise = (text) =>
  /ERR_CONNECTION_REFUSED|ERR_FAILED|ERR_ABORTED|Failed to load resource/.test(
    text,
  );

const COLLECT = `(async () => {
  const root = document.querySelector('#flight-detail');
  if (!root) return { present: false };
  const stage = root.querySelector('.fd-model-stage');
  const canvas = stage ? stage.querySelector('canvas') : null;
  const status = root.querySelector('.fd-model-status');
  const rect = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom), width: Math.round(r.width), height: Math.round(r.height) };
  };
  const gl = canvas ? canvas.getContext('webgl2') || canvas.getContext('webgl') : null;
  const jsAssets = performance
    .getEntriesByType('resource')
    .map((r) => {
      try {
        const u = new URL(r.name);
        return u.origin === location.origin ? u.pathname : null;
      } catch {
        return null;
      }
    })
    .filter((p) => p && /^\\/assets\\/.*\\.js$/.test(p));
  return {
    present: true,
    hidden: root.hidden,
    folded: root.classList.contains('is-folded'),
    expanded: root.querySelector('.fd-toggle')?.getAttribute('aria-expanded'),
    moreHidden: root.querySelector('.fd-more')?.hidden,
    events: (window.__fdModelEvents || []).slice(),
    poseEvents: (window.__fdPoseEvents || []).slice(),
    canvasCount: root.querySelectorAll('.fd-model-stage canvas').length,
    stageRect: rect(stage),
    canvasRect: rect(canvas),
    canvasPixels: canvas ? [canvas.width, canvas.height] : null,
    statusText: status ? status.textContent || '' : null,
    statusHidden: status ? status.hidden : null,
    openBlocks: [...root.querySelectorAll('details[data-block]')]
      .filter((d) => d.open)
      .map((d) => d.dataset.block),
    hasWebglContext: Boolean(gl),
    jsAssets: [...new Set(jsAssets)],
    documentScrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    cardRect: rect(root),
    dpr: window.devicePixelRatio,
  };
})()`;

async function collect(page) {
  return page.evaluate(COLLECT);
}

async function waitFor(page, fn, { timeout = 90000, step = 200 } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await page.evaluate(fn).catch(() => null);
    if (value) return value;
    await sleep(step);
  }
  return null;
}

async function clickInPage(page, selector) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return false;
    el.click();
    return true;
  }, selector);
}

async function unfoldCard(page) {
  return page.evaluate(() => {
    const root = document.querySelector('#flight-detail');
    if (!root) return false;
    if (!root.classList.contains('is-folded')) return true;
    const head = root.querySelector('.fd-head');
    const r = head.getBoundingClientRect();
    const opts = {
      bubbles: true,
      cancelable: true,
      button: 0,
      pointerId: 7,
      pointerType: 'mouse',
      clientX: r.left + r.width / 2,
      clientY: r.top + r.height / 2,
    };
    const PE = window.PointerEvent;
    head.dispatchEvent(new PE('pointerdown', opts));
    root.dispatchEvent(
      new PE('pointerup', {
        ...opts,
        clientX: opts.clientX + 2,
        clientY: opts.clientY + 2,
      }),
    );
    return !root.classList.contains('is-folded');
  });
}

async function updateCard(page, descriptor) {
  return page.evaluate((d) => {
    window.__fdInject(d);
    return true;
  }, descriptor);
}

async function assetBytes(assetPath) {
  try {
    const res = await fetch(`${BASE}${assetPath}`);
    const text = await res.text();
    return text.length;
  } catch {
    return 0;
  }
}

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
      '--window-size=1440,900',
    ],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 });
  page.on('pageerror', (err) => {
    if (!isHarnessNoise(String(err))) pageErrors.push(String(err));
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error' && !isHarnessNoise(msg.text())) {
      pageErrors.push(`console: ${msg.text()}`);
    }
  });
  // 本脚本用合成描述符驱动卡片，/api/* 的天气/补全请求不是被测对象，直接掐断。
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    if (/\/api\//.test(req.url())) {
      req.abort('connectionrefused').catch(() => {});
      return;
    }
    req.continue().catch(() => {});
  });

  /* ── 0. 打开应用（生产构建 + ?demo=1&verify=1）── */
  await page.goto(`${BASE}/?demo=1&verify=1`, {
    waitUntil: 'domcontentloaded',
    timeout: 120000,
  });
  await page.waitForFunction(
    () =>
      typeof window.__flightDetailCardReady?.then === 'function' &&
      document.querySelector('#flight-detail'),
    { timeout: 120000, polling: 300 },
  );
  const cardReady = await page.evaluate(() =>
    window.__flightDetailCardReady
      .then(() => true)
      .catch((err) => `ERR:${err}`),
  );
  check('boot: 详情卡懒加载就绪', cardReady === true, cardReady);
  const beforeOpen = await collect(page);
  report.stages.beforeOpen = beforeOpen;
  check(
    'boot: 已加载常规 JS chunk',
    Array.isArray(beforeOpen.jsAssets) && beforeOpen.jsAssets.length > 0,
    { count: beforeOpen.jsAssets && beforeOpen.jsAssets.length },
  );
  check('layout: 卡片初始隐藏', beforeOpen.hidden === true, {
    hidden: beforeOpen.hidden,
  });

  // 合成描述符注入：pump 每次驱动 update(null) 时重放最近一次注入（不改变卡片逻辑）。
  await page.evaluate(() => {
    const card = window.__flightDetailCard;
    const original = card.update.bind(card);
    let injected = null;
    card.update = (detail) =>
      original(detail === null && injected ? injected : detail);
    window.__fdInject = (detail) => {
      injected = detail || null;
      original(detail || null);
    };
    window.__fdModelEvents = [];
    window.__fdPoseEvents = [];
    document
      .querySelector('#flight-detail')
      .addEventListener('flight-detail-model', (event) => {
        window.__fdModelEvents.push(event.detail || {});
      });
    document
      .querySelector('#flight-detail')
      .addEventListener('flight-detail-model-pose', (event) => {
        window.__fdPoseEvents.push(event.detail || {});
      });
  });

  /* ── 1. A320：展开 → 打开 3D 机模块 → 懒加载 viewer + 模型 ── */
  await updateCard(page, DESCRIPTOR_A);
  const shown = await waitFor(
    page,
    () => document.querySelector('#flight-detail')?.hidden === false,
  );
  check('A320: 选中后详情卡出现', Boolean(shown));
  const unfolded = await unfoldCard(page);
  check('A320: 点击标题条展开卡片', unfolded === true, unfolded);
  check(
    'A320: 点「展开」按钮显示更多块',
    (await clickInPage(page, '#flight-detail .fd-toggle')) &&
      (await waitFor(
        page,
        () =>
          document.querySelector('#flight-detail .fd-more')?.hidden === false,
      )),
  );
  const preBlock = await collect(page);
  const preViewerAssets = [];
  for (const p of preBlock.jsAssets.filter((x) =>
    /^\/assets\/viewer-/.test(x),
  )) {
    preViewerAssets.push({ path: p, bytes: await assetBytes(p) });
  }
  report.stages.preBlock = {
    jsAssets: preBlock.jsAssets.length,
    preViewerAssets,
    preThreeCoreAssets: preBlock.jsAssets.filter((p) =>
      /^\/assets\/three-core-/.test(p),
    ),
  };
  check(
    'lazy: 打开 3D 块前 three 未下载（无 three-core-*.js，viewer-*.js 仅业务小 chunk <100KB）',
    report.stages.preBlock.preThreeCoreAssets.length === 0 &&
      preViewerAssets.every((x) => x.bytes < 100_000),
    {
      preViewerAssets,
      preThreeCoreAssets: report.stages.preBlock.preThreeCoreAssets,
    },
  );
  const openedBlock = await clickInPage(
    page,
    '#flight-detail .fd-block-model > summary',
  );
  check('A320: 点击「3D 机模」块 summary', openedBlock);
  const readyA = await waitFor(
    page,
    () =>
      (window.__fdModelEvents || []).some(
        (e) =>
          e.state === 'ready' &&
          /\/models\/fsltl\/official\/A320\.glb/.test(e.url || ''),
      ) && document.querySelector('#flight-detail .fd-model-stage canvas'),
    { timeout: 90000 },
  );
  check('A320: 3D 机模加载 ready 且生成 canvas', Boolean(readyA));
  await sleep(300);
  const afterA = await collect(page);
  report.stages.a320 = afterA;
  const newAssetsA = afterA.jsAssets.filter(
    (p) => !preBlock.jsAssets.includes(p),
  );
  const assetSizesA = [];
  for (const p of newAssetsA)
    assetSizesA.push({ path: p, bytes: await assetBytes(p) });
  report.stages.a320.newAssets = assetSizesA;
  const newViewerChunks = assetSizesA.filter(
    (x) => /^\/assets\/viewer-[^/]+\.js$/.test(x.path) && x.bytes > 300_000,
  );
  const newThreeCoreChunks = assetSizesA.filter((x) =>
    /^\/assets\/three-core-[^/]+\.js$/.test(x.path),
  );
  const newOtherChunks = assetSizesA.filter(
    (x) => !newViewerChunks.includes(x) && !newThreeCoreChunks.includes(x),
  );
  const lazyThreeBytes = [...newViewerChunks, ...newThreeCoreChunks].reduce(
    (sum, x) => sum + x.bytes,
    0,
  );
  check(
    'lazy: 打开 3D 块后新增 viewer-*.js(>300KB) + three-core-*.js(>150KB) 各 1 个且合计 >500KB，其余新增均为小 chunk',
    newViewerChunks.length === 1 &&
      newThreeCoreChunks.length === 1 &&
      newThreeCoreChunks[0].bytes > 150_000 &&
      lazyThreeBytes > 500_000 &&
      newOtherChunks.every((x) => x.bytes < 300_000),
    { assetSizesA, lazyThreeBytes },
  );
  check(
    'A320: 状态序列 loading → ready',
    JSON.stringify(afterA.events.map((e) => e.state)) ===
      JSON.stringify(['loading', 'ready']),
    afterA.events,
  );
  check(
    'A320: FSLTL 姿态已应用（巡航 gear 0 / flaps 0，anims>0）',
    afterA.poseEvents.length > 0 &&
      afterA.poseEvents[afterA.poseEvents.length - 1].gear === 0 &&
      afterA.poseEvents[afterA.poseEvents.length - 1].flaps === 0 &&
      afterA.poseEvents[afterA.poseEvents.length - 1].anims > 0 &&
      afterA.events[afterA.events.length - 1].pose?.gear === 0,
    {
      poseEvents: afterA.poseEvents,
      readyPose: afterA.events[afterA.events.length - 1].pose,
    },
  );
  check(
    'A320: 只有一个 canvas、有 WebGL 上下文',
    afterA.canvasCount === 1 && afterA.hasWebglContext === true,
    {
      canvasCount: afterA.canvasCount,
      hasWebglContext: afterA.hasWebglContext,
    },
  );
  check(
    'A320: 舞台 168 高（含 1px 边框），canvas 填满内容区（-2px）',
    afterA.stageRect?.height === 168 &&
      afterA.canvasRect?.width === afterA.stageRect.width - 2 &&
      afterA.canvasRect?.height === 166,
    { stageRect: afterA.stageRect, canvasRect: afterA.canvasRect },
  );
  check(
    'A320: canvas 像素尺寸 = CSS 尺寸 × DPR',
    afterA.canvasPixels &&
      Math.abs(afterA.canvasPixels[0] - afterA.canvasRect.width * afterA.dpr) <=
        1 &&
      Math.abs(
        afterA.canvasPixels[1] - afterA.canvasRect.height * afterA.dpr,
      ) <= 1,
    {
      pixels: afterA.canvasPixels,
      canvasRect: afterA.canvasRect,
      dpr: afterA.dpr,
    },
  );
  check(
    'A320: 状态文案已清空并隐藏',
    afterA.statusText === '' && afterA.statusHidden === true,
    { statusText: afterA.statusText, statusHidden: afterA.statusHidden },
  );
  check(
    'A320: 同时只打开 1 个块且是 model',
    JSON.stringify(afterA.openBlocks) === JSON.stringify(['model']),
    afterA.openBlocks,
  );
  const cardHandle = await page.$('#flight-detail');
  await cardHandle.screenshot({
    path: shotPath('flight-card-model-ui-a320.jpg'),
    type: 'jpeg',
    quality: 90,
  });

  /* ── 2. 换机型 B738：复用 viewer 重新加载新底模 ── */
  const eventsBeforeB = afterA.events.length;
  await updateCard(page, DESCRIPTOR_B);
  const readyB = await waitFor(
    page,
    `(() => {
      const list = window.__fdModelEvents || [];
      return list.length >= ${eventsBeforeB + 2} &&
        list[list.length - 1].state === 'ready' &&
        /\\/models\\/fsltl\\/official\\/B738\\.glb/.test(list[list.length - 1].url || '');
    })()`,
    { timeout: 90000 },
  );
  check('B738: 换机型后重新加载并 ready', Boolean(readyB));
  await sleep(300);
  const afterB = await collect(page);
  report.stages.b738 = afterB;
  const viewerChunksAfterA = afterA.jsAssets.filter((p) =>
    /^\/assets\/viewer-/.test(p),
  ).length;
  const viewerChunksAfterB = afterB.jsAssets.filter((p) =>
    /^\/assets\/viewer-/.test(p),
  ).length;
  check(
    'B738: 复用同一 viewer（不新增 viewer chunk、canvas 仍 1 个）',
    viewerChunksAfterB === viewerChunksAfterA &&
      viewerChunksAfterB === 2 &&
      afterB.canvasCount === 1,
    {
      viewerChunksAfterA,
      viewerChunksAfterB,
      canvasCount: afterB.canvasCount,
    },
  );
  check(
    'B738: 事件含 FSLTL 官方底模（B738）的 loading → ready',
    afterB.events.slice(eventsBeforeB).some((e) => e.state === 'loading') &&
      afterB.events
        .slice(eventsBeforeB)
        .some(
          (e) =>
            e.state === 'ready' &&
            /\/models\/fsltl\/official\/B738\.glb/.test(e.url || ''),
        ),
    afterB.events.slice(eventsBeforeB),
  );
  await cardHandle.screenshot({
    path: shotPath('flight-card-model-ui-b738.jpg'),
    type: 'jpeg',
    quality: 90,
  });

  /* ── 3. 收起/展开卡片：不重复加载（幂等 resume）── */
  const eventsBeforeCollapse = afterB.events.length;
  await clickInPage(page, '#flight-detail .fd-toggle');
  await sleep(350);
  const collapsed = await collect(page);
  report.stages.collapsed = {
    moreHidden: collapsed.moreHidden,
    events: collapsed.events.length,
  };
  check(
    '收起: .fd-more 隐藏且不触发新事件/不销毁 canvas',
    collapsed.moreHidden === true &&
      collapsed.events.length === eventsBeforeCollapse &&
      collapsed.canvasCount === 1,
    {
      moreHidden: collapsed.moreHidden,
      events: collapsed.events.length,
      canvasCount: collapsed.canvasCount,
    },
  );
  await clickInPage(page, '#flight-detail .fd-toggle');
  await sleep(450);
  const reopened = await collect(page);
  report.stages.reopened = {
    expanded: reopened.expanded,
    events: reopened.events.length,
    canvasCount: reopened.canvasCount,
  };
  check(
    '重展开: 幂等恢复，不重复加载模型',
    reopened.expanded === 'true' &&
      reopened.events.length === eventsBeforeCollapse &&
      reopened.canvasCount === 1,
    {
      expanded: reopened.expanded,
      events: reopened.events.length,
      before: eventsBeforeCollapse,
    },
  );

  /* ── 4. 关闭卡片 → 重新选中另一架 A320 → 展开后应切回 a320 底模 ── */
  await updateCard(page, null);
  await sleep(250);
  const hiddenAgain = await collect(page);
  check(
    '关闭: 卡片隐藏但保留 canvas（未 dispose，下次复用）',
    hiddenAgain.hidden === true && hiddenAgain.canvasCount === 1,
    { hidden: hiddenAgain.hidden, canvasCount: hiddenAgain.canvasCount },
  );
  await updateCard(page, DESCRIPTOR_A2);
  await sleep(300);
  const refolded = await collect(page);
  check(
    '再选航班: 卡片重新出现并折叠，3D 块暂不加载新模型',
    refolded.hidden === false &&
      refolded.folded === true &&
      refolded.events.length === eventsBeforeCollapse,
    {
      hidden: refolded.hidden,
      folded: refolded.folded,
      events: refolded.events.length,
    },
  );
  const eventsBeforeA2 = refolded.events.length;
  await unfoldCard(page);
  const readyA2 = await waitFor(
    page,
    `(() => {
      const list = window.__fdModelEvents || [];
      if (list.length < ${eventsBeforeA2 + 2}) return false;
      const last = list[list.length - 1];
      return last.state === 'ready' && /\\/models\\/fsltl\\/official\\/A320\\.glb/.test(last.url || '');
    })()`,
    { timeout: 90000 },
  );
  check(
    '再展开: 切到 CSN/A320 的 FSLTL 官方底模 + 姿态并 ready',
    Boolean(readyA2),
  );
  const afterA2 = await collect(page);
  report.stages.a320Again = afterA2;
  check(
    '再展开: 事件含 FSLTL A320 底模的 loading → ready，canvas 仍只有 1 个',
    afterA2.events
      .slice(eventsBeforeA2)
      .some(
        (e) =>
          e.state === 'ready' &&
          /\/models\/fsltl\/official\/A320\.glb/.test(e.url || ''),
      ) && afterA2.canvasCount === 1,
    {
      tail: afterA2.events.slice(eventsBeforeA2),
      canvasCount: afterA2.canvasCount,
    },
  );

  /* ── 4b. 同一架飞机改投进近/地面描述符：不重载模型，姿态联动更新 ── */
  const poseEventsBefore = afterA2.poseEvents.length;
  const eventsBeforePose = afterA2.events.length;
  await updateCard(page, DESCRIPTOR_A2_APPROACH);
  const approachPose = await waitFor(
    page,
    `(() => {
      const poses = window.__fdPoseEvents || [];
      if (poses.length <= ${poseEventsBefore}) return false;
      const last = poses[poses.length - 1];
      return last.gear === 1 && last.flaps === 0.3 && last.anims > 0;
    })()`,
    { timeout: 10000, step: 150 },
  );
  check('姿态: 进近（300 m 下降）→ gear=1、flaps=0.3', Boolean(approachPose));
  const afterApproach = await collect(page);
  report.stages.poseUpdate = {
    events: afterApproach.events.length,
    poseEvents: afterApproach.poseEvents.slice(poseEventsBefore),
  };
  check(
    '姿态: 进近姿态更新不触发模型重载（loading/ready 事件数不变）',
    afterApproach.events.length === eventsBeforePose &&
      afterApproach.poseEvents.length > poseEventsBefore,
    {
      eventsBefore: eventsBeforePose,
      eventsAfter: afterApproach.events.length,
      poseEvents: afterApproach.poseEvents.slice(poseEventsBefore),
    },
  );
  await updateCard(page, DESCRIPTOR_A2_GROUND);
  const groundPose = await waitFor(
    page,
    `(() => {
      const poses = window.__fdPoseEvents || [];
      const last = poses[poses.length - 1];
      return poses.length > ${poseEventsBefore} && last.gear === 1 && last.flaps === 0.6;
    })()`,
    { timeout: 10000, step: 150 },
  );
  check('姿态: 地面 → gear=1、flaps=0.6', Boolean(groundPose));
  const afterGround = await collect(page);
  report.stages.groundPose = afterGround.poseEvents.slice(-1);
  check(
    '姿态: 地面姿态事件 gear=1、flaps=0.6 且模型未重载',
    afterGround.poseEvents.length > 0 &&
      afterGround.poseEvents[afterGround.poseEvents.length - 1].gear === 1 &&
      afterGround.poseEvents[afterGround.poseEvents.length - 1].flaps === 0.6 &&
      afterGround.events.length === eventsBeforePose,
    {
      pose: afterGround.poseEvents.slice(-2),
      events: afterGround.events.length,
    },
  );

  /* ── 5. 五个视口：无横向溢出，卡片/舞台/canvas 自适应 ── */
  const layout = [];
  for (const vp of VIEWPORTS) {
    await page.setViewport({
      width: vp.width,
      height: vp.height,
      deviceScaleFactor: 1,
    });
    // 先等布局切换稳定（320 宽下实测首 200ms 内卡片高度还有一次重排过渡），
    // 再轮询到 canvas 像素尺寸追上布局尺寸（SwiftShader 下 RO 回调可能更晚）。
    await sleep(600);
    const settled = await waitFor(
      page,
      () => {
        const canvas = document.querySelector(
          '#flight-detail .fd-model-stage canvas',
        );
        if (!canvas) return false;
        const r = canvas.getBoundingClientRect();
        const dpr = window.devicePixelRatio || 1;
        return (
          Math.abs(canvas.width - r.width * dpr) <= 1 &&
          Math.abs(canvas.height - r.height * dpr) <= 1
        );
      },
      { timeout: 8000, step: 200 },
    );
    const snap = await collect(page);
    snap.resizeSettled = Boolean(settled);
    report.stages[`vp-${vp.name}`] = snap;
    const cardInside =
      snap.cardRect &&
      snap.cardRect.left >= 0 &&
      snap.cardRect.top >= 0 &&
      snap.cardRect.right <= vp.width + 1 &&
      snap.cardRect.bottom <= vp.height + 1;
    const stageOk =
      snap.stageRect &&
      snap.stageRect.width > 100 &&
      snap.stageRect.width <= snap.cardRect.width &&
      snap.stageRect.height === 168 &&
      snap.canvasRect.width === snap.stageRect.width - 2;
    const pixelsOk =
      snap.canvasPixels &&
      Math.abs(snap.canvasPixels[0] - snap.canvasRect.width * snap.dpr) <= 1 &&
      Math.abs(snap.canvasPixels[1] - snap.canvasRect.height * snap.dpr) <= 1;
    const noOverflow = snap.documentScrollWidth <= snap.innerWidth;
    const cardOpen =
      snap.hidden === false &&
      snap.folded === false &&
      snap.expanded === 'true' &&
      snap.canvasCount === 1;
    const ok = Boolean(
      cardInside &&
      stageOk &&
      pixelsOk &&
      noOverflow &&
      cardOpen &&
      snap.resizeSettled,
    );
    layout.push({
      viewport: `${vp.width}x${vp.height}`,
      cardRect: snap.cardRect,
      stageRect: snap.stageRect,
      canvasRect: snap.canvasRect,
      canvasPixels: snap.canvasPixels,
      documentScrollWidth: snap.documentScrollWidth,
      innerWidth: snap.innerWidth,
      resizeSettled: snap.resizeSettled,
      ok,
    });
    check(
      `视口 ${vp.width}×${vp.height}: 无横向溢出、卡片在屏内、舞台/canvas 自适应`,
      ok,
      layout[layout.length - 1],
    );
  }
  report.layout = layout;

  check('console: 无页面错误（/api 拦截噪声除外）', pageErrors.length === 0, [
    ...pageErrors,
  ]);
} catch (err) {
  check('脚本执行', false, String((err && (err.stack || err.message)) || err));
} finally {
  if (browser) await browser.close().catch(() => {});
}

report.ok = failures.length === 0;
writeFileSync(
  new URL('flight-card-model-ui.json', OUT),
  JSON.stringify(report, null, 2),
);
console.log(
  JSON.stringify(
    {
      ok: report.ok,
      failed: failures,
      checks: checks.map((c) => `${c.ok ? 'PASS' : 'FAIL'} ${c.name}`),
    },
    null,
    2,
  ),
);
process.exitCode = report.ok ? 0 : 1;
