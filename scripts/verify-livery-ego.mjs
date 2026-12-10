/**
 * R3 涂装边界验收（ego 通道）。404 注入仅 chrome 通道做（CDP 拦截面不同），
 * 本通道断言 5 航司涂装 / 无 UV 底漆 / 近似中性底漆，注入项记为观察。
 * 走 `node scripts/run-ego.mjs scripts/verify-livery-ego.mjs [url]`。
 */
const ROOT =
  (globalThis.__EGO_PROJECT_ROOT || process.cwd()).replaceAll('\\', '/') + '/';
const BASE = (
  process.argv?.[2] ||
  process.env.EGO_VERIFY_BASE ||
  'http://127.0.0.1:4320/'
).replace(/\/$/, '');
const { pathToFileURL } = await import('node:url');
const { runLiveryVerify, ERROR_COUNTER } = await import(
  pathToFileURL(ROOT + 'scripts/livery-core.mjs').href
);
const task = await taskSpace('flight-web livery verify');
const page = (await task.pages())[0];
await page.cdp('Emulation.setDeviceMetricsOverride', {
  width: 1280,
  height: 800,
  deviceScaleFactor: 1,
  mobile: false,
});
await page.cdp('Page.addScriptToEvaluateOnNewDocument', {
  source: '(' + ERROR_COUNTER.toString() + ')()',
});
await page.goto(`${BASE}/?verify=1`, { waitUntil: 'domcontentloaded' });
const report = await runLiveryVerify({
  base: BASE,
  evaluate: (fn) => page.evaluate(fn),
});
report.steps.injection = {
  channel: 'ego',
  observed: '404 injection chrome-only',
};
const fs = await import('node:fs');
fs.mkdirSync(ROOT + '_logs', { recursive: true });
fs.writeFileSync(
  ROOT + '_logs/livery-ego.json',
  JSON.stringify(report, null, 2),
);
console.log(JSON.stringify(report, null, 2));
process.exitCode = report.ok ? 0 : 1;
