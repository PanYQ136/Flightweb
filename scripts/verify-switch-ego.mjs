/**
 * ego(lite) live ↔ demo 六轮切换验收。
 * 与 verify-switch.mjs 判定逻辑逐字一致，仅换 ego page API 驱动。
 * 走 `node scripts/run-ego.mjs scripts/verify-switch-ego.mjs`。
 */
const ROOT =
  (globalThis.__EGO_PROJECT_ROOT || process.cwd()).replaceAll('\\', '/') + '/';
const BASE = (
  (typeof process !== 'undefined' && process.argv?.[2]) ||
  process.env.EGO_VERIFY_BASE ||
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
      if (Array.isArray(prim?._primitives)) {
        for (const inner of prim._primitives) if (inner?.ready !== undefined) models += 1;
      }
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

const task = await taskSpace('flight-web switch verify');
const page = (await task.pages())[0];
await page.cdp('Emulation.setDeviceMetricsOverride', {
  width: 1280,
  height: 800,
  deviceScaleFactor: 1,
  mobile: false,
});
await page.cdp('Page.enable').catch(() => {});
await page.cdp('Page.addScriptToEvaluateOnNewDocument', {
  source: '(' + HARNESS.toString() + ')()',
});
await page.cdp('Page.addScriptToEvaluateOnNewDocument', { source: DIAG });

const snapshot = async () => {
  const state = await page.evaluate(() => {
    const stats = window.__flights?.getStats?.() ?? null;
    const banner = document.querySelector('#fallback-banner');
    return {
      chip: document.querySelector('#source-chip')?.textContent?.trim() ?? null,
      chipMode: document.querySelector('#source-chip')?.dataset.mode ?? null,
      banner:
        banner && !banner.hidden ? banner.textContent?.trim() || '' : null,
      mode: stats?.mode ?? null,
      count: stats?.count ?? null,
      counts: globalThis.__harnessCounts?.() ?? null,
    };
  });
  return { ...state, ...(await page.evaluate(ENTITY_COUNTER)) };
};

const waitFor = async (fn, { timeout = 60_000, step = 250 } = {}) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await page.evaluate(fn).catch(() => null);
    if (value) return value;
    await sleep(step);
  }
  return null;
};

await page.goto(`${BASE}/?verify=1`, {
  waitUntil: 'domcontentloaded',
  timeout: 60_000,
});

const liveUp = await waitFor(
  () => {
    const s = window.__flights?.getStats?.();
    return s?.mode === 'live' && (s?.count ?? 0) > 0;
  },
  { timeout: 150_000 },
);

const rounds = [];
let current = 'live';
for (let i = 0; i < 6 && liveUp; i++) {
  const next = current === 'live' ? 'demo' : 'live';
  await page.evaluate((mode) => window.__flightsDebug.switchTo(mode), next);
  const settled = await waitFor(
    `(() => {
      const d = window.__flightsDebug;
      const s = window.__flights?.getStats?.();
      if (!d || d.switching !== false || !s) return false;
      if (s.mode !== ${JSON.stringify(next)}) return false;
      return s.count > 0;
    })()`,
    { timeout: 90_000 },
  );
  await sleep(1500);
  const state = await snapshot();
  rounds.push({
    to: next,
    settled: Boolean(settled),
    chip: state.chip,
    chipMode: state.chipMode,
    mode: state.mode,
    count: state.count,
    banner: state.banner,
    billboards: state.billboards,
    models: state.models,
    primitives: state.primitives,
    intervals: state.counts?.intervals ?? null,
    rafs: state.counts?.rafs ?? null,
  });
  current = next;
}

let consoleErrors = [];
try {
  const diag = await page.evaluate(
    () => window.__diag ?? { consoleErrors: [], pageErrors: [] },
  );
  consoleErrors = [...(diag.consoleErrors ?? []), ...(diag.pageErrors ?? [])];
} catch (err) {
  // P3-8：诊断读取失败不能静默当成"零错误"。
  consoleErrors = [`diag-read-failed: ${err?.message || err}`];
}
await task.finish({ keep: [] }).catch(() => {});

const demoRounds = rounds.filter((r) => r.to === 'demo');
const liveRounds = rounds.filter((r) => r.to === 'live');
const spread = (arr) => (arr.length ? Math.max(...arr) - Math.min(...arr) : 0);
const ok =
  consoleErrors.length === 0 &&
  Boolean(liveUp) &&
  rounds.length === 6 &&
  rounds.every((r) => r.settled) &&
  demoRounds.every(
    (r) => r.mode === 'demo' && r.chip === 'DEMO' && r.count >= 300,
  ) &&
  liveRounds.every(
    (r) => r.mode === 'live' && r.chip?.startsWith('LIVE') && r.count > 0,
  ) &&
  spread(rounds.map((r) => r.intervals).filter((n) => n != null)) <= 1 &&
  spread(rounds.map((r) => r.rafs).filter((n) => n != null)) <= 2 &&
  spread(rounds.map((r) => r.primitives).filter((n) => n != null)) <= 2;

const report = {
  generatedAt: new Date().toISOString(),
  base: BASE,
  liveUp: Boolean(liveUp),
  rounds,
  intervalRange: [
    Math.min(...rounds.map((r) => r.intervals ?? 0)),
    Math.max(...rounds.map((r) => r.intervals ?? 0)),
  ],
  rafRange: [
    Math.min(...rounds.map((r) => r.rafs ?? 0)),
    Math.max(...rounds.map((r) => r.rafs ?? 0)),
  ],
  primitiveRange: [
    Math.min(...rounds.map((r) => r.primitives ?? 0)),
    Math.max(...rounds.map((r) => r.primitives ?? 0)),
  ],
  consoleErrors: consoleErrors.slice(0, 8),
  ok,
};
try {
  const fs = await import('node:fs/promises');
  await fs.mkdir(ROOT + '_logs', { recursive: true });
  await fs.writeFile(
    ROOT + '_logs/switch.json',
    JSON.stringify(report, null, 2),
    'utf8',
  );
} catch (e) {
  console.log('WARN log write: ' + String(e?.message));
}
console.log(JSON.stringify(report, null, 2));
process.exit(ok ? 0 : 1);
