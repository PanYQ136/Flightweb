/**
 * R4 视野 3D 化验收（ego 通道，真机 GPU）。
 * 走 `node scripts/run-ego.mjs scripts/verify-view3d-ego.mjs [url]`。
 */
const ROOT =
  (globalThis.__EGO_PROJECT_ROOT || process.cwd()).replaceAll('\\', '/') + '/';
const BASE = (
  globalThis.__EGO_PARAMS?.[0] ||
  process.argv?.[2] ||
  (typeof process !== 'undefined' && process.env?.EGO_VERIFY_BASE) ||
  'http://127.0.0.1:4320/'
).replace(/\/$/, '');
const { pathToFileURL } = await import('node:url');
const { runView3dVerify } = await import(
  pathToFileURL(ROOT + 'scripts/view3d-core.mjs').href
);
const task = await taskSpace('flight-web view3d verify');
const page = await task.newPage();
await page.cdp('Emulation.setDeviceMetricsOverride', {
  width: 1280,
  height: 800,
  deviceScaleFactor: 1,
  mobile: false,
});
await page.goto(`${BASE}/?verify=1&gpu=medium`, {
  waitUntil: 'domcontentloaded',
});
const report = await runView3dVerify({
  base: BASE,
  evaluate: (fn) => page.evaluate(fn),
  tier: 'medium',
});
const fs = await import('node:fs');
fs.mkdirSync(ROOT + '_logs', { recursive: true });
fs.writeFileSync(
  ROOT + '_logs/view3d-ego.json',
  JSON.stringify(report, null, 2),
);
console.log(JSON.stringify(report, null, 2));
process.exitCode = report.ok ? 0 : 1;
