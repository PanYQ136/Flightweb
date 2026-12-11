/**
 * 近景（FSLTL）升级验收：demo 里挑一架 B789 跟踪，确认跟踪态用 FSLTL 底模，
 * 退出跟随后回到远景模型；并验证 ?fsltl=0 熔断开关。截图留证。
 *
 * node scripts/run-ego.mjs scripts/verify-near-tier-ego.mjs [baseUrl] [outDir]
 */
const BASE = (globalThis.__EGO_PARAMS?.[0] || 'http://127.0.0.1:4317/').replace(
  /\/$/,
  '',
);
const OUT = (
  globalThis.__EGO_PARAMS?.[1] ||
  (globalThis.__FLIGHTWEB_PATHS?.artifact || 'D:/System/文档/Doubao') +
    '/flight-web-fix-20261129/verify-near/'
).replace(/\/?$/, '/');
const fs = await import('node:fs');
fs.mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const errors = [];
const task = await taskSpace('flight-web near tier verify');
const page = (await task.pages())[0];
page.on?.('pageerror', (e) => errors.push(String(e)));
await page.cdp('Emulation.setDeviceMetricsOverride', {
  width: 1280,
  height: 800,
  deviceScaleFactor: 1,
  mobile: false,
});

async function bootOnce(query) {
  await page.goto(`${BASE}/?verify=1&demo=1000${query}`, {
    waitUntil: 'domcontentloaded',
    timeout: 60000,
  });
  await page.waitForFunction(
    () =>
      Number(
        document.querySelector('#flight-status [data-field="count"]')
          ?.textContent || 0,
      ) > 0,
    undefined,
    { timeout: 120000, polling: 1000 },
  );
  await sleep(7000);
}

async function pickB789() {
  return page.evaluate(() => {
    const all = window.__flights?.getAnalystRecords?.(2000) || [];
    const rows = [];
    for (const p of all) {
      if (p?.onGround) continue;
      const spec = window.__flights.getContactSpec?.(p.icao24);
      if (spec?.typeCode === 'B789' || spec?.typeCode === 'B78X') {
        rows.push({
          icao24: p.icao24,
          callsign: p.callsign,
          typeCode: spec.typeCode,
          modelKey: spec.modelKey,
        });
      }
    }
    return rows.slice(0, 5);
  });
}

async function followAndRead(icao24) {
  await page.evaluate(
    (id) => window.__flights.trackById(id, { origin: 'verify' }),
    icao24,
  );
  let info = null;
  for (let i = 0; i < 20; i++) {
    await sleep(600);
    info = await page.evaluate(() => window.__flights.getTrackedModelInfo());
    if (info?.url) break;
  }
  return info;
}

const report = {
  generatedAt: new Date().toISOString(),
  baseUrl: BASE,
  phases: {},
};

// 阶段 A：默认（近景开）
await bootOnce('');
const candidates = await pickB789();
report.phases.a_candidates = candidates;
let nearInfo = null;
let backInfo = null;
if (candidates.length) {
  const target = candidates[0];
  report.phases.a_target = target;
  nearInfo = await followAndRead(target.icao24);
  await sleep(2500);
  nearInfo =
    (await page.evaluate(() => window.__flights.getTrackedModelInfo())) ||
    nearInfo;
  await page.screenshot({ path: `${OUT}near-follow.png` }).catch(() => {});
  await page.evaluate(() =>
    window.__flights.stopTracking({ origin: 'verify' }),
  );
  await sleep(3000);
  backInfo = await page.evaluate(
    (id) => window.__flights.getContactSpec?.(id),
    target.icao24,
  );
  await page.screenshot({ path: `${OUT}after-untrack.png` }).catch(() => {});
}
report.phases.a_follow = nearInfo;
report.phases.a_after_untrack = backInfo;

// 阶段 B：?fsltl=0 熔断
await bootOnce('&fsltl=0');
const candB = await pickB789();
report.phases.b_candidates = candB;
if (candB.length) {
  const infoB = await followAndRead(candB[0].icao24);
  await sleep(1500);
  report.phases.b_follow =
    (await page.evaluate(() => window.__flights.getTrackedModelInfo())) ||
    infoB;
  await page.screenshot({ path: `${OUT}killswitch-far.png` }).catch(() => {});
  await page.evaluate(() =>
    window.__flights.stopTracking({ origin: 'verify' }),
  );
}

report.consoleErrors = errors.slice(0, 20);
const nearOk = Boolean(report.phases.a_follow?.url?.includes('/models/fsltl/'));
const backOk = Boolean(
  report.phases.a_after_untrack &&
  !String(report.phases.a_after_untrack.liveryUrl || '').includes(
    '/models/fsltl/',
  ),
);
const killOk = Boolean(
  report.phases.b_follow?.url &&
  !report.phases.b_follow.url.includes('/models/fsltl/'),
);
report.verdict = { nearOk, backOk, killOk };
fs.writeFileSync(
  `${OUT}near-tier-report.json`,
  JSON.stringify(report, null, 2),
);
console.log(
  JSON.stringify(report.verdict),
  'nearUrl=',
  report.phases.a_follow?.url,
  'backUrl=',
  report.phases.a_after_untrack?.liveryUrl,
);
