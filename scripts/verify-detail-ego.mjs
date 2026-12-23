/**
 * R5 详情卡验收（ego 通道）。
 * 走 `node scripts/run-ego.mjs scripts/verify-detail-ego.mjs [url]`。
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
const { runDetailVerify } = await import(
  pathToFileURL(ROOT + 'scripts/detail-core.mjs').href
);
const { ERROR_COUNTER } = await import(
  pathToFileURL(ROOT + 'scripts/livery-core.mjs').href
);
const task = await taskSpace('flight-web detail verify');
const page = await task.newPage();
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
const report = await runDetailVerify({
  base: BASE,
  evaluate: (fn, ...args) => page.evaluate(fn, ...args),
  pressEscape: () => page.keyboard.press('Escape'),
});
const fs = await import('node:fs');
fs.mkdirSync(ROOT + '_logs', { recursive: true });
fs.writeFileSync(
  ROOT + '_logs/detail-ego.json',
  JSON.stringify(report, null, 2),
);
console.log(JSON.stringify(report, null, 2));
process.exitCode = report.ok ? 0 : 1;
