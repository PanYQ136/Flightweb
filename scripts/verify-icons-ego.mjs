/**
 * R7 图标统一验收（ego 通道）。
 * 走 `node scripts/run-ego.mjs scripts/verify-icons-ego.mjs [url]`。
 */
const ROOT =
  (globalThis.__EGO_PROJECT_ROOT || process.cwd()).replaceAll('\\', '/') + '/';
const BASE = (
  globalThis.__EGO_PARAMS?.[0] ||
  process.argv?.[2] ||
  process.env?.EGO_VERIFY_BASE ||
  'http://127.0.0.1:4320/'
).replace(/\/$/, '');
const { pathToFileURL } = await import('node:url');
const { runIconsVerify } = await import(
  pathToFileURL(ROOT + 'scripts/icons-core.mjs').href
);
const task = await taskSpace('flight-web icons verify');
const page = await task.newPage();
await page.cdp('Emulation.setDeviceMetricsOverride', {
  width: 1280,
  height: 800,
  deviceScaleFactor: 1,
  mobile: false,
});
await page.goto(`${BASE}/?verify=1&demo=1`, { waitUntil: 'domcontentloaded' });
const report = await runIconsVerify({
  base: BASE,
  evaluate: (fn) => page.evaluate(fn),
});
const fs = await import('node:fs');
fs.mkdirSync(ROOT + '_logs', { recursive: true });
fs.writeFileSync(
  ROOT + '_logs/icons-ego.json',
  JSON.stringify(report, null, 2),
);
console.log(JSON.stringify(report, null, 2));
process.exitCode = report.ok ? 0 : 1;
