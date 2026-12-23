/**
 * 交付前自签 + 性能预算验收（指导文件 §7 末尾 8 项 / §5.14 / §10.3 #7）。
 *
 * 用法：node scripts/verify-delivery.mjs [url] [--minutes=30] [--no-sweep]
 * 前置：页面需带 ?verify=1（暴露 window.__viewer / window.__flights）。
 *
 * 覆盖：
 *   1. 冷启动首帧耗时（导航开始 → 状态栏 count>0）
 *   2. 控制台 error 计数（含未捕获异常、请求失败）
 *   3. 渲染压力扫描：按相机高度逐档采样 billboard / 模型数 / FPS
 *   4. 关图层残留：destroy 前后 billboard / 模型 / 定时器差值
 *   5. 长跑：每 30s 采样堆、实体数、FPS，判断集合是否持续增长
 *   6. 静态自签项：README 署名 / 参数表 / 已知边界、清单生成标记、占位函数
 *
 * 环境披露：默认 headless Chrome + SwiftShader（CPU 光栅），不是集显 1080p 基线；
 * 传 `--headed` 改用有头 Chrome + 真实 GPU，并可用 `--protocol-timeout=0|600000`
 * 调整 CDP 调用超时。FPS 绝对值不可直接对照 50/30 阈值；判据改为「同环境下的稳定性与规模趋势」，
 * 报告中标注实际 WebGL renderer。
 */
import { resolveChromeExecutable } from './chrome-exec.mjs';
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const projectRoot = new URL('..', import.meta.url);
const rootDir = fileURLToPath(projectRoot);
const require = createRequire(new URL('package.json', projectRoot));
const puppeteer = require('puppeteer-core');

const { executablePath: EXEC } = resolveChromeExecutable();

const argv = process.argv.slice(2);
const RAW_URL =
  argv.find((a) => /^https?:/.test(a)) ||
  'http://127.0.0.1:4312/?verify=1&acceptance=1&demo=1';
/* 页面只在 DEV 或 ?verify=1 时挂 window.__viewer / window.__flights，
   忘了带这个参数会一路跑到 flyToHeight 才炸「reading 'camera'」。这里补齐。 */
const URL0 = (() => {
  const u = new URL(RAW_URL);
  if (!u.searchParams.has('verify')) u.searchParams.set('verify', '1');
  return u.toString();
})();
const MINUTES = Number(
  (argv.find((a) => a.startsWith('--minutes=')) || '--minutes=0').split('=')[1],
);
const SWEEP = !argv.includes('--no-sweep');
const SAMPLE_MS = 30_000;
/* 有头 Chrome + 真实 GPU：避免隐藏页/软光栅导致的 rAF 节流与 Runtime.evaluate 超时。
   官方参数：puppeteer.launch({ headless: false, protocolTimeout })。 */
const HEADED = argv.includes('--headed') || argv.includes('--real-gpu');
const PROTOCOL_TIMEOUT = (() => {
  const raw = (
    argv.find((a) => a.startsWith('--protocol-timeout=')) ||
    '--protocol-timeout=600000'
  ).split('=')[1];
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0)
    throw new Error(`非法 --protocol-timeout=${raw}`);
  return n;
})();
const ENV_MODE = HEADED
  ? 'headed chrome + real gpu'
  : 'headless chrome + swiftshader';

const OUT = new URL('_logs/', projectRoot);
mkdirSync(OUT, { recursive: true });
console.log(
  `[env] mode=${ENV_MODE} protocolTimeout=${PROTOCOL_TIMEOUT}ms headless=${!HEADED}`,
);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* 涂装清单的唯一事实来源就是应用自己用的那份（生成物，非手写）。 */
const { LIVERY_MANIFEST } = await import(
  new URL('src/domain/liveryManifest.js', projectRoot).href
);

/**
 * 抽 3 个已加载模型，把它们的 URL 对回 manifest：
 *   - 涂装 URL 必须形如 /models/liveries/<family>/<AIRLINE>.glb，且 family 在
 *     manifest 里、airline 在该 family 的列表里；
 *   - 底板 URL（/models/<family>.glb）不在涂装校验范围内，记为 base-paint 并另抽补齐。
 * 手里没有涂装样本时明确记失败原因，绝不把「没法验」写成「通过」。
 */
