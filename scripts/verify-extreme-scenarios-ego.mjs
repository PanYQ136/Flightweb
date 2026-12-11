/**
 * 极端场景 / 动态航线验收：逐个打开 6 个场景，读取运行态进度、航段阶段、
 * 模型/轨迹状态并截图。走 `node scripts/run-ego.mjs scripts/verify-extreme-scenarios-ego.mjs`。
 */
const OUT =
  (globalThis.__FLIGHTWEB_PATHS?.artifact || 'D:/System/文档/Doubao') +
  '/实时航班-极端场景-20261129/';
const BASE = (
  globalThis.__EGO_PARAMS?.[0] ||
  process.env.EGO_VERIFY_BASE ||
  'http://127.0.0.1:4320/'
).replace(/\/$/, '');
const fs = await import('node:fs');
fs.mkdirSync(OUT + 'screenshots', { recursive: true });

const task = await taskSpace('flight-web extreme scenarios verify');
const page = (await task.pages())[0];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

await page.cdp('Emulation.setDeviceMetricsOverride', {
  width: 1280,
  height: 800,
  deviceScaleFactor: 1,
  mobile: false,
});

await page.goto(`${BASE}/?verify=1&demo=1000`, {
  waitUntil: 'domcontentloaded',
  timeout: 60_000,
});
await page.waitForFunction(
  () =>
    Number(
      document.querySelector('#flight-status [data-field="count"]')
        ?.textContent || 0,
    ) > 0,
  undefined,
  { timeout: 120_000, polling: 1000 },
);
await page.waitForFunction(
  () => Boolean(window.__variflightDemoScenario),
  undefined,
  {
    timeout: 30_000,
    polling: 500,
  },
);
await sleep(1000);

const initial = await page.evaluate(() => ({
  panel: Boolean(document.querySelector('#demo-scenario-panel')),
  api: Boolean(window.__variflightDemoScenario),
  state: window.__variflightDemoScenario?.getState?.() ?? null,
}));

const results = [];
for (let i = 0; i < 6; i++) {
  await page.evaluate(
    (index) => window.__variflightDemoScenario.open(index),
    i,
  );
  await sleep(900);
  // 停在中段，截到“事件发生/处置”阶段，而不是只截起飞瞬间。
  await page.evaluate(() => window.__variflightDemoScenario.seek?.(0.5));
  await sleep(900);
  const state = await page.evaluate(() => {
    const panel = document.querySelector('#demo-scenario-panel');
    // ego 后台页的渲染循环会被节流；验收前强制渲染两帧，让 Model._modelMatrix 追上采样点。
    window.__viewer?.scene?.render?.();
    window.__viewer?.scene?.render?.();
    return {
      state: window.__variflightDemoScenario.getState(),
      phaseText: panel?.querySelector('.dsp-phase')?.textContent || null,
      metricsText: panel?.querySelector('.dsp-metrics')?.textContent || null,
      panelExpanded: panel?.querySelector('.dsp-body')?.hidden === false,
      planned: Boolean(
        window.__viewer?.entities.getById('demo-extreme-planned'),
      ),
      aircraft: Boolean(
        window.__viewer?.entities.getById('demo-extreme-aircraft'),
      ),
      trail: Boolean(window.__viewer?.entities.getById('demo-extreme-trail')),
      events:
        window.__viewer?.entities.values.filter((e) =>
          e.id.startsWith('demo-extreme-event-'),
        ).length ?? 0,
    };
  });
  const file = `${OUT}screenshots/extreme-XTR${i + 1}.png`;
  await page.screenshot({ path: file }).catch(() => {});
  results.push({ index: i, ...state, screenshot: file });
}

const finalState = await page.evaluate(() =>
  window.__variflightDemoScenario.getState(),
);
fs.writeFileSync(
  `${OUT}extreme-scenarios.json`,
  JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      baseUrl: BASE,
      initial,
      results,
      finalState,
    },
    null,
    2,
  ),
);
console.log(JSON.stringify({ initial, results, finalState }, null, 2));
