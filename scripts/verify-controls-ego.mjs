/**
 * R9 三控件验收（ego 通道）。
 * 走 `node scripts/run-ego.mjs scripts/verify-controls-ego.mjs [url]`。
 */
const ROOT =
  (globalThis.__EGO_PROJECT_ROOT || process.cwd()).replaceAll('\\', '/') + '/';
const BASE = (
  globalThis.__EGO_PARAMS?.[0] ||
  process.argv?.[2] ||
  process.env.EGO_VERIFY_BASE ||
  'http://127.0.0.1:4320/'
).replace(/\/$/, '');
const { pathToFileURL } = await import('node:url');
const { runControlsVerify } = await import(
  pathToFileURL(ROOT + 'scripts/controls-core.mjs').href
);
const task = await taskSpace('flight-web controls verify');
const page = (await task.pages())[0];
await page.cdp('Emulation.setDeviceMetricsOverride', {
  width: 1280,
  height: 800,
  deviceScaleFactor: 1,
  mobile: false,
});
await page.goto(`${BASE}/?verify=1`, { waitUntil: 'domcontentloaded' });
const report = await runControlsVerify({
  base: BASE,
  evaluate: (fn) => page.evaluate(fn),
});
const fs = await import('node:fs');
fs.mkdirSync(ROOT + '_logs', { recursive: true });
fs.writeFileSync(
  ROOT + '_logs/controls-ego.json',
  JSON.stringify(report, null, 2),
);
console.log(JSON.stringify(report, null, 2));
process.exitCode = report.ok ? 0 : 1;