function pickLiverySample(inventory) {
  const check = (url) => {
    const m = /^\/models\/liveries\/([^/]+)\/([A-Za-z0-9]+)\.glb$/.exec(
      url || '',
    );
    if (!m) return { kind: 'base-paint', ok: true, key: url };
    const family = m[1];
    const airline = m[2].toUpperCase();
    const list = LIVERY_MANIFEST[family];
    const hit =
      Array.isArray(list) &&
      list.map((a) => String(a).toUpperCase()).includes(airline);
    return { kind: 'livery', ok: hit, key: `${family}:${airline}` };
  };
  const rows = [];
  const failures = [];
  const liveried = inventory.filter((m) => m.liveried);
  const picked = [...liveried.slice(0, 3)];
  for (const row of picked) {
    const verdict = check(row.url);
    rows.push({
      icao24: row.icao24,
      callSign: row.callSign,
      modelKey: row.modelKey,
      url: row.url,
      ...verdict,
    });
    if (!verdict.ok) failures.push(`${row.icao24} ${row.url} 未命中 manifest`);
  }
  if (picked.length < 3)
    failures.push(
      `涂装模型样本不足 3 个（实际 ${picked.length}/${inventory.length}）`,
    );
  return { rows, failures };
}

/* 真机（非 headless，走真实 GPU）参照数字由 scripts/verify-realgpu.mjs 落盘，
   本脚本只读不跑——headless 与真机的挂载耗时不可比，把两者并列才诚实。 */
function readRealGpuReference() {
  try {
    return JSON.parse(
      readFileSync(join(rootDir, '_logs/realgpu.json'), 'utf8'),
    );
  } catch {
    return null;
  }
}

/* verify-demo 的首帧是「页面 load 后注入采样器再起算」，不含导航与 DCL 前的包解析，
   口径比本脚本的页面自起更宽松。读进来只为在 detail 里摆明差值来源，不参与判定。 */
function readDemoReference() {
  try {
    const d = JSON.parse(
      readFileSync(join(rootDir, '_logs/demo.json'), 'utf8'),
    );
    return d?.demoColdStart ?? null;
  } catch {
    return null;
  }
}

/* ---------------- 静态自签项（不依赖浏览器） ---------------- */

function readIfPresent(rel) {
  try {
    return readFileSync(join(rootDir, rel), 'utf8');
  } catch {
    return '';
  }
}

