/**
 * Demo cold-start benchmark (ego lite).
 *
 * Repeats the same measurement as verify-demo-ego.mjs B: navigate to
 * `?demo=1&verify=1`, wait until the first non-zero flight count, then one
 * animation frame. Cache is disabled per page so this is a cold-ish load, not
 * a reload from the HTTP cache. The 3000 ms gate is NOT relaxed here; the
 * report records P50/P95/max so a slow first run is visible instead of hidden.
 *
 * Usage:
 *   node scripts/run-ego.mjs scripts/bench-demo-ego.mjs
 *   node scripts/run-ego.mjs scripts/bench-demo-ego.mjs --runs=7
 */
const ROOT =
  (globalThis.__EGO_PROJECT_ROOT || process.cwd()).replaceAll('\\', '/') + '/';
const PARAMS = globalThis.__EGO_PARAMS ?? [];
const BASE = (
  PARAMS.find((a) => /^https?:/.test(a)) || 'http://127.0.0.1:4320/'
).replace(/\/$/, '');
const RUNS = Math.max(
  3,
  Math.min(
    20,
    Number(
      (PARAMS.find((a) => a.startsWith('--runs=')) || '--runs=7').split('=')[1],
    ) || 7,
  ),
);
const GATE_MS = 3000;
const CPU_RATE = Math.max(
  1,
  Math.min(
    20,
    Number(
      (PARAMS.find((a) => a.startsWith('--cpu=')) || '--cpu=1').split('=')[1],
    ) || 1,
  ),
);
const SLOW_NETWORK = PARAMS.includes('--network=slow');

const task = await taskSpace('flight-web demo coldstart bench');

async function newColdPage() {
  const page = await task.newPage();
  await page.cdp('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await page.cdp('Network.enable').catch(() => {});
  await page
    .cdp('Network.setCacheDisabled', { cacheDisabled: true })
    .catch(() => {});
  await page.cdp('Network.clearBrowserCache').catch(() => {});
  if (SLOW_NETWORK) {
    await page
      .cdp('Network.emulateNetworkConditions', {
        offline: false,
        latency: 200,
        downloadThroughput: (1.5 * 1024 * 1024) / 8,
        uploadThroughput: (750 * 1024) / 8,
      })
      .catch(() => {});
  }
  if (CPU_RATE > 1) {
    await page
      .cdp('Emulation.setCPUThrottlingRate', { rate: CPU_RATE })
      .catch(() => {});
  }
  return page;
}

async function measureOnce(index) {
  const page = await newColdPage();
  const errors = [];
  try {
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
    const state = await page
      .evaluate(() => {
        const s = window.__flights?.getStats?.() ?? {};
        return {
          count: s.count ?? 0,
          chip:
            document.querySelector('#source-chip')?.textContent?.trim() ?? '',
          mode: s.mode ?? '',
          freshness:
            document.querySelector('[data-field="freshness"]')?.textContent ??
            '',
        };
      })
      .catch(() => ({ count: 0, chip: '', mode: '', freshness: '' }));
    if (firstFrameMs < 0) errors.push('no first frame within 30s');
    if (firstFrameMs > GATE_MS) errors.push(`over ${GATE_MS}ms gate`);
    if (state.count < 300) errors.push(`count ${state.count} < 300`);
    if (state.chip !== 'DEMO') errors.push(`chip ${state.chip || '(empty)'}`);
    return {
      run: index + 1,
      firstFrameMs,
      ...state,
      ok: errors.length === 0,
      errors,
    };
  } catch (error) {
    return {
      run: index + 1,
      firstFrameMs: -1,
      count: 0,
      chip: '',
      mode: '',
      freshness: '',
      ok: false,
      errors: [String(error?.message || error)],
    };
  } finally {
    await page.close().catch(() => {});
  }
}

const runs = [];
for (let i = 0; i < RUNS; i += 1) {
  const row = await measureOnce(i);
  runs.push(row);
  console.log(
    `[coldstart] run ${row.run}/${RUNS}: ${row.firstFrameMs}ms count=${row.count} chip=${row.chip} ok=${row.ok}`,
  );
}

const values = runs
  .map((row) => row.firstFrameMs)
  .filter((value) => Number.isFinite(value) && value > 0)
  .sort((a, b) => a - b);
const percentile = (p) => {
  if (!values.length) return null;
  const index = Math.min(
    values.length - 1,
    Math.max(0, Math.ceil((p / 100) * values.length) - 1),
  );
  return values[index];
};
const report = {
  generatedAt: new Date().toISOString(),
  base: BASE,
  runs: RUNS,
  gateMs: GATE_MS,
  cpuRate: CPU_RATE,
  network: SLOW_NETWORK ? 'slow (200ms, 1.5Mbps down)' : 'local',
  samples: runs,
  ok: runs.every((row) => row.ok),
  p50Ms: percentile(50),
  p95Ms: percentile(95),
  maxMs: values.length ? values[values.length - 1] : null,
  minMs: values.length ? values[0] : null,
};
await task.finish({ keep: [] }).catch(() => {});
try {
  const fs = await import('node:fs/promises');
  await fs.mkdir(ROOT + '_logs', { recursive: true });
  await fs.writeFile(
    ROOT + '_logs/demo-coldstart-bench.json',
    JSON.stringify(report, null, 2),
    'utf8',
  );
} catch (error) {
  console.log('WARN log write: ' + String(error?.message || error));
}
console.log(JSON.stringify(report, null, 2));
process.exit(report.ok ? 0 : 1);
