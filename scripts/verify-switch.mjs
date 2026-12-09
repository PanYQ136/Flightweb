/**
 * live ↔ demo 真实来回切换验收（第 2 步验收第 3 条的正向补充）。
 *
 * 用法：node scripts/verify-switch.mjs [url]
 * 与 verify-demo.mjs 的区别：**不拦截 `/api/*`**，跑在 live 真正有数据的现场，
 * 因此能验证"live → demo → live"整层重建后 chip / 实体 / 定时器都不串味；
 * verify-demo.mjs 覆盖的是断网现场的"诚实回滚"路径。两脚本互补。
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

const snapshot = async (page) => {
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

const waitFor = async (page, fn, { timeout = 60_000, step = 250 } = {}) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await page.evaluate(fn).catch(() => null);
    if (value) return value;
    await sleep(step);
  }
  return null;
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

const consoleErrors = [];
const browser = await launch();
const page = await browser.newPage();
page.on('console', (m) => {
  if (m.type() === 'error') consoleErrors.push(m.text());
});
page.on('pageerror', (e) => consoleErrors.push(String(e)));
await page.evaluateOnNewDocument(HARNESS);
await page.goto(`${BASE}/?verify=1`, { waitUntil: 'domcontentloaded' });

const liveUp = await waitFor(
  page,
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
    page,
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
  const state = await snapshot(page);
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
await browser.close();

const demoRounds = rounds.filter((r) => r.to === 'demo');
const liveRounds = rounds.filter((r) => r.to === 'live');
const spread = (arr) => (arr.length ? Math.max(...arr) - Math.min(...arr) : 0);
const ok =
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
writeFileSync(
  new URL('switch.json', OUT),
  JSON.stringify(report, null, 2),
  'utf8',
);
console.log(JSON.stringify(report, null, 2));
/* P0-2：ok=false 即 exit 1，chrome/ego 出口一致。 */
process.exitCode = report.ok ? 0 : 1;