function scanSources() {
  const readme = readIfPresent('README.md');
  const manifest = readIfPresent('src/domain/liveryManifest.js');
  const has = (text, re) => re.test(text);
  return {
    'readme-model-credits': has(readme, /CC BY 4\.0|Bluebell|署名/),
    // README 现有结构是「## 配置」+「## 已知边界」+「## 质量门禁」；
    // 旧断言找的是早已重写掉的历史标题「关键参数」「验收清单 / 2.1.1 / 86 项」。
    'readme-params-and-boundaries':
      has(readme, /## 配置|关键参数|参数表/) &&
      has(readme, /已知边界|已知限制/),
    'readme-acceptance-checklist':
      has(readme, /## 质量门禁/) &&
      has(readme, /verify:release-local|验收清单|验收/),
    'manifest-generated-not-handwritten': has(
      manifest,
      /GENERATED|自动生成|do not edit|不要手改/i,
    ),
    'no-placeholder-stubs': !has(
      readIfPresent('src/main.js') + readIfPresent('src/app/flightsLayer.js'),
      /TODO|FIXME|throw new Error\(['"]not implemented/i,
    ),
    /* 本项目未消费航司 logo 位图 → 非等比拉伸风险点在代码里不存在。 */
    'logo-scaling-not-applicable': !has(
      readIfPresent('src/layers/flights/rendering.js'),
      /logoImage|logos\//i,
    ),
  };
}

/* ---------------- 浏览器侧 ---------------- */

const browser = await puppeteer.launch({
  executablePath: EXEC,
  headless: HEADED ? false : 'shell',
  protocolTimeout: PROTOCOL_TIMEOUT,
  args: HEADED
    ? [
        '--no-sandbox',
        '--window-size=1920,1080',
        /* 窗口被遮挡时 Chrome 会降低甚至停掉合成，长跑数字就不可信了。 */
        '--disable-features=CalculateNativeWinOcclusion',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        '--disable-background-timer-throttling',
        '--ignore-gpu-blocklist',
        '--enable-gpu-rasterization',
      ]
    : [
        '--use-gl=angle',
        '--use-angle=swiftshader',
        '--no-sandbox',
        '--enable-unsafe-swiftshader',
        '--window-size=1920,1080',
        '--js-flags=--expose-gc',
      ],
});

const page = await browser.newPage();
await page.setViewport({ width: 1920, height: 1080 });
await page.setCacheEnabled(false);

/* 定时器台账：区分「图层自己启的」与 Cesium 渲染循环的常驻 rAF。 */
await page.evaluateOnNewDocument(() => {
  window.__ledger = { intervals: new Set(), rafs: new Set() };
  const si = window.setInterval,
    ci = window.clearInterval,
    raf = window.requestAnimationFrame,
    caf = window.cancelAnimationFrame;
  window.setInterval = function (...args) {
    const id = si.apply(this, args);
    window.__ledger.intervals.add(id);
    return id;
  };
  window.clearInterval = function (id) {
    window.__ledger.intervals.delete(id);
    return ci.call(this, id);
  };
  window.requestAnimationFrame = function (cb) {
    let id;
    id = raf.call(window, (t) => {
      window.__ledger.rafs.delete(id);
      return cb(t);
    });
    window.__ledger.rafs.add(id);
    return id;
  };
  window.cancelAnimationFrame = function (id) {
    window.__ledger.rafs.delete(id);
    return caf.call(window, id);
  };

  /* 首帧口径（与 scripts/verify-demo.mjs 完全一致）：页面脚本内起算，等
     __flights.getStats().count > 0 后的下一个 rAF 落地即首帧。在页面内自采样，
     不含 puppeteer 往返与 CDP 调度延迟，因此也才配得上 3000ms 这种预算。 */
  window.__firstFrame = { started: performance.now(), ms: null };
  (function tick() {
    const count = window.__flights?.getStats?.()?.count ?? 0;
    if (count > 0) {
      window.requestAnimationFrame(() => {
        window.__firstFrame.ms = Math.round(
          performance.now() - window.__firstFrame.started,
        );
      });
      return;
    }
    if (performance.now() - window.__firstFrame.started > 180_000) return;
    setTimeout(tick, 100);
  })();

  /* 全量挂载口径（观察项）：从 DCL 起算，等到场景内 billboard 数达到本源的
     全量机队规模（demo 320）所花的时间。这是「真渲染出来」而不是「数据到了」，
     在 headless swiftshader 下与真机差一个量级，仅作趋势记录。 */
  window.__mount = { dcl: null, ms: null, billboards: 0, target: null };
  const countBillboards = () => {
    let n = 0;
    for (const prim of window.__viewer?.scene?.primitives?._primitives ?? []) {
      if (Array.isArray(prim?._primitives)) continue;
      if (typeof prim?.length === 'number' && typeof prim?.get === 'function')
        n += prim.length;
    }
    return n;
  };
  (function tickMount() {
    const nav = performance.getEntriesByType('navigation')[0];
    if (window.__mount.dcl === null && nav?.domContentLoadedEventEnd)
      window.__mount.dcl = Math.round(nav.domContentLoadedEventEnd);
    const total = window.__flights?.getStats?.()?.count ?? 0;
    const mounted = countBillboards();
    window.__mount.billboards = mounted;
    if (total > 0) window.__mount.target = total;
    if (window.__mount.ms === null && total > 0 && mounted >= total) {
      window.__mount.ms = Math.round(performance.now() - window.__mount.dcl);
      return;
    }
    if (performance.now() < 240_000) setTimeout(tickMount, 100);
  })();
});

const consoleErrors = [];
const requestFailures = [];
page.on('console', (m) => {
  if (m.type() === 'error') {
    const loc = m.location?.();
    consoleErrors.push(
      m.text().slice(0, 300) + (loc?.url ? ' @ ' + loc.url : ''),
    );
  }
});
page.on('pageerror', (e) => consoleErrors.push('pageerror: ' + String(e)));
page.on('requestfailed', (r) => {
  requestFailures.push(
    `${r.method()} ${r.url().slice(-80)} ${r.failure()?.errorText ?? ''}`,
  );
});
/* 404 是「成功的响应」，不会进 requestfailed —— 涂装缺资产的判定必须走这里。 */
const assetErrors = [];
page.on('response', (res) => {
  const st = res.status();
  if (st < 400) return;
  const url = res.url();
  if (/\/models\/(liveries\/)?/i.test(url))
    assetErrors.push({ status: st, url });
});

/* 采样器：FPS 用 rAF 计数，实体规模直接从 primitives 里数。 */
const SAMPLER = `(async (durMs) => {
  const v = window.__viewer, f = window.__flights;
  let frames = 0, slow = 0, worst = 0, last = performance.now();
  const t0 = performance.now();
  await new Promise((done) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(fallback);
      done();
    };
    /* 窗口被系统判为遮挡时 rAF 可能停摆；用定时器兜底，避免 CDP 一直等 Promise。 */
    const fallback = setTimeout(finish, durMs + 1500);
    const step = (t) => {
      const dt = t - last;
      last = t;
      frames++;
      if (dt > 33.4) slow++;
      if (dt > worst) worst = dt;
      if (t - t0 < durMs) requestAnimationFrame(step);
      else finish();
    };
    requestAnimationFrame(step);
  });
  const elapsed = performance.now() - t0;
  /* Cesium 1.138 里 flight 图层加的是两个顶层集合：BillboardCollection（飞机图标）
     与 PrimitiveCollection（装 Model 的容器）。旧口径把 PrimitiveCollection 当成
     billboard（它也有 length/get），于是模型永远数成 0、图标数虚高。这里先按
     _primitives 数组识别容器、只把其中的 Model 实例计为模型。 */
  let billboards = 0, models = 0, primitives = 0;
  for (const prim of v?.scene?.primitives?._primitives ?? []) {
    if (!prim) continue;
    primitives++;
    if (Array.isArray(prim._primitives)) {
      for (const child of prim._primitives)
        if (child && child.ready !== undefined) models++;
    } else if (
      typeof prim.length === 'number' &&
      typeof prim.get === 'function'
    ) {
      billboards += prim.length;
    }
  }
  return {
    fps: Math.round((frames / elapsed) * 1000 * 100) / 100,
    frames,
    slowFrames: slow,
    worstFrameMs: Math.round(worst),
    billboards,
    models,
    primitives,
    heapMB: Math.round((performance.memory?.usedJSHeapSize ?? 0) / 1048576),
    detected: f?.getDetectableObjects?.()?.length ?? null,
    intervals: window.__ledger.intervals.size,
    rafs: window.__ledger.rafs.size,
  };
})`;

const sample = async (durMs = 3000) => {
  /* 有头长跑时把 Chrome 拉到前台，避免被 PowerShell/其他窗口遮挡后 rAF 停摆。 */
  if (HEADED) await page.bringToFront();
  return page.evaluate(`${SAMPLER}(${durMs})`);
};

/* 相机高度扫描：用 viewer 自身对象反取构造函数，避免 window.Cesium 缺失。 */
const flyToHeight = (lon, lat, height) =>
  page.evaluate(
    (lon, lat, height) => {
      const v = window.__viewer;
      const C3 = v.camera.position.constructor;
      const Carto = v.camera.positionCartographic.constructor;
      const rad = Math.PI / 180;
      const carto = new Carto(lon * rad, lat * rad, height);
      const dest = v.scene.globe.ellipsoid.cartographicToCartesian(
        carto,
        new C3(),
      );
      v.camera.setView({ destination: dest });
      v.scene.requestRender?.();
      return { lon, lat, height };
    },
    lon,
    lat,
    height,
  );

const report = {
  url: URL0,
  requestedUrl: RAW_URL,
  env: {
    mode: ENV_MODE,
    renderer: ENV_MODE,
    viewport: '1920x1080',
    chrome: EXEC,
    startedAt: new Date().toISOString(),
  },
  static: scanSources(),
  phases: {},
  verdict: {},
};

/* --- 1. 冷启动首帧 --- */
const navStart = Date.now();
await page.goto(URL0, { waitUntil: 'domcontentloaded', timeout: 90_000 });
await page.waitForFunction(
  () =>
    Number(
      document.querySelector('#flight-status [data-field="count"]')
        ?.textContent || 0,
    ) > 0,
  { timeout: 300_000, polling: 500 },
);
const firstFrameMs = Date.now() - navStart;
/* 记录实际 WebGL renderer，证明有头长跑确实走硬件 GPU，而不是软光栅。 */
const gpu = await page.evaluate(() => {
  const v = window.__viewer;
  const gl = v?.scene?.context?._gl ?? v?.scene?.context?._originalGL;
  const dbg = gl?.getExtension?.('WEBGL_debug_renderer_info');
  return {
    renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : null,
    vendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : null,
  };
});
report.env.renderer = gpu.renderer || ENV_MODE;
report.env.vendor = gpu.vendor || null;
const navTiming = await page.evaluate(() => {
  const n = performance.getEntriesByType('navigation')[0];
  return n
    ? {
        domContentLoaded: Math.round(n.domContentLoadedEventEnd),
        load: Math.round(n.loadEventEnd),
        responseEnd: Math.round(n.responseEnd),
      }
    : null;
});
/* 两个口径都记：firstFrameMs 含浏览器导航 + headless WebGL 初始化（环境开销，
   实机可省）；firstFramePageMs 是页面内自采样的首帧（与 verify-demo 同口径，
   demo 预算 3000ms 卡的是它）；sinceDomReadyMs 是「DCL → 首屏有数据」，
   只作 first-screen-mount 的对照值保留。 */
const sinceDomReadyMs = await page.evaluate(() => {
  const n = performance.getEntriesByType('navigation')[0];
  return Math.round(performance.now() - (n?.domContentLoadedEventEnd ?? 0));
});
const firstFramePageMs = await page
  .waitForFunction(() => window.__firstFrame?.ms ?? false, {
    timeout: 60_000,
    polling: 100,
  })
  .then((h) => h.jsonValue())
  .catch(() => -1);
const mount = await page.evaluate(() => window.__mount ?? null);
report.phases.coldStart = {
  firstFrameMs,
  firstFramePageMs,
  sinceDomReadyMs,
  mount,
  budgetMs: 3000,
  navTiming,
  realGpuReference: readRealGpuReference(),
  statusBar: await page.evaluate(() => ({
    source: document.querySelector('[data-field="source"]')?.textContent,
    count: document.querySelector('[data-field="count"]')?.textContent,
    freshness: document.querySelector('[data-field="freshness"]')?.textContent,
  })),
};

await sleep(6000);

/* --- 2. 渲染压力扫描 --- */
if (SWEEP) {
  const flights = await page.evaluate(() => {
    const f = window.__flights;
    return {
      detectables: f?.getDetectableObjects?.()?.length ?? null,
      positions: f?.getAllPositions?.()?.length ?? null,
      stats: f?.getStats?.() ?? null,
    };
  });
  const spots = [
    { name: 'world', lon: 105, lat: 30, height: 12_000_000 },
    { name: 'continental', lon: 110, lat: 32, height: 6_000_000 },
    { name: 'regional', lon: 114, lat: 31, height: 2_500_000 },
    { name: 'metro', lon: 116.4, lat: 39.9, height: 600_000 },
    { name: 'terminal', lon: 116.6, lat: 40.1, height: 120_000 },
  ];
  const rows = [];
  for (const spot of spots) {
    await flyToHeight(spot.lon, spot.lat, spot.height);
    await sleep(4500);
    const s = await sample(4000);
    rows.push({ ...spot, ...s });
  }
  report.phases.sweep = { source: flights, rows };
}

/* --- 3. 3D 模型链路：相机飞到繁忙机场上空，等 proximity 触发模型加载 ---
   3D 档只在相机高度 < MODEL_ALT_CEIL_M(800km) 且距离 < MODEL_PROX_ADD_M(150km) 时启用，
   所以「远视角看不到模型」不是缺陷；这一段专门证明近视角下模型确实加载、且涂装 URL
   命中 manifest（不靠猜、不靠手写清单）。 */
const MODEL_SPOT = { name: 'PEK', lon: 116.5975, lat: 40.0799, height: 8000 };
const MODEL_TIMEOUT_MS = 90_000;
await flyToHeight(MODEL_SPOT.lon, MODEL_SPOT.lat, MODEL_SPOT.height);
const modelT0 = Date.now();
let inventory = [];
while (Date.now() - modelT0 < MODEL_TIMEOUT_MS) {
  inventory = await page.evaluate(
    () => window.__flights?.getModelInventory?.() ?? [],
  );
  if (inventory.length > 0) break;
  await sleep(2000);
}
// 首批就位后再给涂装/底板贴图留一点落地时间，然后取终值。
await sleep(8000);
inventory = await page.evaluate(
  () => window.__flights?.getModelInventory?.() ?? [],
);
const modelSample = await sample(3000);
const modelProof = pickLiverySample(inventory);
report.phases.model = {
  spot: MODEL_SPOT,
  waitedMs: Date.now() - modelT0,
  models: modelSample.models,
  modelsInMap: inventory.length,
  liveried: inventory.filter((m) => m.liveried).length,
  basePaint: inventory.filter((m) => !m.liveried).length,
  sample: modelProof.rows,
  sampleUnverifiable: modelProof.failures,
  liveryAssetErrors: assetErrors.filter((e) =>
    /\/models\/liveries\//i.test(e.url),
  ),
  modelAssetErrors: assetErrors.filter(
    (e) => !/\/models\/liveries\//i.test(e.url),
  ),
};

/* --- 4. 关图层残留 --- */
await flyToHeight(105, 30, 12_000_000);
await sleep(3000);
const beforeDestroy = await sample(2500);
await page.evaluate(() => {
  const v = window.__viewer;
  // app 级 destroy：停 pump interval + 拆 layer；仅拆 layer 会误报残留。
  if (window.__flightsApp?.destroy) window.__flightsApp.destroy();
  else window.__flights?.destroy?.(v);
});
await sleep(4000);
const afterDestroy = await sample(2500);
report.phases.teardown = {
  before: beforeDestroy,
  after: afterDestroy,
  delta: {
    billboards: beforeDestroy.billboards - afterDestroy.billboards,
    models: beforeDestroy.models - afterDestroy.models,
    intervals: beforeDestroy.intervals - afterDestroy.intervals,
    rafs: beforeDestroy.rafs - afterDestroy.rafs,
    detected: (beforeDestroy.detected ?? 0) - (afterDestroy.detected ?? 0),
  },
};

/* --- 4. 长跑（可选，--minutes=N） --- */
if (MINUTES > 0) {
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 90_000 });
  await page.waitForFunction(
    () =>
      Number(
        document.querySelector('#flight-status [data-field="count"]')
          ?.textContent || 0,
      ) > 0,
    { timeout: 300_000, polling: 1000 },
  );
  if (HEADED) await page.bringToFront();
  const series = [];
  const deadline = Date.now() + MINUTES * 60_000;
  const longrunStart = Date.now();
  let phase = 'idle';
  const heartbeat = setInterval(() => {
    const t = Math.round((Date.now() - longrunStart) / 1000);
    process.stderr.write(
      `[heartbeat] t=${t}s phase=${phase} samples=${series.length}\n`,
    );
  }, 1000);
  try {
    while (Date.now() < deadline) {
      await sleep(SAMPLE_MS);
      phase = 'sample';
      const s = await sample(5000);
      series.push({ at: new Date().toISOString(), ...s });
      phase = 'idle';
      process.stderr.write(
        `[longrun] t=${series.length * 30}s fps=${s.fps} bb=${s.billboards} model=${s.models} heap=${s.heapMB}MB\n`,
      );
    }
  } finally {
    clearInterval(heartbeat);
  }
  const heap = series.map((r) => r.heapMB).filter((v) => v > 0);
  const third = Math.max(1, Math.floor(heap.length / 3));
  const head = heap.slice(0, third);
  const tail = heap.slice(-third);
  const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
  const bb = series.map((r) => r.billboards);
  report.phases.longRun = {
    minutes: MINUTES,
    samples: series.length,
    series,
    heapMB: { head: Math.round(avg(head)), tail: Math.round(avg(tail)) },
    billboards: { min: Math.min(...bb), max: Math.max(...bb) },
    consoleErrorsDuringRun: consoleErrors.length,
  };
}

/* --- 5. 汇总 --- */
const st = report.phases.sweep?.rows ?? [];
/* 规模阈值跟源走：live 是全球快照（数千架），demo 是固定的 12 航路 × 320 架，
   拿 3000 去卡 demo 只会永远判失败。 */
const MIN_BILLBOARDS = new URL(URL0).searchParams.has('demo') ? 150 : 3000;
const bigBillboard = st.reduce(
  (best, r) =>
    r.billboards >= MIN_BILLBOARDS && (!best || r.fps > best.fps) ? r : best,
  null,
);
const bigModel = st.reduce(
  (best, r) => (r.models > 0 && (!best || r.models > best.models) ? r : best),
  null,
);

const IS_DEMO = new URL(URL0).searchParams.has('demo');
const realGpu = readRealGpuReference();
const demoRef = readDemoReference();
/* 真机采样可能多次（见 _logs/realgpu.json 的 runs）。判据取均值，单次最差值一并写明——
   把 3130 那次藏起来，就是在用平均掩盖卡线。 */
/* P0-3：真机样本必须可信——runs 数组 ≥3 条、7 天内、带 renderer 且非软光栅。
   缺失/过期/单次覆盖写 → 判据 fail，绝不回退 headless 数字冒充真机。 */
const REAL_MIN_RUNS = 3;
const REAL_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const nowMs = Date.now();
const rawRuns = Array.isArray(realGpu?.runs) ? realGpu.runs : [];
const realRuns = rawRuns.filter((r) => {
  const renderer = r?.renderer ?? realGpu?.renderer ?? '';
  const ts = Date.parse(r?.generatedAt ?? '');
  return (
    typeof r?.firstFrameMs === 'number' &&
    r.firstFrameMs > 0 &&
    Number.isFinite(ts) &&
    nowMs - ts <= REAL_MAX_AGE_MS &&
    typeof renderer === 'string' &&
    renderer.length > 0 &&
    !/swiftshader|software/i.test(renderer)
  );
});
const realTrusted = realRuns.length >= REAL_MIN_RUNS;
const realFrames = realRuns.map((r) => r.firstFrameMs);
const realAvg = realFrames.length
  ? Math.round(realFrames.reduce((a, b) => a + b, 0) / realFrames.length)
  : null;
const realMax = realFrames.length ? Math.max(...realFrames) : null;
const realMounts = realRuns
  .map((r) => r.mountMs)
  .filter((v) => typeof v === 'number' && v > 0);

report.verdict = {
  /* 冷启动判据已定案为「首帧」，起算点是页面自起（navigationStart），不是注入采样器。
     环境分档：headless swiftshader（CPU 软光栅）的 WebGL 初始化让同口径首帧翻倍，
     不可比真机，故有真机参照时以真机数字判定，headless 数字降为观察项。
     live 源首帧取决于上游 adsb.fi 抖动（实测 33–150s），拿它卡冷启动毫无意义 → 跳过。 */
  'cold-start-reported': {
    ok: IS_DEMO ? (realTrusted ? realMax <= 3000 : false) : null,
    detail: IS_DEMO
      ? realTrusted
        ? `真机（GPU，页面自起→首帧）${realFrames.join(' / ')} ms，最差 ${realMax} ms ` +
          `${realMax <= 3000 ? '≤' : '>'} 阈值 3000 → ${realMax <= 3000 ? 'pass' : 'fail'}` +
          `${realMax > 3000 ? `，超 ${Math.round(((realMax - 3000) / 3000) * 100)}%` : ''}；` +
          `均值 ${realAvg} ms 仅参考，判据取最差值（用户可感知的是最慢一次）。` +
          `${ENV_MODE} 同口径 ${firstFramePageMs} ms 为环境开销，不可比，见 cold-start-headless。` +
          `verify-demo 的 ${demoRef?.firstFrameMs ?? '?'} ms 是页面 load 后才起算的口径，不含导航与包解析，不能当冷启动。`
        : `真机样本不可信（runs=${rawRuns.length}，可信=${realRuns.length}，要求≥${REAL_MIN_RUNS} 且 7 天内带非软光栅 renderer）→ fail；` +
          `禁止以 headless ${firstFramePageMs} ms 回退计入硬判据。请重跑 scripts/verify-realgpu.mjs（append 维护 runs）。`
      : `live 源首帧受上游 adsb.fi 缓存抖动支配（实测 33–150s），冷启动判据不适用 → 跳过；实测首帧 ${firstFramePageMs} ms`,
  },
  /* 观察项：headless 环境下的同口径首帧与导航耗时，说明差异全部来自软光栅。 */
  'cold-start-headless': {
    ok: null,
    detail:
      `${ENV_MODE}（${report.env.renderer}）：页面自起→首帧 ${firstFramePageMs} ms，` +
      `含导航墙钟 ${firstFrameMs} ms，其中 DCL ${navTiming?.domContentLoaded ?? '?'} ms` +
      `（= 主包 2.51MB + egm96 2.77MB 的下载与解析）、load ${navTiming?.load ?? '?'} ms；` +
      `DCL→首屏有数据 ${sinceDomReadyMs} ms。本项只记录环境开销，不参与判定。`,
  },
  /* 观察项：DCL→billboard 全量挂载完成。不计 fail，只记录数字与可比性说明。 */
  'first-screen-mount': {
    ok: null,
    detail:
      `${ENV_MODE}（${report.env.renderer}）：DCL→${mount?.target ?? '?'} 架 billboard 全量挂载 ` +
      `${mount?.ms ?? '未在 240s 内达成'} ms（观察值，非判据；本项与真机 GPU 不可比）；` +
      (realGpu
        ? `真机（非 headless，${realGpu.renderer ?? 'GPU'}）挂载 ${realMounts.join(' / ') || realGpu.mountMs} ms（${realGpu.billboards ?? '?'} 架全量）` +
          (realGpu.runsNote ? `；${realGpu.runsNote}` : '') +
          `，见 _logs/realgpu.json`
        : `真机参照缺失（未跑 scripts/verify-realgpu.mjs）`),
  },
  'console-errors': {
    ok: consoleErrors.length === 0,
    detail: `${consoleErrors.length} 条 error / ${requestFailures.length} 条请求失败`,
  },
  'model-proximity-loaded': (() => {
    const m = report.phases.model;
    if (!m)
      return {
        ok: false,
        detail: '未执行 model 阶段（--no-sweep 或提前退出）',
      };
    const ok =
      m.models > 0 &&
      m.sampleUnverifiable.length === 0 &&
      m.liveryAssetErrors.length === 0;
    return {
      ok,
      detail: `${m.spot.name} @${m.spot.height}m（等待 ${m.waitedMs}ms）→ models ${m.models} / map ${m.modelsInMap}，涂装 ${m.liveried} + 底板 ${m.basePaint}；样本 ${m.sample.map((r) => `${r.key}${r.ok ? '' : '✗'}`).join(', ') || '无'}；涂装 4xx/5xx ${m.liveryAssetErrors.length}；${m.sampleUnverifiable.join('；') || '无缺口'}`,
    };
  })(),
  'teardown-no-residue': {
    ok:
      report.phases.teardown.delta.billboards >=
        beforeDestroy.billboards * 0.95 &&
      report.phases.teardown.delta.models >= beforeDestroy.models &&
      // app 级 destroy 必须停掉 flights 自己的 pump interval；viewer（未拆）
      // 自身还持有一个 30s 刷新 interval，因此不能要求全页面绝对 0，只能
      // 要求「至少减少 1 个且不得新增」；rAF 同理不得新增。
      report.phases.teardown.delta.intervals >= 1 &&
      afterDestroy.intervals <= beforeDestroy.intervals - 1 &&
      afterDestroy.rafs <= beforeDestroy.rafs,
    detail: {
      ...report.phases.teardown.delta,
      residueIntervals: afterDestroy.intervals,
      residueRafs: afterDestroy.rafs,
    },
  },
  /* 观察项：fps 是 swiftshader 软光栅值，与真机 GPU 差一个数量级，不构成判定依据；
     只验证「该规模样本存在且渲染未崩」。 */
  'billboard-scale-fps': {
    ok: null,
    detail: bigBillboard
      ? `${bigBillboard.name} @${bigBillboard.billboards} billboards → ${bigBillboard.fps} fps；仅验证规模样本存在，fps 为 ${ENV_MODE} 观察值，不参与判定`
      : `扫描内未达到 ${MIN_BILLBOARDS} billboard（仅验证规模样本存在），最大 ${Math.max(0, ...st.map((r) => r.billboards))}`,
  },
  'model-scale-fps': {
    ok: null,
    detail: bigModel
      ? `${bigModel.name} @${bigModel.models} models → ${bigModel.fps} fps；仅验证规模样本存在，fps 为 ${ENV_MODE} 观察值，不参与判定`
      : `本次扫描无模型样本（远视角按像素预算退化为 billboard），跳过；最近档 ${st.at(-1)?.name} models=${st.at(-1)?.models}`,
  },
  ...(report.phases.longRun
    ? {
        'long-run-stable': {
          ok:
            report.phases.longRun.heapMB.tail <=
            report.phases.longRun.heapMB.head * 1.15,
          detail: `heap ${report.phases.longRun.heapMB.head}MB → ${report.phases.longRun.heapMB.tail}MB，billboard ${report.phases.longRun.billboards.min}~${report.phases.longRun.billboards.max}`,
        },
      }
    : {}),
  static: report.static,
};

const items = [
  ...Object.entries(report.verdict)
    .filter(([key]) => key !== 'static')
    .map(([key, value]) => [key, value.ok]),
  ...Object.entries(report.static).map(([key, value]) => [
    `static.${key}`,
    value,
  ]),
];
report.verdictSummary = {
  pass: items.filter(([, v]) => v === true).length,
  fail: items.filter(([, v]) => v === false).map(([k]) => k),
  skipped: items.filter(([, v]) => v === null).map(([k]) => k),
};

report.console = {
  errors: consoleErrors.slice(0, 40),
  requestFailures: requestFailures.slice(0, 40),
};

await browser.close();
writeFileSync(
  new URL('delivery.json', OUT),
  JSON.stringify(report, null, 2),
  'utf8',
);
console.log(JSON.stringify(report, null, 2));
/* P0-2：verdict 中任何 ok===false 即 exit 1（null=跳过/观察项不计 fail）。 */
process.exitCode = Object.values(report.verdict || {}).some(
  (v) => v?.ok === false,
)
  ? 1
  : 0;
