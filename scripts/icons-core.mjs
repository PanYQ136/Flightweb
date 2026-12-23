/**
 * 图标验收核心（chrome/ego 共用，已对齐 P1-1 高度 LOD 契约）。
 * 真断言：同屏 20 架 2D 图标屏幕像素极差 ≤1；未选中机队按相机高度
 * 500m→22px / 1,500km→12px / 8,000km→6px 分档；scaleByDistance 已移除、
 * sizeInMeters=false、depth-test-free 保持 Infinity；选中/追踪机保持近档
 * 22px（可读性优先，颜色区分）；任一项漂移即 fail —— 断言直接读
 * BillboardCollection 的 width/height/scale。 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function runIconsVerify({ evaluate, base }) {
  const waitFor = async (fn, timeout = 90_000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const v = await evaluate(fn).catch(() => null);
      if (v) return v;
      await sleep(300);
    }
    return null;
  };
  const report = { generatedAt: new Date().toISOString(), base, steps: {} };
  report.steps.demoUp = Boolean(
    await waitFor(() => {
      const s = window.__flights?.getStats?.();
      return s?.mode === 'demo' && (s?.count ?? 0) > 0;
    }, 120_000),
  );
  if (!report.steps.demoUp) {
    await evaluate(
      `(() => { window.__flightsDebug?.switchTo?.('demo'); return true; })()`,
    );
    report.steps.demoUp = Boolean(
      await waitFor(
        `(() => { const s = window.__flights?.getStats?.(); return s?.mode === 'demo' && (s?.count ?? 0) > 0; })()`,
        60_000,
      ),
    );
  }
  await sleep(4000);

  /** 读同屏 fleet billboard 的屏幕像素尺寸（width*scale，scaleByDistance 必须缺席）。 */
  const READ_FLEET = `(() => {
    const v = window.__viewer;
    const cols = (v?.scene?.primitives?._primitives || []).filter(p => typeof p?.length === 'number' && typeof p?.get === 'function');
    const rows = [];
    for (const c of cols) {
      for (let i = 0; i < c.length && rows.length < 20; i++) {
        const b = c.get(i);
        if (!b || !b.id) continue;
        rows.push({
          icao24: b.id,
          px: (b.width || 0) * (b.scale || 1),
          py: (b.height || 0) * (b.scale || 1),
          hasDistanceScale: b.scaleByDistance != null,
          sizeInMeters: b.sizeInMeters === true,
          depthFree: b.disableDepthTestDistance === Number.POSITIVE_INFINITY,
          vOrigin: b.verticalOrigin,
          show: b.show !== false,
        });
      }
    }
    return rows;
  })()`;
  const setHeight = (h) =>
    evaluate(`(() => {
      const v = window.__viewer;
      const c = v.camera.positionCartographic;
      const Carto = Object.getPrototypeOf(c).constructor;
      v.camera.setView({ destination: v.scene.globe.ellipsoid.cartographicToCartesian(new Carto(c.longitude, c.latitude, ${h})), orientation: { heading: 0, pitch: -Math.PI / 2, roll: 0 } });
      return true;
    })()`);

  report.steps.fleet = await evaluate(READ_FLEET);
  const spread = (rows) => {
    const px = rows.map((r) => r.px);
    return px.length ? Math.max(...px) - Math.min(...px) : null;
  };
  report.steps.spreadSameScreen = spread(report.steps.fleet || []);

  const NEAR_PX = 22;
  const MID_PX = 12;
  const FAR_PX = 6;
  const target = (report.steps.fleet || [])[0]?.icao24 || null;
  const readOne = (id) =>
    evaluate(`(() => {
      const v = window.__viewer;
      const cols = (v?.scene?.primitives?._primitives || []).filter(p => typeof p?.length === 'number' && typeof p?.get === 'function');
      for (const c of cols) for (let i = 0; i < c.length; i++) {
        const b = c.get(i);
        if (b && b.id === ${JSON.stringify(id)}) return { px: (b.width || 0) * (b.scale || 1), width: b.width || 0, scale: b.scale ?? 1, hasDistanceScale: b.scaleByDistance != null };
      }
      return null;
    })()`);
  await setHeight(500);
  await sleep(2500);
  report.steps.at500 = target ? await readOne(target) : null;
  await setHeight(1_500_000);
  await sleep(2500);
  report.steps.atMid = target ? await readOne(target) : null;
  await setHeight(8000000);
  await sleep(2500);
  report.steps.at8000km = target ? await readOne(target) : null;
  report.steps.zoomSpread =
    report.steps.at500 && report.steps.at8000km
      ? Math.abs(report.steps.at500.px - report.steps.at8000km.px)
      : null;

  // 选中机：追踪 billboard 与 fleet 同尺寸（颜色区分）。
  if (target) {
    await evaluate(
      `(() => { window.__flights?.trackById?.(${JSON.stringify(target)}); return true; })()`,
    );
    await sleep(2500);
    report.steps.tracked = await evaluate(`(() => {
      const ent = window.__viewer?.entities?.values?.find(e => e.billboard && e.id && window.__flights?.getTrackedModelInfo?.()?.icao24);
      const info = window.__flights?.getTrackedModelInfo?.();
      const e2 = info ? window.__viewer.entities.getById(info.icao24) : null;
      const bb = (e2 || ent)?.billboard;
      if (!bb) return null;
      const t = window.__viewer.clock.currentTime;
      return { px: (bb.width?.getValue?.(t) ?? bb.width) * (bb.scale?.getValue?.(t) ?? bb.scale ?? 1), hasDistanceScale: bb.scaleByDistance?.getValue?.(t) != null };
    })()`);
    await evaluate(
      `(() => { window.__flights?.stopTracking?.(); return true; })()`,
    );
  }

  const fleet = report.steps.fleet || [];
  const near = report.steps.at500;
  const mid = report.steps.atMid;
  const far = report.steps.at8000km;
  const tracked = report.steps.tracked;
  const ok =
    report.steps.demoUp &&
    fleet.length >= 20 &&
    report.steps.spreadSameScreen != null &&
    report.steps.spreadSameScreen <= 1 &&
    fleet.every(
      (r) => r.hasDistanceScale === false && r.sizeInMeters === false,
    ) &&
    fleet.every((r) => r.depthFree === true) &&
    fleet.every((r) => r.vOrigin === 0) &&
    near?.width === NEAR_PX &&
    near?.hasDistanceScale === false &&
    mid?.width === MID_PX &&
    mid?.hasDistanceScale === false &&
    far?.width === FAR_PX &&
    far?.hasDistanceScale === false &&
    (!tracked ||
      (tracked.px === NEAR_PX && tracked.hasDistanceScale === false));
  report.ok = Boolean(ok);
  report.expect = {
    nearPx: NEAR_PX,
    midPx: MID_PX,
    farPx: FAR_PX,
    trackedPx: NEAR_PX,
  };
  return report;
}
