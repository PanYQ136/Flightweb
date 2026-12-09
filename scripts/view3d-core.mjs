/**
 * R4 视野 3D 化验收核心（chrome/ego 共用）。
 * 断言：阈值下进入/阈值上退出；缓冲带内保持；GPU 预算上限与近者优先；
 * 交接无闪空（视野内每个目标 billboard 或 model 至少一个可见）；徽标联动。
 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SET_CAM = (h, pitchDeg = -90) => `(() => {
  const v = window.__viewer;
  const c = v.camera;
  const Carto = Object.getPrototypeOf(c.positionCartographic).constructor;
  const ctr = window.__camCenter || { lon: 10, lat: 50 };
  const pos = v.scene.globe.ellipsoid.cartographicToCartesian(
    new Carto((ctr.lon * Math.PI) / 180, (ctr.lat * Math.PI) / 180, ${h}),
  );
  c.setView({ destination: pos, orientation: { heading: 0, pitch: (${pitchDeg} * Math.PI) / 180, roll: 0 } });
  return true;
})()`;

// ego 窗口被遮挡时页面 rAF/定时器冻结：驱动层同步泵帧（chrome 下多余帧无害）。
const RENDER = (n) =>
  `(() => { const v = window.__viewer; for (let i = 0; i < ${n}; i++) { try { v.render(); } catch (e) {} } return v.scene.frameState?.frameNumber ?? null; })()`;

const VIEW_STATE = `(() => {
  const v = window.__viewer;
  const st = window.__flights?.getView3dState?.() || {};
  const center = v.camera.positionWC;
  const near = window.__flights?.getNearby?.(center, 450000, 5000, { includeHidden: true }) || [];
  const inv = window.__flights?.getModelInventory?.() || [];
  // R10 权威口径：班队 map 内的 2D/3D 归属（军航层/孤儿 billboard 不算班队视觉）。
  const vis = new Map((window.__flights?.getFleetVisualState?.() || []).map(r => [r.icao24, r]));
  const rendering3d = (id) => { const r = vis.get(id); return !!r && r.modelReady && r.modelShow; };
  const bbOn = (id) => { const r = vis.get(id); return !!r && r.bbShow; };
  const modeled = new Set([...vis.entries()].filter(([, r]) => r.modelReady && r.modelShow).map(([id]) => id));
  // 只统计真正在视锥内的目标（与 eligibility 的 cull 同口径），
  // 地平线外被隐藏的 billboard 不算"闪空"。
  // 开发页没有全局 window.Cesium；CullingVolume.planes 是 Cartesian4 平面系数，
  // 直接按 a*x+b*y+c*z+d 对 60m 球体做裁剪。
  const cv = v.camera.frustum.computeCullingVolume(center, v.camera.directionWC, v.camera.upWC);
  const onScreen = (pos) => {
    if (!cv?.planes?.length) return true;
    for (const plane of cv.planes) {
      const distance = plane.x * pos.x + plane.y * pos.y + plane.z * pos.z + plane.w;
      if (distance < -60) return false;
    }
    return true;
  };
  const cand = near
    .filter(r => onScreen(r.position))
    .map(r => ({ icao24: r.icao24, d: r.distance }))
    .sort((a, b) => a.d - b.d);
  const blank = cand.filter(({ icao24 }) => !rendering3d(icao24) && !bbOn(icao24)).length;
  // R10：2D/3D 双影计数——已建模且在画的目标若 billboard 仍 show 即双影。
  const double = cand.filter(({ icao24 }) => rendering3d(icao24) && bbOn(icao24)).length;
  const badge = document.querySelector('#view3d-badge');
  const tier = globalThis.__GEV_GPU_TIER || null;
  const capNow = tier === 'low' ? 60 : tier === 'medium' ? 150 : 350;
  return {
    active: st.active === true,
    heightM: st.heightM,
    modelCount: st.modelCount ?? inv.length,
    renderedInView: cand.filter(({ icao24 }) => modeled.has(icao24)).length,
    modeledInView: cand.filter(({ icao24 }) => modeled.has(icao24)).map(({ icao24 }) => icao24),
    inView: cand.length,
    cap: capNow,
    nearestCap: cand.slice(0, capNow).map(r => r.icao24),
    modeledIds: [...modeled],
    blank,
    double,
    topdown: st.topdown === true,
    badgeHidden: badge ? badge.hidden : null,
    tier,
  };
})()`;

export async function runView3dVerify({ evaluate, base, tier = 'medium' }) {
  const waitFor = async (fn, timeout = 60_000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      await evaluate(RENDER(6)).catch(() => null);
      const v = await evaluate(fn).catch(() => null);
      if (v) return v;
      await sleep(300);
    }
    return null;
  };
  // 泵帧收敛：替代固定 sleep（遮挡页定时器冻结时 sleep 不产生任何帧）。
  const settle = async (ms) => {
    const rounds = Math.max(2, Math.round(ms / 600));
    for (let i = 0; i < rounds; i++) {
      await evaluate(RENDER(12)).catch(() => null);
      await sleep(300);
    }
  };
  const report = {
    generatedAt: new Date().toISOString(),
    base,
    tier,
    steps: {},
  };
  report.steps.liveUp = Boolean(
    await waitFor(() => {
      const s = window.__flights?.getStats?.();
      return s?.mode === 'live' && (s?.count ?? 0) > 0;
    }, 150_000),
  );
  await evaluate(`globalThis.__GEV_GPU_TIER = ${JSON.stringify(tier)}`);
  const cap = tier === 'low' ? 60 : tier === 'medium' ? 150 : 350;

  // 确定性密度：live 上游限流时欧洲视锥可能为空，断言会空转。
  // 与 icons/livery 核心同口径切 demo（320 架、12 航路），liveUp 仍单独断言。
  await evaluate(
    `(() => { window.__flightsDebug?.switchTo?.('demo'); return true; })()`,
  );
  report.steps.demoUp = Boolean(
    await waitFor(() => {
      const s = window.__flights?.getStats?.();
      return s?.mode === 'demo' && (s?.count ?? 0) > 0;
    }, 60_000),
  );
  // 相机中心钉在离 (10°E,50°N) 最近的演示机位置上：8km 视锥内必须有目标，
  // 否则低空步断言空转（区域中心可能恰好在航路间隙）。
  await evaluate(`(() => {
    const v = window.__viewer;
    const Carto = Object.getPrototypeOf(v.camera.positionCartographic).constructor;
    const center = v.scene.globe.ellipsoid.cartographicToCartesian(
      new Carto((10 * Math.PI) / 180, (50 * Math.PI) / 180, 0),
    );
    const near = window.__flights.getNearby(center, 3000000, 1, { includeHidden: true }) || [];
    if (near[0]?.position) {
      const carto = Carto.fromCartesian(near[0].position);
      window.__camCenter = { lon: carto.longitude * 180 / Math.PI, lat: carto.latitude * 180 / Math.PI };
    }
    return window.__camCenter || null;
  })()`);

  await evaluate(SET_CAM(20000, -45)); // R4 海拔触发在非俯视 pitch 下单独验证
  await settle(4000);
  report.steps.high = await evaluate(VIEW_STATE);

  await evaluate(SET_CAM(8000)); // 俯视：低空步视锥内必须含钉定目标
  const entered = await waitFor(
    'window.__flights?.getView3dState?.().active === true',
    30_000,
  );
  await settle(9000); // 模型加载 + 交接收敛
  report.steps.low = await evaluate(VIEW_STATE);

  await evaluate(SET_CAM(9144)); // 缓冲带内：应保持 active
  await settle(3500);
  report.steps.bandHoldActive = await evaluate(VIEW_STATE);

  await evaluate(SET_CAM(12000, -45)); // 退出带外
  const exited = await waitFor(
    'window.__flights?.getView3dState?.().active === false',
    30_000,
  );
  await settle(3000);
  report.steps.backHigh = await evaluate(VIEW_STATE);

  await evaluate(SET_CAM(9144, -45)); // 带内从 false：应保持 false
  await settle(3500);
  report.steps.bandHoldInactive = await evaluate(VIEW_STATE);

  // --- R10：俯视第二触发（high 档）+ 迟滞 + 非俯视不触发 + 无双影 ---------
  await evaluate(`globalThis.__GEV_GPU_TIER = 'high'`);
  await evaluate(SET_CAM(250000)); // ≤270km 进入带（300km 恰在迟滞带内，从 false 进不去）
  await settle(9000);
  // swiftshader/真机 GLB 解析时序差异：等到视野内确有在画模型再采样（上限 60s）。
  await waitFor(
    `(() => { const s = window.__flights?.getView3dState?.(); return (s?.modelCount ?? 0) > 0; })()`,
    60_000,
  );
  await settle(6000);
  report.steps.topdown = await evaluate(VIEW_STATE);

  await evaluate(SET_CAM(320000)); // 300km ±10% 带内：保持 active
  await settle(3500);
  report.steps.bandHoldTopdown = await evaluate(VIEW_STATE);

  await evaluate(SET_CAM(360000)); // 带外退出
  await settle(3500);
  report.steps.topdownExit = await evaluate(VIEW_STATE);

  await evaluate(SET_CAM(200000, -45)); // 斜视：第二触发不参与
  await settle(3500);
  report.steps.obliqueNoTopdown = await evaluate(VIEW_STATE);
  await evaluate(`globalThis.__GEV_GPU_TIER = ${JSON.stringify(tier)}`);

  const low = report.steps.low || {};
  const td = report.steps.topdown || {};
  const effCap = low.cap ?? cap;
  const nearest = new Set(low.nearestCap || []);
  // 近者优先口径：视野内已 3D 化的目标必须落在最近 cap 名单内（视野外保留模型不参与）。
  const nearestFirst = (low.modeledInView || []).every(
    (id) => nearest.has(id) || id === report.steps.trackedId,
  );
  // R10：图3 同视角（俯视 250km）high 档视野内 3D 化比例 ≥80%（只算真正在画的模型）。
  const tdRatio =
    (td.inView ?? 0) > 0 ? (td.renderedInView ?? 0) / td.inView : null;
  const ok =
    report.steps.liveUp &&
    report.steps.demoUp &&
    report.steps.high?.active === false &&
    Boolean(entered) &&
    low.active === true &&
    (low.modelCount ?? 0) <= effCap &&
    (low.modelCount ?? 0) >= Math.min(low.inView ?? 0, effCap) - 5 &&
    nearestFirst &&
    (low.blank ?? 1) === 0 &&
    (low.double ?? 1) === 0 &&
    report.steps.bandHoldActive?.active === true &&
    Boolean(exited) &&
    report.steps.backHigh?.active === false &&
    report.steps.bandHoldInactive?.active === false &&
    low.badgeHidden === false &&
    report.steps.backHigh?.badgeHidden === true &&
    td.active === true &&
    td.topdown === true &&
    tdRatio != null &&
    tdRatio >= 0.8 &&
    (td.double ?? 1) === 0 &&
    (td.blank ?? 1) === 0 &&
    report.steps.bandHoldTopdown?.active === true &&
    report.steps.topdownExit?.active === false &&
    report.steps.obliqueNoTopdown?.topdown === false &&
    report.steps.obliqueNoTopdown?.active === false;
  report.ok = Boolean(ok);
  report.tdRatio = tdRatio;
  return report;
}
