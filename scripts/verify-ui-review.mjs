/**
 * 五视口 × 13 状态 UI 浮层矩形审查（?demo=1&verify=1，生产构建 + server.mjs）。
 *
 * 用法：node scripts/verify-ui-review.mjs [baseUrl]
 * 前置：`SKIP_PUBLIC=1 npx vite build` 后运行 `node server.mjs`（默认 127.0.0.1:4325）。
 *
 * 13 个状态（每视口一个全新页面，顺序执行并复位）：
 *   1 base / 2 status-expanded / 3 source-menu / 4 search / 5 workbench / 6 replay /
 *   7 settings / 8 weather / 9 demo-panel / 10 airport-search /
 *   11 detail-folded / 12 detail-expanded / 13 detail-model（3D 机模块 + canvas）。
 * 每状态检查：
 *   - documentElement.scrollWidth <= innerWidth（无横向溢出）；
 *   - 所有可见 HUD 区域（状态栏 / 源菜单 / 各面板 / dock / dock extras / 地图工具 /
 *     天气按钮 / 相机高度 / GPU 徽章 / 署名 / 详情卡）都在视口内；
 *   - 任意两块可见区域不得 rect 相交（父子包含关系跳过）。
 * 已知缺陷白名单：390 宽下搜索浮层与状态栏相交（F-06，既有缺陷）只记录不判失败。
 * 报告：_logs/ui-review.json。
 */
import { resolveChromeExecutable } from './chrome-exec.mjs';
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';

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

const VIEWPORTS = [
  { name: 'narrow-320', width: 320, height: 568 },
  { name: 'phone-390', width: 390, height: 844 },
  { name: 'landscape-812', width: 812, height: 375 },
  { name: 'desktop-1280', width: 1280, height: 800 },
  { name: 'desktop-1440', width: 1440, height: 900 },
];

const STATES = [
  'base',
  'status-expanded',
  'source-menu',
  'search',
  'workbench',
  'replay',
  'settings',
  'weather',
  'demo-panel',
  'airport-search',
  'detail-folded',
  'detail-expanded',
  'detail-model',
];

/** 每个状态必须出现的可见区域（防止点击没生效却假通过）。 */
const STATE_EXPECT = {
  base: [],
  'status-expanded': ['status'],
  'source-menu': ['status', 'sourceMenu'],
  search: ['search'],
  workbench: ['workbench'],
  replay: ['replay'],
  settings: ['settings'],
  weather: ['weather'],
  'demo-panel': ['demoPanel'],
  'airport-search': ['airportSearch'],
  'detail-folded': ['detailCard'],
  'detail-expanded': ['detailCard'],
  'detail-model': ['detailCard'],
};

