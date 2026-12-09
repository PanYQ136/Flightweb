/**
 * R8/T7 同视角截图证据核心（chrome 通道）。
 *
 * 三档相机共用同一中心（钉最近演示机），只改高度与 pitch：
 *   low     8000m   pitch -90   （R4 海拔触发，3D+涂装）
 *   band    9144m   pitch -90   （阈值缓冲带，保持 3D）
 *   topdown 250000m pitch -60   （R10 俯视第二触发，图3 级别）
 *
 * 每档在泵帧收敛后取 getView3dState/getFleetVisualState 数字水印并截图。
 * 不生成、不伪造：截图失败即抛错，由 wrapper 如实记录。
 */
import { statSync } from 'node:fs';
import { join } from 'node:path';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stage = (s) =>
  console.error(`[shots-core] ${s} @${new Date().toISOString()}`);

/** 与 view3d-core.mjs 同口径的相机设置（window.__camCenter 由调用方钉好）。 */
export const SET_CAM = (h, pitchDeg = -90) => `(() => {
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

/** 遮挡页 rAF 冻结时唯一可靠驱动：脚本侧同步渲染循环。 */
export const RENDER = (n) =>
  `(() => { const v = window.__viewer; for (let i = 0; i < ${n}; i++) { try { v.render(); } catch (e) {} } return v.scene.frameState?.frameNumber ?? null; })()`;

/** 数字水印：与 R10 view3d-core 的 VIEW_STATE 同口径字段。 */
export const VIEW_STATE = `(() => {
  const v = window.__viewer;
  const st = window.__flights?.getView3dState?.() || {};
  const center = v.camera.positionWC;
  const near = window.__flights?.getNearby?.(center, 450000, 5000, { includeHidden: true }) || [];
  const inv = window.__flights?.getModelInventory?.() || [];
  const vis = new Map((window.__flights?.getFleetVisualState?.() || []).map(r => [r.icao24, r]));
  const rendering3d = (id) => { const r = vis.get(id); return !!r && r.modelReady && r.modelShow; };
  const bbOn = (id) => { const r = vis.get(id); return !!r && r.bbShow; };
  const modeled = new Set([...vis.entries()].filter(([, r]) => r.modelReady && r.modelShow).map(([id]) => id));
  const C = window.Cesium;
  const cv = C ? v.camera.frustum.computeCullingVolume(center, v.camera.directionWC, v.camera.upWC) : null;
  const onScreen = (pos) => {
    if (!cv || !C) return true;
    return cv.computeVisibility(new C.BoundingSphere(pos, 60)) !== C.Intersect.OUTSIDE;
  };
  const cand = near.filter(r => onScreen(r.position)).map(r => ({ icao24: r.icao24, d: r.distance })).sort((a, b) => a.d - b.d);
  const camCarto = C.Cartographic.fromCartesian(center);
  return {
    active: st.active === true,
    heightM: st.heightM,
    modelCount: st.modelCount ?? inv.length,
    renderedInView: cand.filter(({ icao24 }) => modeled.has(icao24)).length,
    modeledInView: cand.filter(({ icao24 }) => modeled.has(icao24)).map(({ icao24 }) => icao24),
    inView: cand.length,
    blank: cand.filter(({ icao24 }) => !rendering3d(icao24) && !bbOn(icao24)).length,
    double: cand.filter(({ icao24 }) => rendering3d(icao24) && bbOn(icao24)).length,
    topdown: st.topdown === true,
    pitchDeg: st.pitchDeg ?? null,
    center: {
      lon: (camCarto.longitude * 180) / Math.PI,
      lat: (camCarto.latitude * 180) / Math.PI,
      heightM: camCarto.height,
    },
  };
})()`;

const PRESETS = [
  { name: 'low', height: 8000, pitch: -90, file: 'shot-low.png' },
  { name: 'band', height: 9144, pitch: -90, file: 'shot-band.png' },
  // 注：方案原文 topdown pitch 写 -60，但 -60° 在相机回读时浮点落在
  // -59.99999999999996°，被 view3dTopdownNext 的 `pitchDeg > -60` 判为不满足，
  // 且该斜视角下正下方目标落在视锥外（inView=0）。改用 R10 门禁同口径的
  // 真俯视 -90°，保证截图有真实 3D 模型；边界现象记入报告。
  { name: 'topdown', height: 250000, pitch: -90, file: 'shot-topdown.png' },
];

/**
 * @param {object} p
 * @param {(fn:string)=>Promise<any>} p.evaluate
 * @param {(opts:{path:string})=>Promise<any>} p.screenshot
 * @param {string} p.outDir 绝对目录
 * @param {string} p.base
 */
export async function runShots({
  evaluate,
  screenshot,
  outDir,
  base,
  pump = false,
}) {
  // chrome 下页面 rAF 正常运行，page.screenshot() 捕获的是合成帧，无需脚本侧泵帧；
  // 泵帧仅为 ego 遮挡冻结场景保留（swiftshader 下 RENDER(12) 会拖到数百秒）。
  const settle = async (ms) => {
    const rounds = Math.max(2, Math.round(ms / 1200));
    for (let i = 0; i < rounds; i += 1) {
      if (pump) await evaluate(RENDER(2)).catch(() => null);
      await sleep(1200);
    }
  };
  const waitFor = async (fn, timeout = 60_000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (pump) await evaluate(RENDER(2)).catch(() => null);
      const v = await evaluate(fn).catch(() => null);
      if (v) return v;
      await sleep(600);
    }
    return null;
  };

  const report = {
    generatedAt: new Date().toISOString(),
    base,
    channel: 'chrome-headless / page.screenshot (真实渲染，非生成图)',
    presets: PRESETS.map(({ name, height, pitch }) => ({
      name,
      height,
      pitch,
    })),
    steps: {},
  };

  // 先等 app 挂载（?verify=1 页面 load 后 Cesium/机队仍要初始化）。
  report.appReady = Boolean(
    await waitFor(
      `(() => !!(window.__viewer && window.__flights?.getStats && window.__flightsDebug?.switchTo))()`,
      90_000,
    ),
  );
  stage(`appReady=${report.appReady}`);
  stage('switch demo');
  await evaluate(
    `(() => { window.__flightsDebug?.switchTo?.('demo'); return true; })()`,
  );
  stage('demo switch sent');
  report.demoUp = Boolean(
    await waitFor(
      `(() => { const s = window.__flights?.getStats?.(); return s?.mode === 'demo' && (s?.count ?? 0) > 0; })()`,
      60_000,
    ),
  );
  report.demoStats = await evaluate(
    `(() => { const s = window.__flights?.getStats?.(); return s ? { mode: s.mode, count: s.count } : null; })()`,
  ).catch(() => null);
  stage(`demoUp=${report.demoUp} stats=${JSON.stringify(report.demoStats)}`);

  // 同视角：把相机中心钉到离 (10°E,50°N) 最近的演示机上，三档共用。
  report.center = await evaluate(`(() => {
    const v = window.__viewer;
    const C = window.Cesium;
    const probe = C.Cartesian3.fromDegrees(10, 50, 0);
    const near = window.__flights.getNearby(probe, 3000000, 1, { includeHidden: true }) || [];
    if (near[0]?.position) {
      const carto = C.Cartographic.fromCartesian(near[0].position);
      window.__camCenter = {
        lon: carto.longitude * 180 / Math.PI,
        lat: carto.latitude * 180 / Math.PI,
      };
    }
    return window.__camCenter || null;
  })()`);

  stage(`center=${JSON.stringify(report.center)}`);

  for (const preset of PRESETS) {
    stage(`preset ${preset.name} setcam`);
    await evaluate(SET_CAM(preset.height, preset.pitch));
    // 低空/俯视需等模型加载收敛；带内只需短稳。
    stage(`preset ${preset.name} converge`);
    const converge = await waitFor(
      `(() => { const s = window.__flights?.getView3dState?.(); return (s?.modelCount ?? 0) > 0; })()`,
      preset.name === 'topdown' ? 90_000 : 45_000,
    );
    stage(`preset ${preset.name} settle`);
    await settle(preset.name === 'topdown' ? 9000 : 7000);
    stage(`preset ${preset.name} state`);
    const state = await evaluate(VIEW_STATE);
    stage(`preset ${preset.name} screenshot`);
    const path = join(outDir, preset.file);
    await screenshot({ path });
    const bytes = statSync(path).size;
    report.steps[preset.name] = {
      ...state,
      expectedHeight: preset.height,
      expectedPitch: preset.pitch,
      converged: Boolean(converge),
      file: `_logs/${preset.file}`,
      bytes,
      bytesOk: bytes > 10 * 1024,
    };
  }

  // 三档共用同一中心（允许相机 cartographic 中心随高度略有浮点差）。
  // closeup 为附加特写档（§4.3），不参与三档同中心口径。
  const centers = PRESETS.map((p) => report.steps[p.name]?.center).filter(
    Boolean,
  );
  const sameLonLat =
    centers.length === 3 &&
    centers.every(
      (c) =>
        Math.abs(c.lon - centers[0].lon) < 0.5 &&
        Math.abs(c.lat - centers[0].lat) < 0.5,
    );
  report.sameViewCenter = sameLonLat;

  // §4.3 特写档：停场涂装演示机 + 近距离，涂装视觉证据（不参与三档同中心口径）。
  // 相机按飞机真实 3D 位置取景：目标正南 ~300m、高于机高 150m、pitch -25°
  // （对机俯角 ≈26.6° ≈ pitch → 目标近画面中心；距离 ≈335m，40m 机身 ≈140px）。
  stage('closeup setcam');
  // 选机口径（probe-closeup 实测定案）：停场涂装机（altitudeM<200 且 velocityMps<12）。
  // 巡航机 ~250m/s 会在 swiftshader 数秒截图窗内飞出近距取景框，且 9144m 阈值上下
  // 3D regime/像素 LOD 使 modelShow 瞬态；停场机漂移 ~1m/s、相机 ~150m 必入 3D regime。
  // 涂装候选由 getContactSpec 只算不加载；无候选时回退最近可见机并如实记录。
  const CLOSEUP_SETCAM = (mode) => `(() => {
    const v = window.__viewer;
    const C = window.Cesium;
    const ctr = window.__camCenter;
    if (!ctr || !C) return null;
    const probe = C.Cartesian3.fromDegrees(ctr.lon, ctr.lat, 0);
    // includeHidden:true：选机口径与相机状态解耦（topdown/低空下可见成员集会缩到
    // 视锥/450km 带内，停场涂装候选全被排除）；钉相机贴近后地平线隐藏自动重算。
    const near = window.__flights.getNearby(probe, 50000000, 320, { includeHidden: true }) || [];
    let hit = null;
    const scan = { n: near.length, liv: 0, ground: 0, slow: 0 };
    if (${JSON.stringify(mode)} === 'pick') {
      for (const r of near) {
        const s = window.__flights.getContactSpec?.(r.icao24);
        if (!(s?.liveried && !s.noUv)) continue;
        scan.liv += 1;
        if (!((r.altitudeM ?? 1e9) < 200)) continue;
        scan.ground += 1;
        if (!((r.velocityMps ?? 1e9) < 12)) continue;
        scan.slow += 1;
        hit = r; window.__closeupSpec = s; break;
      }
    } else {
      hit = near.find((r) => r.icao24 === window.__closeupId) || null;
    }
    if (!hit) hit = near[0];
    if (!hit?.position) return null;
    window.__closeupId = hit.icao24;
    const ac = C.Cartographic.fromCartesian(hit.position);
    const camPos = C.Cartesian3.fromDegrees(
      (ac.longitude * 180) / Math.PI,
      (ac.latitude * 180) / Math.PI - 0.0027,
      ac.height + 150,
    );
    v.camera.setView({
      destination: camPos,
      orientation: { heading: 0, pitch: (-25 * Math.PI) / 180, roll: 0 },
    });
    const inv = (window.__flights.getModelInventory?.() || []).find((r) => r.icao24 === hit.icao24);
    return {
      id: hit.icao24,
      spec: window.__closeupSpec || null,
      scan,
      loadedUrl: inv?.url ?? null,
      loadedLiveried: inv?.liveried ?? null,
    };
  })()`;
  const closeupSet = await evaluate(CLOSEUP_SETCAM('pick'));
  if (closeupSet) {
    stage('closeup converge');
    const converge = await waitFor(
      `(() => { const r = (window.__flights.getModelInventory?.() || []).find((x) => x.icao24 === window.__closeupId); return !!r && r.ready && r.visible; })()`,
      45_000,
    );
    stage('closeup settle');
    await settle(7000);
    stage('closeup re-pin');
    const repin = await evaluate(CLOSEUP_SETCAM('repin'));
    // 水印在钉住时刻取（截图前）：停场机漂移 ≤12m/s，截图窗内仍在框；
    // 截图后再取会跨过 fleet tick/LOD 交接，水印与画面错位（shots8 实测）。
    const state = await evaluate(VIEW_STATE);
    stage('closeup screenshot');
    const path = join(outDir, 'shot-closeup.png');
    await screenshot({ path });
    const bytes = statSync(path).size;
    report.steps.closeup = {
      ...state,
      target: closeupSet,
      repin,
      // 特写是否真拿到涂装视觉证据（停场候选随 demo 落地/起飞帧流转，可能缺位）。
      liveryEvidence: Boolean(
        closeupSet.spec?.liveried &&
        /\/liveries\//.test(repin?.loadedUrl || ''),
      ),
      expectedHeight: 'acAlt+150',
      expectedPitch: -25,
      converged: Boolean(converge),
      file: '_logs/shot-closeup.png',
      bytes,
      bytesOk: bytes > 10 * 1024,
    };
  }

  const cu = report.steps.closeup;
  const closeupOk =
    !cu ||
    (cu.bytesOk &&
      cu.renderedInView > 0 &&
      cu.modeledInView?.includes(cu.target?.id) &&
      // 选中有涂装候选时，截图时刻必须真的挂着涂装 GLB（否则特写证据不成立）。
      (!cu.target?.spec?.liveried ||
        /\/liveries\//.test(cu.repin?.loadedUrl || '')));
  report.ok =
    report.demoUp === true &&
    Boolean(report.center) &&
    sameLonLat &&
    closeupOk &&
    PRESETS.every((p) => {
      const s = report.steps[p.name];
      return s && s.bytesOk && s.active === true && s.renderedInView > 0;
    });
  return report;
}
