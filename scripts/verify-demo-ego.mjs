/**
 * ego(lite) demo 离线模式验收（A 断网回滚 / B demo 冷启动 / C 六轮切换残留）。
 * 与 verify-demo.mjs 判定逻辑逐字一致，仅换 ego page API 驱动；
 * 请求拦截由 puppeteer setRequestInterception 换成 CDP Network.setBlockedURLs。
 * 走 `node scripts/run-ego.mjs scripts/verify-demo-ego.mjs`。
 */
const ROOT =
  (globalThis.__EGO_PROJECT_ROOT || process.cwd()).replaceAll('\\', '/') + '/';
const BASE = (
  globalThis.__EGO_PARAMS?.[0] ||
  (typeof process !== 'undefined' && process.argv?.[2]) ||
  (typeof process !== 'undefined' && process.env?.EGO_VERIFY_BASE) ||
  'http://127.0.0.1:4320/'
).replace(/\/$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

const DIAG = `(() => {
  window.__diag = { consoleErrors: [], pageErrors: [] };
  const oe = console.error.bind(console);
  console.error = (...a) => { window.__diag.consoleErrors.push(a.map(String).join(' ').slice(0,300)); oe(...a); };
  addEventListener('error', (e) => window.__diag.pageErrors.push(String(e.message || e.error)));
  addEventListener('unhandledrejection', (e) => window.__diag.pageErrors.push('unhandled: ' + String(e.reason)));
})();`;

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

const isHarnessNoise = (text) =>
  /ERR_CONNECTION_REFUSED|ERR_FAILED|ERR_ABORTED|ERR_BLOCKED_BY_CLIENT/.test(
    text,
  ) &&
  (/\/api\//.test(text) || /Failed to load resource/.test(text));

const task = await taskSpace('flight-web demo verify');

async function newCleanPage() {
  const page = await task.newPage();
  await page.cdp('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await page.cdp('Network.enable').catch(() => {});
  /* 断网现场：掐断 /api/*，浏览器看到的是 net::ERR_BLOCKED_BY_CLIENT，
     与 connectionrefused 一样是「代理缺失」的真实形态，比返回 502 更贴近描述。 */
  await page
    .cdp('Network.setBlockedURLs', { urls: ['*://*/api/*'] })
    .catch(() => {});
  await page.cdp('Page.enable').catch(() => {});
  await page.cdp('Page.addScriptToEvaluateOnNewDocument', {
    source: '(' + HARNESS.toString() + ')()',
  });
  await page.cdp('Page.addScriptToEvaluateOnNewDocument', { source: DIAG });
  return page;
}

const readConsole = async (page) => {
  try {
    const diag = await page.evaluate(
      () => window.__diag ?? { consoleErrors: [], pageErrors: [] },
    );
    return [...(diag.consoleErrors ?? []), ...(diag.pageErrors ?? [])].filter(
      (t) => !isHarnessNoise(t),
    );
  } catch {
    return [];
  }
};

const waitFor = async (page, fn, { timeout = 60_000, step = 250 } = {}) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await page.evaluate(fn).catch(() => null);
    if (value) return value;
    await sleep(step);
  }
  return null;
};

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

/* ---------------- A. 断网 / 禁代理 → 黄条 → 切 demo ---------------- */
async function checkOfflineFallback() {
  const page = await newCleanPage();
  await page.goto(`${BASE}/?verify=1`, {
    waitUntil: 'domcontentloaded',
    timeout: 60_000,
  });
  const bannerShown = await waitFor(
    page,
    () => {
      const node = document.querySelector('#fallback-banner');
      return Boolean(node && !node.hidden);
    },
    { timeout: 45_000 },
  );
  const liveState = await snapshot(page);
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
  const consoleErrors = await readConsole(page);
  await page.close();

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
  const page = await newCleanPage();
  await page.goto(`${BASE}/?demo=1&verify=1`, {
    waitUntil: 'domcontentloaded',
    timeout: 60_000,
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
  const consoleErrors = await readConsole(page);
  await page.close();
  const ok =
    firstFrameMs > 0 &&
    firstFrameMs <= 3000 &&
    state.count >= 300 &&
    state.chip === 'DEMO' &&
    consoleErrors.length === 0;
  return {
    ok,
    firstFrameMs,
    count: state.count,
    chip: state.chip,
    freshness: state.freshness,
    consoleErrors: consoleErrors.slice(0, 8),
  };
}

/* ---------------- C. live ↔ demo 来回 3 次 ---------------- */
async function checkSwitchResidue() {
  const page = await newCleanPage();
  await page.goto(`${BASE}/?demo=1&verify=1`, {
    waitUntil: 'domcontentloaded',
    timeout: 60_000,
  });
  await waitFor(
    page,
    () => (window.__flights?.getStats?.()?.count ?? 0) >= 300,
    { timeout: 30_000 },
  );
  // 航班数先于异步 trackedReadout 导入就绪；等调试桥挂好再切源，避免竞态。
  await waitFor(page, () => Boolean(window.__flightsDebug), {
    timeout: 30_000,
  });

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
  const consoleErrors = await readConsole(page);
  await page.close();

  const demoRound = rounds.filter((r) => r.to === 'demo');
  const liveRound = rounds.filter((r) => r.to === 'live');
  const series = rounds.map((r) => r.intervals).filter((n) => n != null);
  const intervalRange = series.length
    ? [Math.min(...series), Math.max(...series)]
    : [0, 0];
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
await task.finish({ keep: [] }).catch(() => {});
try {
  const fs = await import('node:fs/promises');
  await fs.mkdir(ROOT + '_logs', { recursive: true });
  await fs.writeFile(
    ROOT + '_logs/demo-ego.json',
    JSON.stringify(report, null, 2),
    'utf8',
  );
} catch (e) {
  console.log('WARN log write: ' + String(e?.message));
}
console.log(JSON.stringify(report, null, 2));
process.exit(report.verdict ? 0 : 1);