const DESCRIPTOR = {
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isHarnessNoise = (text) =>
  /ERR_CONNECTION_REFUSED|ERR_FAILED|ERR_ABORTED|Failed to load resource/.test(
    text,
  );

/** 页面内采集：可见 HUD 区域矩形 + scrollWidth + 相交对。 */
const SNAPSHOT = `(() => {
  const defs = [
    ['status', '#flight-status'],
    ['sourceMenu', '#source-menu'],
    ['search', '.cd-search'],
    ['workbench', '#cd-workbench'],
    ['replay', '#cd-replay-panel'],
    ['settings', '#settings-panel'],
    ['weather', '#weather-suite'],
    ['demoPanel', '#demo-scenario-panel'],
    ['airportSearch', '#airport-search'],
    ['commandDock', '#command-dock'],
    ['dockExtras', '#dock-extras'],
    ['mapControls', '#map-controls'],
    ['mapTools', '#map-tools'],
    ['weatherButton', '#dx-weather'],
    ['cameraAlt', '#camera-altitude'],
    ['gpuBadge', '#gpu-badge'],
    ['creditStack', '#credit-stack'],
    ['detailCard', '#flight-detail'],
  ];
  const visible = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 4 || r.height <= 4) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
    if (el.hidden || el.closest('[hidden]')) return false;
    return true;
  };
  const rectOf = (el) => {
    const r = el.getBoundingClientRect();
    return { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom), width: Math.round(r.width), height: Math.round(r.height) };
  };
  const regions = [];
  for (const [key, sel] of defs) {
    const el = document.querySelector(sel);
    if (!visible(el)) continue;
    // .cd-search / 面板关闭态仍留在 DOM 时用 is-open / hidden 判定
    if (key === 'search' && !el.classList.contains('is-open')) continue;
    regions.push({ key, el, rect: rectOf(el) });
  }
  const overlaps = [];
  for (let i = 0; i < regions.length; i += 1) {
    for (let j = i + 1; j < regions.length; j += 1) {
      const a = regions[i];
      const b = regions[j];
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
      const w = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left);
      const h = Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top);
      if (w > 1 && h > 1) overlaps.push({ a: a.key, b: b.key, w, h });
    }
  }
  const outOfBounds = regions
    .filter((r) => r.rect.left < -1 || r.rect.top < -1 || r.rect.right > innerWidth + 1 || r.rect.bottom > innerHeight + 1)
    .map((r) => r.key);
  return {
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth,
    innerHeight,
    regions: Object.fromEntries(regions.map((r) => [r.key, r.rect])),
    overlaps,
    outOfBounds,
    statusCollapsed: document.querySelector('#flight-status')?.dataset?.collapsed ?? null,
    detailHidden: document.querySelector('#flight-detail')?.hidden ?? null,
  };
})()`;

/**
 * 已登记的既有 rect 相交基线（非本轮详情卡 3D 机模引入；2027-01-02 审查实测）。
 * 只登记“视口宽 + 状态 + 区域对”精确组合：新状态或新区域组合一旦相交仍会失败。
 */
const KNOWN_PREEXISTING_OVERLAPS = [
  {
    viewport: 320,
    states: ['search', 'workbench', 'replay', 'settings', 'weather'],
    pairs: [
      ['commandDock', 'cameraAlt'],
      ['weatherButton', 'cameraAlt'],
    ],
    reason:
      '320 窄屏打开坞面板时命令坞临时加宽到 37–283px，与右下相机高度条（264–314px）重叠 19×46px；既有布局缺陷',
  },
  {
    viewport: 320,
    states: ['source-menu'],
    pairs: [
      ['status', 'sourceMenu'],
      ['sourceMenu', 'demoPanel'],
      ['sourceMenu', 'mapTools'],
    ],
    reason:
      '来源菜单浮层向上弹出覆盖状态栏底边 3px、演示面板与右侧地图工具列；既有浮层叠放',
  },
  {
    viewport: 320,
    states: ['airport-search'],
    pairs: [
      ['status', 'airportSearch'],
      ['demoPanel', 'airportSearch'],
      ['airportSearch', 'cameraAlt'],
    ],
    reason:
      '320 窄屏机场搜索抽屉（274–495px 高）覆盖左下状态栏/演示面板与相机高度条；既有缺陷',
  },
  {
    viewport: 320,
    states: ['detail-model'],
    pairs: [['gpuBadge', 'detailCard']],
    reason:
      '320×568 详情卡点“展开”后受 70vh 上限（398px）约束顶边 82px，盖住右上 GPU 徽章（84–128px）；未开 3D 机模同样重叠，属既有卡片布局',
  },
  {
    viewport: 390,
    states: ['source-menu'],
    pairs: [
      ['status', 'sourceMenu'],
      ['sourceMenu', 'demoPanel'],
    ],
    reason: '390 来源菜单浮层覆盖状态栏底边 3px 与演示面板；既有浮层叠放',
  },
  {
    viewport: 812,
    states: ['source-menu'],
    pairs: [
      ['status', 'sourceMenu'],
      ['sourceMenu', 'demoPanel'],
    ],
    reason:
      '812×375 矮横屏来源菜单浮层覆盖左上状态栏（65×108px）与演示面板；既有浮层叠放',
  },
  {
    viewport: 812,
    states: ['search', 'workbench'],
    pairs: [
      ['search', 'creditStack'],
      ['workbench', 'creditStack'],
    ],
    reason: '812×375 矮横屏搜索/工作台浮层底缘压住左下底图署名 12px；既有缺陷',
  },
  {
    viewport: 812,
    states: ['demo-panel'],
    pairs: [['status', 'demoPanel']],
    reason: '812×375 演示面板展开后顶边越过左上状态栏 37px；既有矮横屏缺陷',
  },
  {
    viewport: 812,
    states: ['airport-search'],
    pairs: [
      ['airportSearch', 'commandDock'],
      ['airportSearch', 'cameraAlt'],
    ],
    reason:
      '812×375 机场搜索抽屉下沿压命令坞 3px、压右下相机高度条 40×64px；既有矮横屏缺陷',
  },
  {
    viewport: 812,
    states: ['detail-expanded', 'detail-model'],
    pairs: [['gpuBadge', 'detailCard']],
    reason:
      '812×375 中窄矮横屏详情卡 max-height 58vh=218px、顶边 74px 盖住右上 GPU 徽章（82–126px）；仅展开（未开 3D 机模）即重叠，属既有卡片布局',
  },
  {
    viewport: 1280,
    states: ['source-menu'],
    pairs: [['status', 'sourceMenu']],
    reason: '桌面来源菜单浮层覆盖展开态状态栏右下 65×185px；既有浮层叠放',
  },
  {
    viewport: 1280,
    states: ['airport-search'],
    pairs: [['airportSearch', 'mapTools']],
    reason: '桌面机场搜索抽屉右缘压右侧地图工具列 40×18px；既有缺陷',
  },
  {
    viewport: 1440,
    states: ['source-menu'],
    pairs: [['status', 'sourceMenu']],
    reason: '桌面来源菜单浮层覆盖展开态状态栏右下 65×185px；既有浮层叠放',
  },
  {
    viewport: 1440,
    states: ['airport-search'],
    pairs: [['airportSearch', 'mapTools']],
    reason: '桌面机场搜索抽屉右缘压右侧地图工具列 40×18px；既有缺陷',
  },
];

function isKnownOverlap(viewport, state, pair) {
  const names = [pair.a, pair.b];
  // F-06：390 宽下搜索浮层遮状态栏（既有缺陷，2026-12-25 审查已登记）
  if (
    viewport.width <= 390 &&
    state === 'search' &&
    names.includes('search') &&
    names.includes('status')
  ) {
    return 'F-06 既有缺陷：390 搜索浮层遮状态栏';
  }
  for (const rule of KNOWN_PREEXISTING_OVERLAPS) {
    if (rule.viewport !== viewport.width) continue;
    if (!rule.states.includes(state)) continue;
    const hit = rule.pairs.some(
      ([a, b]) => names.includes(a) && names.includes(b),
    );
    if (hit) return rule.reason;
  }
  return null;
}

async function click(page, selector) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return false;
    el.click();
    return true;
  }, selector);
}

