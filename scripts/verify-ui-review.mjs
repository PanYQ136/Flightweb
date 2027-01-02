/**
 * 六视口 × 13 状态 UI 浮层矩形审查（?demo=1&verify=1，生产构建 + server.mjs）。
 *
 * 用法：node scripts/verify-ui-review.mjs [baseUrl]
 * 前置：`SKIP_PUBLIC=1 npx vite build` 后运行 `node server.mjs`（默认 127.0.0.1:4325）。
 * 第六视口 iphone17pro-402 通过 CDP Emulation.setSafeAreaInsetsOverride 注入
 * 402×874 + 安全区 top 62 / bottom 34（iPhone 17 Pro 逻辑视口），审查顶部 HUD 避让灵动岛、
 * 底部卡片避让 Home Indicator 与详情卡展开后的 max-height 收敛。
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
 * 零白名单：任意两块可见 HUD 区域 rect 相交都会判失败（2027-01-02 UI 基线清零后）。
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
  {
    name: 'iphone17pro-402',
    width: 402,
    height: 874,
    safeArea: { top: 62, bottom: 34, left: 0, right: 0 },
  },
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

function isKnownOverlap() {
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
  if (viewport.safeArea) {
    const client = await page.createCDPSession();
    await client.send('Emulation.setSafeAreaInsetsOverride', {
      insets: viewport.safeArea,
    });
  }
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
    const label = `${viewport.name} ${viewport.width}×${viewport.height}`;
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
