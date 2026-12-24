/**
 * demo 离线模式验收（指导文件 §3.6 / §5.15 + 本轮第 2 步契约）。
 *
 * 用法：node scripts/verify-demo.mjs [url]
 * 前置：url 指向已构建的生产服务（dist + server.mjs），脚本自己加 `?verify=1`。
 *
 * 三个断言：
 *   A. 断网 / 禁代理启动 → live 起不来时出黄条，一键切 demo 后 ≥300 架且 chip=DEMO
 *   B. demo 模式冷启动首帧 ≤3000ms、console 0 error
 *   C. live ↔ demo 来回 3 次 → 无残留 rAF / setInterval / 实体，切回 demo 仍 ≥300 架
 *
 * 上游用 connectionrefused 拦截 `/api/*` 模拟"代理缺失"，这是断网现场浏览器
 * 真实看到的错误形态，比返回 502 更接近验收描述。
 */
import { resolveChromeExecutable } from './chrome-exec.mjs';
import { createRequire } from 'node:module';
import { writeFileSync, mkdirSync } from 'node:fs';

const projectRoot = new URL('..', import.meta.url);
const require = createRequire(new URL('package.json', projectRoot));
const puppeteer = require('puppeteer-core');

const { executablePath: EXEC } = resolveChromeExecutable();

const argv = process.argv.slice(2);
const BASE = (
  argv.find((a) => /^https?:/.test(a)) || 'http://127.0.0.1:4312/'
).replace(/\/$/, '');
const OUT = new URL('_logs/', projectRoot);
mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 页面加载前埋钩子：数活跃的 setInterval / rAF 句柄，用于残留判定。 */
const HARNESS = () => {
  const liveIntervals = new Set();
  const liveRafs = new Set();
  const origSetInterval = globalThis.setInterval;
  const origRaf = globalThis.requestAnimationFrame;
  const origClearInterval = globalThis.clearInterval;
  const origCancelRaf = globalThis.cancelAnimationFrame;
  globalThis.setInterval = function (fn, ...rest) {
    const id = origSetInterval.call(globalThis, fn, ...rest);
    liveIntervals.add(id);
    return id;
  };
  // rAF 的 id 执行完即作废，只"登记不注销"会把一次性回调也永久计成活跃，
  // 数字只会单调上涨。必须回调一触发就从活跃集合里摘掉，剩下的才是真残留。
  globalThis.requestAnimationFrame = function (fn, ...rest) {
    let id;
    id = origRaf.call(
      globalThis,
      (t) => {
        liveRafs.delete(id);
        if (typeof fn === 'function') fn(t);
      },
      ...rest,
    );
    liveRafs.add(id);
    return id;
  };
  globalThis.clearInterval = (id) => {
    liveIntervals.delete(id);
    return origClearInterval.call(globalThis, id);
  };
  globalThis.cancelAnimationFrame = (id) => {
    liveRafs.delete(id);
    return origCancelRaf.call(globalThis, id);
  };
  globalThis.__harnessCounts = () => ({
    intervals: liveIntervals.size,
    rafs: liveRafs.size,
  });
};

const launch = () =>
  puppeteer.launch({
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

const waitFor = async (page, fn, { timeout = 60_000, step = 250 } = {}) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await page.evaluate(fn).catch(() => null);
    if (value) return value;
    await sleep(step);
  }
  return null;
};

/**
 * 实体计数与 verify-delivery.mjs 同口径：遍历 `scene.primitives._primitives`
 * 按集合类型分类（billboard 集合有 length/get，模型有 ready）。
 * 必须内联进 `page.evaluate` 的函数体——Node 侧的闭包在页面里不存在。
 */
const ENTITY_COUNTER = `(() => {
  const prims = window.__viewer?.scene?.primitives?._primitives;
  let billboards = 0;
  let models = 0;
  if (Array.isArray(prims)) {
    for (const prim of prims) {
      if (typeof prim?.length === 'number' && typeof prim.get === 'function')
        billboards += prim.length;
      if (prim?.ready !== undefined) models += 1;
    }
  }
  return {
    billboards,
    models,
    primitives: Array.isArray(prims) ? prims.length : null,
    ledger: {
      intervals: window.__ledger?.intervals?.size ?? null,
      rafs: window.__ledger?.rafs?.size ?? null,
    },
  };
})()`;

const snapshot = async (page) => {
  const state = await page.evaluate(() => {
    const stats = window.__flights?.getStats?.() ?? null;
    const banner = document.querySelector('#fallback-banner');
    return {
      chip: document.querySelector('#source-chip')?.textContent?.trim() ?? null,
      chipMode: document.querySelector('#source-chip')?.dataset.mode ?? null,
      banner:
        banner && !banner.hidden ? banner.textContent?.trim() || '' : null,
      state: document.querySelector('#flight-status')?.dataset.state ?? null,
      count: Number(
        document.querySelector('[data-field="count"]')?.textContent ?? '0',
      ),
      freshness:
        document.querySelector('[data-field="freshness"]')?.textContent ?? null,
      mode: stats?.mode ?? window.__flightsDebug?.mode ?? null,
      counts: globalThis.__harnessCounts?.() ?? null,
    };
  });
  return { ...state, ...(await page.evaluate(ENTITY_COUNTER)) };
};