async function collect(page) {
  return page.evaluate(SNAPSHOT);
}

async function loadDemo(page) {
  await page.goto(`${BASE}/?demo=1&verify=1`, {
    waitUntil: 'domcontentloaded',
    timeout: 120000,
  });
  await page.waitForFunction(
    () =>
      Number(
        document.querySelector('#flight-status [data-field="count"]')
          ?.textContent || 0,
      ) > 0,
    { timeout: 120000, polling: 300 },
  );
  await page.waitForFunction(
    () => typeof window.__flightDetailCardReady?.then === 'function',
    { timeout: 120000, polling: 300 },
  );
  await page.evaluate(() =>
    window.__flightDetailCardReady.then(() => true).catch(() => false),
  );
  await sleep(500);
}

async function preparePage(browser, viewport) {
  const page = await browser.newPage();
  await page.setViewport({
    width: viewport.width,
    height: viewport.height,
    deviceScaleFactor: 1,
  });
  // 不启用 prefers-reduced-motion（它会切到 dockPanelMorph 的另一条布局分支），
  // 改为把 CSS 过渡/动画时长压到 0：fd-fold 的 420ms 过渡立即到终态，同时保留
  // JS 的常规布局路径，无头软件渲染低帧率下采样到的都是终态矩形。
  await page.evaluateOnNewDocument(() => {
    document.addEventListener('DOMContentLoaded', () => {
      const style = document.createElement('style');
      style.textContent =
        '*,*::before,*::after{transition-duration:0s!important;transition-delay:0s!important;animation-duration:0s!important;animation-delay:0s!important}';
      document.head.appendChild(style);
    });
  });
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    if (/\/api\//.test(req.url())) {
      req.abort('connectionrefused').catch(() => {});
      return;
    }
    req.continue().catch(() => {});
  });
  const errors = [];
  page.on('pageerror', (err) => {
    if (!isHarnessNoise(String(err))) errors.push(String(err));
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error' && !isHarnessNoise(msg.text())) {
      errors.push(`console: ${msg.text()}`);
    }
  });
  return { page, errors };
}

async function unfoldCard(page) {
  await page.evaluate(() => {
    const root = document.querySelector('#flight-detail');
    if (!root) return;
    if (!root.classList.contains('is-folded')) return;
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
  });
}

async function waitVisible(page, selector, timeout = 15000) {
  await page.waitForFunction(
    (sel) => {
      const el = document.querySelector(sel);
      if (!el || el.hidden || el.closest('[hidden]')) return false;
      const r = el.getBoundingClientRect();
      if (r.width <= 4 || r.height <= 4) return false;
      const cs = getComputedStyle(el);
      return (
        cs.display !== 'none' &&
        cs.visibility !== 'hidden' &&
        cs.opacity !== '0'
      );
    },
    { timeout, polling: 150 },
    selector,
  );
}

