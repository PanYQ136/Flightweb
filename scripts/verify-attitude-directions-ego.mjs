/**
 * 离线演示姿态方向验收：依次选中 4 架固定呼号的盘旋探针，读取运行态
 * pitch/roll，并各留一张截图，用于核对左右滚转和上下俯仰的视觉方向。
 *
 * 走 `node scripts/run-ego.mjs scripts/verify-attitude-directions-ego.mjs`。
 */
const OUT =
  (globalThis.__FLIGHTWEB_PATHS?.artifact || 'D:/System/文档/Doubao') +
  '/实时航班-姿态-20261129/';
const BASE = (
  globalThis.__EGO_PARAMS?.[0] ||
  process.env.EGO_VERIFY_BASE ||
  'http://127.0.0.1:4320/'
).replace(/\/$/, '');
const fs = await import('node:fs');
fs.mkdirSync(OUT + 'screenshots', { recursive: true });

const task = await taskSpace('flight-web attitude directions verify');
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
await sleep(8000);

// demo 轮询周期 30 s，turnRate 至少要有两帧航迹才会出现；等到 4 架探针
// 都越过死区再开始选机，避免把“还没算出来”误判成“不会滚转”。
let probeRates = null;
for (let i = 0; i < 45; i++) {
  probeRates = await page.evaluate(() => {
    const out = {};
    for (const cs of ['ATT1', 'ATT2', 'ATT3', 'ATT4']) {
      const rows = window.__flights?.getAnalystRecords?.(2000) || [];
      const row = rows.find(
        (item) => String(item?.callsign || '').trim() === cs,
      );
      const spec = row ? window.__flights.getContactSpec?.(row.icao24) : null;
      out[cs] = spec?.turnRateDps ?? null;
    }
    return out;
  });
  if (
    ['ATT1', 'ATT2', 'ATT3', 'ATT4'].every(
      (cs) => Math.abs(Number(probeRates?.[cs] || 0)) > 0.4,
    )
  )
    break;
  await sleep(1000);
}

const results = [];
for (const callsign of ['ATT1', 'ATT2', 'ATT3', 'ATT4']) {
  const target = await page.evaluate((cs) => {
    const rows = window.__flights?.getAnalystRecords?.(2000) || [];
    const row = rows.find((item) => String(item?.callsign || '').trim() === cs);
    if (!row) return null;
    const spec = window.__flights.getContactSpec?.(row.icao24);
    return {
      icao24: row.icao24,
      callsign: row.callsign,
      typeCode: spec?.typeCode ?? null,
      modelKey: spec?.modelKey ?? null,
      exact: spec?.exact ?? null,
      speedMps: row.speedMps ?? null,
      verticalRateMps: row.verticalRateMps ?? null,
      targetTrack: row.heading ?? null,
      turnRateDps: spec?.turnRateDps ?? null,
      pitchDegBefore: spec?.pitchDeg ?? null,
      rollDegBefore: spec?.rollDeg ?? null,
    };
  }, callsign);
  if (!target) {
    results.push({ callsign, missing: true });
    continue;
  }

  await page.evaluate(
    (id) => window.__flights.trackById(id, { origin: 'verify' }),
    target.icao24,
  );
  // 追踪模型是异步资产：先等 ready，再给一帧平滑时间，最后读渲染层姿态。
  let after = null;
  for (let i = 0; i < 10; i++) {
    await sleep(700);
    after = await page.evaluate(() => window.__flights.getTrackedModelInfo());
    if (after?.ready) break;
  }
  await sleep(1200);
  const subject = await page.evaluate(() =>
    window.__flights.getTrackedSubject?.(),
  );
  // 跟随相机默认在目标后上方，滚转会被俯视压扁；保持追踪和模型可见，
  // 把 EntityView 的 viewFrom 改成目标正后方、略低，尾追视角看左右翼高低。
  if (subject?.position) {
    const headingRad = ((target.targetTrack ?? 0) * Math.PI) / 180;
    const rangeM = 400;
    await page.evaluate(
      ({ id, headingRad, rangeM }) => {
        const viewer = window.__viewer;
        viewer.clock.shouldAnimate = false;
        const entity = viewer.trackedEntity;
        if (!entity?.viewFrom) return;
        const offset = entity.viewFrom.clone
          ? entity.viewFrom.clone()
          : { ...entity.viewFrom };
        offset.x = -Math.sin(headingRad) * rangeM;
        offset.y = -Math.cos(headingRad) * rangeM;
        offset.z = 40;
        entity.viewFrom = offset;
        window.__flights.refocusTrackedById?.(id, { origin: 'verify' });
        viewer.scene?.requestRender?.();
      },
      { id: target.icao24, headingRad, rangeM },
    );
    await sleep(1200);
  }
  after = await page.evaluate(() => window.__flights.getTrackedModelInfo());
  const cameraState = await page.evaluate((position) => {
    const viewer = window.__viewer;
    const screen = position
      ? viewer.scene.cartesianToCanvasCoordinates(position)
      : null;
    return {
      cameraHeightM: Math.round(viewer.camera.positionCartographic.height),
      cameraRangeM: position
        ? Math.round(
            Math.hypot(
              viewer.camera.positionWC.x - position.x,
              viewer.camera.positionWC.y - position.y,
              viewer.camera.positionWC.z - position.z,
            ),
          )
        : null,
      cameraPitchDeg: Math.round((viewer.camera.pitch * 180) / Math.PI),
      targetScreen: screen
        ? { x: Math.round(screen.x), y: Math.round(screen.y) }
        : null,
    };
  }, subject?.position);
  const detail = await page.evaluate(() => window.__flights.getTrackedDetail());

  const file = `${OUT}screenshots/attitude-${callsign}.png`;
  await page.screenshot({ path: file }).catch(() => {});
  results.push({
    callsign,
    ...target,
    after,
    cameraState,
    detailCallsign: detail?.callsign ?? null,
    screenshot: file,
  });
}

const result = {
  generatedAt: new Date().toISOString(),
  baseUrl: BASE,
  probeRates,
  results,
};
fs.writeFileSync(
  `${OUT}attitude-directions.json`,
  JSON.stringify(result, null, 2),
);
await page.evaluate(() => {
  if (window.__viewer) window.__viewer.clock.shouldAnimate = true;
});
console.log(JSON.stringify(result, null, 2));