/**
 * 脚本自己把 `/api/*` 掐断，浏览器会为这些被拦的请求打 `Failed to load
 * resource / ERR_CONNECTION_REFUSED`——那是脚本制造的现场，不是被测页面的缺陷。
 */
const isHarnessNoise = (text) =>
  /ERR_CONNECTION_REFUSED|ERR_FAILED|ERR_ABORTED/.test(text) &&
  (/\/api\//.test(text) || /Failed to load resource/.test(text));

const collectConsole = (page, sink) => {
  page.on('console', (m) => {
    if (m.type() === 'error' && !isHarnessNoise(m.text())) sink.push(m.text());
  });
  page.on('pageerror', (e) => {
    if (!isHarnessNoise(String(e))) sink.push(String(e));
  });
};

async function blockUpstream(page) {
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    if (/\/api\//.test(req.url())) {
      req.abort('connectionrefused').catch(() => {});
      return;
    }
    req.continue().catch(() => {});
  });
}

/* ---------------- A. 断网 / 禁代理 → 黄条 → 切 demo ---------------- */
async function checkOfflineFallback() {
  const browser = await launch();
  const page = await browser.newPage();
  const consoleErrors = [];
  collectConsole(page, consoleErrors);
  await page.evaluateOnNewDocument(HARNESS);
  await blockUpstream(page);
  await page.goto(`${BASE}/?verify=1`, { waitUntil: 'domcontentloaded' });

  const bannerShown = await waitFor(
    page,
    () => {
      const node = document.querySelector('#fallback-banner');
      return Boolean(node && !node.hidden);
    },
    { timeout: 45_000 },
  );
  const liveState = await snapshot(page);
  await waitFor(
    page,
    () => typeof window.__flightsDebug?.switchTo === 'function',
    { timeout: 30_000 },
  );
  const switched = await page.evaluate(() =>
    window.__flightsDebug ? window.__flightsDebug.switchTo('demo') : false,
  );
  const online = await waitFor(
    page,
    () => {
      const stats = window.__flights?.getStats?.();
      return stats?.mode === 'demo' && (stats?.count ?? 0) >= 300;
    },
    { timeout: 30_000 },
  );
  const demoState = await snapshot(page);
  await browser.close();

  // 断网时 live 侧如实报 STALE/失败，绝不出现 DEMO；黄条必须自己亮出来，
  // 而不是等用户先发现自己没数据。
  const ok =
    Boolean(bannerShown) &&
    liveState.chip !== 'DEMO' &&
    Boolean(switched) &&
    Boolean(online) &&
    demoState.count >= 300 &&
    demoState.chip === 'DEMO' &&
    demoState.chipMode === 'demo' &&
    (demoState.billboards ?? 0) >= 300;
  return {
    ok,
    bannerShown: Boolean(bannerShown),
    bannerText: liveState.banner,
    liveChip: liveState.chip,
    liveState: liveState.state,
    demoCount: demoState.count,
    demoBillboards: demoState.billboards,
    demoModels: demoState.models,
    demoChip: demoState.chip,
    demoState: demoState.state,
    demoFreshness: demoState.freshness,
    consoleErrors: consoleErrors.slice(0, 8),
  };
}

/* ---------------- B. demo 冷启动 ---------------- */
async function checkDemoColdStart() {
  const browser = await launch();
  const page = await browser.newPage();
  const consoleErrors = [];
  collectConsole(page, consoleErrors);
  await page.evaluateOnNewDocument(HARNESS);
  await blockUpstream(page);
  await page.goto(`${BASE}/?demo=1&verify=1`, {
    waitUntil: 'domcontentloaded',
  });
  const firstFrameMs = await page
    .evaluate(
      () =>
        new Promise((resolve) => {
          const started = performance.now();
          const tick = () => {
            const stats = window.__flights?.getStats?.();
            if ((stats?.count ?? 0) > 0) {
              requestAnimationFrame(() =>
                resolve(Math.round(performance.now() - started)),
              );
              return;
            }
            if (performance.now() - started > 30_000) {
              resolve(-1);
              return;
            }
            setTimeout(tick, 100);
          };
          tick();
        }),
    )
    .catch(() => -1);
  const state = await snapshot(page);
  await browser.close();
  const ok =
    firstFrameMs > 0 &&
    firstFrameMs <= 3000 &&
    state.count >= 300 &&
    state.chip === 'DEMO' &&
    consoleErrors.length === 0;
  return {
    ok,
    firstFrameMs,
    thresholdMs: 3000,
    exceeded: firstFrameMs > 3000,
    count: state.count,
    chip: state.chip,
    freshness: state.freshness,
    consoleErrors: consoleErrors.slice(0, 8),
  };
}