async function waitStableRect(
  page,
  selector,
  { quiet = 320, timeout = 15000 } = {},
) {
  const deadline = Date.now() + timeout;
  let prev = '';
  let stableSince = 0;
  while (Date.now() < deadline) {
    const sig = await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      if (!el) return '';
      const r = el.getBoundingClientRect();
      return [r.left, r.top, r.width, r.height]
        .map((n) => Math.round(n))
        .join(',');
    }, selector);
    if (sig && sig === prev) {
      if (!stableSince) stableSince = Date.now();
      if (Date.now() - stableSince >= quiet) return sig;
    } else {
      prev = sig;
      stableSince = 0;
    }
    await sleep(110);
  }
  return prev;
}

async function injectDescriptor(page) {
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
    document
      .querySelector('#flight-detail')
      .addEventListener('flight-detail-model', (event) => {
        window.__fdModelEvents.push(event.detail || {});
      });
  });
  await page.evaluate((d) => window.__fdInject(d), DESCRIPTOR);
  await page.waitForFunction(
    () => {
      const root = document.querySelector('#flight-detail');
      return root && root.hidden === false;
    },
    { timeout: 20000, polling: 150 },
  );
}

async function expandDetailCard(page) {
  await unfoldCard(page);
  await page.waitForFunction(
    () =>
      !document
        .querySelector('#flight-detail')
        ?.classList.contains('is-folded'),
    { timeout: 8000, polling: 150 },
  );
  await waitStableRect(page, '#flight-detail');
  await sleep(120);
}

async function setupState(page, state) {
  switch (state) {
    case 'base':
      return;
    case 'status-expanded':
      await click(page, '.status-toggle');
      await waitStableRect(page, '#flight-status');
      await sleep(150);
      return;
    case 'source-menu':
      await click(page, '.status-toggle');
      await waitStableRect(page, '#flight-status');
      await click(page, '#source-chip');
      await waitVisible(page, '#source-menu');
      await waitStableRect(page, '#source-menu');
      await sleep(150);
      return;
    case 'search':
      await click(page, '#cd-btn-search');
      await page.waitForFunction(
        () =>
          document.querySelector('.cd-search')?.classList.contains('is-open'),
        { timeout: 8000, polling: 150 },
      );
      await waitStableRect(page, '.cd-search');
      await sleep(150);
      return;
    case 'workbench':
      await click(page, '#cd-btn-panels');
      await waitVisible(page, '#cd-workbench');
      await waitStableRect(page, '#cd-workbench');
      await sleep(150);
      return;
    case 'replay':
      await click(page, '#cd-btn-replay');
      await waitVisible(page, '#cd-replay-panel');
      await waitStableRect(page, '#cd-replay-panel');
      await sleep(150);
      return;
    case 'settings':
      await click(page, '#dx-settings');
      await waitVisible(page, '#settings-panel');
      await waitStableRect(page, '#settings-panel');
      await sleep(150);
      return;
    case 'weather':
      await click(page, '#dx-weather');
      await waitVisible(page, '#weather-suite');
      await waitStableRect(page, '#weather-suite');
      await sleep(150);
      return;
    case 'demo-panel':
      await click(page, '.dsp-toggle');
      await page.waitForFunction(
        () => {
          const el = document.querySelector('#demo-scenario-panel');
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.height > 80 && getComputedStyle(el).visibility !== 'hidden';
        },
        { timeout: 8000, polling: 150 },
      );
      await waitStableRect(page, '#demo-scenario-panel');
      await sleep(150);
      return;
    case 'airport-search':
      await click(page, '#mt-airports');
      await waitVisible(page, '#airport-search');
      await waitStableRect(page, '#airport-search');
      await sleep(150);
      return;
    case 'detail-folded':
      await injectDescriptor(page);
      await waitVisible(page, '#flight-detail');
      await waitStableRect(page, '#flight-detail');
      await sleep(150);
      return;
    case 'detail-expanded':
      await injectDescriptor(page);
      await waitVisible(page, '#flight-detail');
      await expandDetailCard(page);
      return;
    case 'detail-model':
      await injectDescriptor(page);
      await waitVisible(page, '#flight-detail');
      await expandDetailCard(page);
      await click(page, '#flight-detail .fd-toggle');
      await page.waitForFunction(
        () =>
          document.querySelector('#flight-detail .fd-more')?.hidden === false,
        { timeout: 8000, polling: 150 },
      );
      await waitStableRect(page, '#flight-detail');
      await click(page, '#flight-detail .fd-block-model > summary');
      await page.waitForFunction(
        () =>
          (window.__fdModelEvents || []).some(
            (e) => e.state === 'ready' || e.state === 'error',
          ) &&
          document.querySelector('#flight-detail .fd-model-stage canvas') &&
          document.querySelector('#flight-detail .fd-model-stage canvas')
            .width > 0,
        { timeout: 90000, polling: 300 },
      );
      await sleep(300);
      await waitStableRect(page, '#flight-detail');
      await sleep(150);
      return;
    default:
      throw new Error(`unknown state ${state}`);
  }
}