/* ---------------- C. live ↔ demo 来回 3 次 ---------------- */
async function checkSwitchResidue() {
  const browser = await launch();
  const page = await browser.newPage();
  const consoleErrors = [];
  collectConsole(page, consoleErrors);
  await page.evaluateOnNewDocument(HARNESS);
  await blockUpstream(page);
  await page.goto(`${BASE}/?demo=1&verify=1`, {
    waitUntil: 'domcontentloaded',
  });
  await waitFor(
    page,
    () =>
      (window.__flights?.getStats?.()?.count ?? 0) >= 300 &&
      typeof window.__flightsDebug?.switchTo === 'function',
    { timeout: 30_000 },
  );

  const rounds = [];
  let current = 'demo';
  for (let i = 0; i < 6; i++) {
    const next = current === 'demo' ? 'live' : 'demo';
    await page.evaluate((mode) => window.__flightsDebug.switchTo(mode), next);
    await waitFor(
      page,
      () =>
        window.__flightsDebug?.switching === false &&
        window.__flights?.getStats?.()?.mode === window.__flightsDebug?.mode,
      { timeout: 30_000 },
    );
    await sleep(1200);
    const state = await snapshot(page);
    rounds.push({
      to: next,
      chip: state.chip,
      count: state.count,
      mode: state.mode,
      banner: state.banner,
      billboards: state.billboards,
      models: state.models,
      primitives: state.primitives,
      intervals: state.counts?.intervals ?? null,
      rafs: state.counts?.rafs ?? null,
      ledger: state.ledger,
    });
    current = next;
  }
  await browser.close();

  const demoRound = rounds.filter((r) => r.to === 'demo');
  const liveRound = rounds.filter((r) => r.to === 'live');
  const series = rounds.map((r) => r.intervals).filter((n) => n != null);
  const intervalRange = series.length
    ? [Math.min(...series), Math.max(...series)]
    : [0, 0];
  // 断网现场里 `switchTo('live')` 必然起不来，合契约的收尾是**整层重建回 demo**
  // 并弹黄条；留在"没数据也没定时器"的空态才是缺陷。所以 live 轮次断言：
  // 要么真切过去了（chip=LIVE 且有数），要么老老实实回滚到 demo（≥300 架 + 黄条）。
  const liveHonest = liveRound.every(
    (r) =>
      (r.chip?.startsWith('LIVE') && r.count > 0) ||
      (r.mode === 'demo' && r.chip === 'DEMO' && r.count >= 300 && r.banner),
  );
  const demoStable = demoRound.every(
    (r) => r.count >= 300 && r.chip === 'DEMO',
  );
  const billboardSeries = demoRound.map((r) => r.billboards ?? 0);
  const billboardDrift = billboardSeries.length
    ? Math.max(...billboardSeries) - Math.min(...billboardSeries)
    : 0;
  // 每次切换都要成对释放：活跃 setInterval 恒为 1（主轮询），实体数不得随切换次数增长。
  const rafSeries = rounds.map((r) => r.rafs).filter((n) => n != null);
  const rafDrift = rafSeries.length
    ? Math.max(...rafSeries) - Math.min(...rafSeries)
    : 0;
  const primitiveSeries = rounds
    .map((r) => r.primitives)
    .filter((n) => n != null);
  const primitiveDrift = primitiveSeries.length
    ? Math.max(...primitiveSeries) - Math.min(...primitiveSeries)
    : 0;
  const ok =
    demoStable &&
    liveHonest &&
    intervalRange[1] - intervalRange[0] <= 1 &&
    billboardDrift <= 2 &&
    rafDrift <= 2 &&
    primitiveDrift <= 2;
  return {
    ok,
    rounds,
    demoCounts: demoRound.map((r) => r.count),
    demoBillboards: billboardSeries,
    billboardDrift,
    liveRounds: liveRound.map((r) => ({
      chip: r.chip,
      count: r.count,
      mode: r.mode,
      banner: r.banner,
    })),
    intervalRange,
    rafRange: rafSeries.length
      ? [Math.min(...rafSeries), Math.max(...rafSeries)]
      : [0, 0],
    rafDrift,
    primitiveDrift,
    consoleErrors: consoleErrors.slice(0, 8),
  };
}

const report = {
  generatedAt: new Date().toISOString(),
  base: BASE,
  offlineFallback: await checkOfflineFallback(),
  demoColdStart: await checkDemoColdStart(),
  switchResidue: await checkSwitchResidue(),
};
report.verdict = Object.values(report)
  .filter((v) => v && typeof v === 'object' && 'ok' in v)
  .every((v) => v.ok);
writeFileSync(
  new URL('demo.json', OUT),
  JSON.stringify(report, null, 2),
  'utf8',
);
console.log(JSON.stringify(report, null, 2));
/* P0-2：verdict=false 即 exit 1，chrome/ego 出口一致。 */
process.exitCode = report.verdict ? 0 : 1;