async function reviewViewport(browser, viewport) {
  const { page, errors } = await preparePage(browser, viewport);
  const states = {};
  // 每个状态都在全新页面上执行（13 个状态互不污染）。
  // 经验：坞面板关闭后 dockPanelMorph 的 overlapHider 会残留 data-overlap-hidden，
  // 若复用同一页面，后续状态的状态栏/地图控件/GPU 徽标会被永久隐藏而缺失区域。
  for (const state of STATES) {
    await loadDemo(page);
    await setupState(page, state);
    states[state] = await collect(page);
  }
  await page.close();
  return { viewport, states, pageErrors: errors };
}

const checks = [];
const failures = [];
function check(name, pass, detail) {
  const ok = Boolean(pass);
  checks.push({ name, ok, detail });
  if (!ok) failures.push(name);
}

let browser = null;
const report = { ok: false, base: BASE, viewports: [], checks };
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
  for (const viewport of VIEWPORTS) {
    const label = `${viewport.width}×${viewport.height}`;
    let res;
    try {
      res = await reviewViewport(browser, viewport);
    } catch (err) {
      check(
        `${label}: 审查执行`,
        false,
        String((err && (err.stack || err.message)) || err),
      );
      continue;
    }
    report.viewports.push(res);
    for (const state of STATES) {
      const s = res.states[state];
      if (!s) {
        check(`${label} ${state}: 状态未采集`, false);
        continue;
      }
      const known = [];
      const unexpected = [];
      for (const pair of s.overlaps) {
        const reason = isKnownOverlap(viewport, state, pair);
        if (reason) known.push({ ...pair, reason });
        else unexpected.push(pair);
      }
      s.knownOverlaps = known;
      s.unexpectedOverlaps = unexpected;
      check(
        `${label} ${state}: 目标面板已打开`,
        (STATE_EXPECT[state] || []).every((key) => Boolean(s.regions[key])),
        {
          expect: STATE_EXPECT[state] || [],
          present: Object.keys(s.regions),
        },
      );
      check(
        `${label} ${state}: scrollWidth<=innerWidth`,
        s.scrollWidth <= s.innerWidth,
        { scrollWidth: s.scrollWidth, innerWidth: s.innerWidth },
      );
      check(
        `${label} ${state}: 可见 HUD 均未超出视口`,
        s.outOfBounds.length === 0,
        s.outOfBounds,
      );
      check(
        `${label} ${state}: 无未登记 rect 相交`,
        unexpected.length === 0,
        unexpected,
      );
      if (state === 'detail-model') {
        check(
          `${label} detail-model: 详情卡可见且含 3D 舞台`,
          s.detailHidden === false && Boolean(s.regions.detailCard),
          { detailHidden: s.detailHidden, detail: s.regions.detailCard },
        );
      }
    }
    check(`${label}: 无页面错误`, res.pageErrors.length === 0, res.pageErrors);
  }
} catch (err) {
  check('脚本执行', false, String((err && (err.stack || err.message)) || err));
} finally {
  if (browser) await browser.close().catch(() => {});
}

report.ok = failures.length === 0;
writeFileSync(new URL('ui-review.json', OUT), JSON.stringify(report, null, 2));
console.log(
  JSON.stringify(
    {
      ok: report.ok,
      failed: failures,
      totalChecks: checks.length,
      passed: checks.filter((c) => c.ok).length,
      knownDefects: report.viewports.flatMap((v) =>
        Object.entries(v.states).flatMap(([state, s]) =>
          (s.knownOverlaps || []).map((k) => ({
            viewport: `${v.viewport.width}x${v.viewport.height}`,
            state,
            ...k,
          })),
        ),
      ),
    },
    null,
    2,
  ),
);
process.exitCode = report.ok ? 0 : 1;
