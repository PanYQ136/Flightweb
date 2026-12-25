/**
 * 离线演示的“极端场景 + 动态航线模拟”面板。
 *
 * 这个面板随 demo 模式挂载：`?demo=...` 冷启动、状态栏手动切换或实时失败回退都会出现。
 * - 从 `extremeScenarios.js` 读取预设航路（含高度、速度、阶段、事件）；
 * - 在 `scene.preUpdate` 中用 `performance.now()` 锚点逐帧推进模型；
 * - 跟随与实时模式共用 Cesium EntityView：`viewer.trackedEntity` 持续跟机，
 *   滚轮/拖拽由 trackedCamera 的稳定缩放逻辑处理，不退出跟随；
 * - 已飞轨迹采用 body（定距静态数组）+ head（2 点动态衔接）双实体模式，避免每帧重建整条几何；
 * - 不接网络、不读实时源；验收可通过 `globalThis.__variflightDemoScenario` 控制。
 */
import * as Cesium from 'cesium';
import './demoScenarioPanel.css';
import {
  EXTREME_ROUTES,
  scenarioPathLengthKm,
  scenarioPathPositions,
  scenarioSample,
} from '../sources/demo/extremeScenarios.js';
import { scenarioAttitude } from '../sources/demo/scenarioAttitude.js';
import {
  applyTrackedCameraFrame,
  trackedSelectionViewFrom,
} from '../view/trackedCamera.js';
import {
  registerPickOwner,
  unregisterPickOwner,
} from '../view/pickRegistry.js';

const COLORS = {
  planned: Cesium.Color.fromCssColorString('#55b7ff').withAlpha(0.75),
  plannedDepthFail: Cesium.Color.fromCssColorString('#55b7ff').withAlpha(0.28),
  flown: Cesium.Color.fromCssColorString('#4df0a3').withAlpha(0.95),
  flownDepthFail: Cesium.Color.fromCssColorString('#4df0a3').withAlpha(0.38),
  event: Cesium.Color.fromCssColorString('#f6c85f'),
};
const DEFAULT_MODEL = '/models/csl/types/b738.glb';
const MAX_TRAIL_POINTS = 1200;
/** 贴地/低高度投影模式的固定离椭球面高度（m），配合 ArcType.NONE + depthFailMaterial 避免重建 GroundPolylinePrimitive 与近景竖墙。 */
const LOW_ALT_PROJECTION_M = 15;
const SPEED_MIN = 0.1;
const SPEED_MAX = 30;
const SPEED_RATIO = SPEED_MAX / SPEED_MIN;
const SLIDER_STEPS = 1000;
const QUICK_SPEEDS = [0.5, 1, 10, 30];
const FOLLOW_RANGE_M = 480;
const PICK_OWNER_ID = 'demo-extreme';
const PICK_ID_PREFIX = 'demo-extreme-';

function cartesianAt(sample, lowAltProjection = false) {
  return Cesium.Cartesian3.fromDegrees(
    sample.longitude,
    sample.latitude,
    lowAltProjection
      ? LOW_ALT_PROJECTION_M
      : Math.max(0, sample.altFt) * 0.3048,
  );
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function speedToSlider(speed) {
  const s = clamp(Number(speed) || 1, SPEED_MIN, SPEED_MAX);
  return Math.round(
    (Math.log(s / SPEED_MIN) / Math.log(SPEED_RATIO)) * SLIDER_STEPS,
  );
}

function sliderToSpeed(sliderVal) {
  const norm = clamp((Number(sliderVal) || 0) / SLIDER_STEPS, 0, 1);
  return clamp(SPEED_MIN * Math.pow(SPEED_RATIO, norm), SPEED_MIN, SPEED_MAX);
}

function formatSpeed(speed) {
  if (speed < 10) return `${speed.toFixed(2)}×`;
  return `${speed.toFixed(1)}×`;
}

function fitCamera(viewer, route) {
  const points = scenarioPathPositions(route, 64).map((p) =>
    cartesianAt(p, false),
  );
  if (!points.length) return;
  const sphere = Cesium.BoundingSphere.fromPoints(points);
  const range = Math.max(30_000, Math.min(sphere.radius * 2.2, 4_000_000));
  viewer.camera.lookAtTransform(Cesium.Matrix4.IDENTITY);
  viewer.camera.flyToBoundingSphere(sphere, {
    duration: 1.0,
    offset: new Cesium.HeadingPitchRange(0, -0.52, range),
  });
}

function css(doc, tag, className, text) {
  const el = doc.createElement(tag);
  if (className) el.className = className;
  if (text != null) el.textContent = text;
  return el;
}

export function createDemoScenarioPanel({
  viewer,
  host,
  enabled = false,
  doc = globalThis.document,
} = {}) {
  if (!enabled || !viewer || !host?.appendChild) {
    return { element: null, open() {}, dispose() {} };
  }

  const root = css(doc, 'section', 'dsp');
  root.id = 'demo-scenario-panel';
  root.setAttribute('aria-label', 'Extreme flight scenarios');
  const head = css(doc, 'div', 'dsp-head');
  const title = css(doc, 'b', 'dsp-title', '极端场景 · Extreme');
  const toggle = css(doc, 'button', 'dsp-toggle', '展开');
  toggle.type = 'button';
  toggle.setAttribute('aria-expanded', 'false');
  head.append(title, toggle);
  const body = css(doc, 'div', 'dsp-body');
  body.hidden = true;

  const select = css(doc, 'select', 'dsp-select');
  select.setAttribute('aria-label', '选择极端场景');
  EXTREME_ROUTES.forEach((route, index) => {
    const option = doc.createElement('option');
    option.value = String(index);
    option.textContent = `${route.flight} · ${route.label}`;
    select.appendChild(option);
  });

  const summary = css(doc, 'div', 'dsp-summary');
  const legend = css(doc, 'div', 'dsp-legend');
  const legendPlanned = css(doc, 'span', 'dsp-legend-item');
  legendPlanned.append(
    css(doc, 'i', 'dsp-legend-swatch is-planned'),
    doc.createTextNode('计划航路'),
  );
  const legendFlown = css(doc, 'span', 'dsp-legend-item');
  legendFlown.append(
    css(doc, 'i', 'dsp-legend-swatch is-flown'),
    doc.createTextNode('已飞轨迹'),
  );
  const altModeBtn = css(doc, 'button', 'dsp-alt-mode', '贴地航线');
  altModeBtn.type = 'button';
  altModeBtn.title = '切换贴地投影与 3D 真实高度航线';
  legend.append(legendPlanned, legendFlown, altModeBtn);

  const phase = css(doc, 'div', 'dsp-phase', '待选择场景');
  const metrics = css(doc, 'div', 'dsp-metrics');
  const progress = css(doc, 'div', 'dsp-progress', '0%');
  const progressBar = css(doc, 'div', 'dsp-progress-bar');
  const progressFill = css(doc, 'i', 'dsp-progress-fill');
  progressBar.append(progressFill, progress);

  const controls = css(doc, 'div', 'dsp-controls');
  const play = css(doc, 'button', 'dsp-btn', '播放');
  play.type = 'button';
  const reset = css(doc, 'button', 'dsp-btn', '重置');
  reset.type = 'button';
  const locate = css(doc, 'button', 'dsp-btn', '定位');
  locate.type = 'button';
  const follow = css(doc, 'button', 'dsp-btn', '跟随');
  follow.type = 'button';
  controls.append(play, reset, locate, follow);

  const speedRow = css(doc, 'div', 'dsp-speed-row');
  const speedSlider = css(doc, 'input', 'dsp-slider');
  speedSlider.type = 'range';
  speedSlider.min = '0';
  speedSlider.max = String(SLIDER_STEPS);
  speedSlider.step = '1';
  speedSlider.setAttribute('aria-label', '播放倍速调节');
  const speedValue = css(doc, 'span', 'dsp-speed-val', '1.00×');
  const speeds = css(doc, 'div', 'dsp-speeds');
  const speedButtons = QUICK_SPEEDS.map((n) => {
    const b = css(doc, 'button', 'dsp-speed', `${n}×`);
    b.type = 'button';
    b.dataset.speed = String(n);
    speeds.appendChild(b);
    return b;
  });
  speedRow.append(speedSlider, speedValue, speeds);

  body.append(
    select,
    summary,
    legend,
    phase,
    metrics,
    progressBar,
    controls,
    speedRow,
  );
  root.append(head, body);
  host.appendChild(root);
  // `demo-extreme-aircraft` 用透明点提供 EntityView 包围球，点本身可被
  // scene.pick 命中；把 demo 实体登记为独立 pick owner，实时航班点击
  // 会把它当作兄弟图层而不是空域，避免误清实时跟随。
  registerPickOwner(PICK_OWNER_ID, (pickedId) =>
    String(pickedId).startsWith(PICK_ID_PREFIX),
  );

  const state = {
    index: 0,
    progress: 0,
    playing: false,
    speed: 1,
    follow: false,
    altitudeMode: 'ground',
    active: false,
    route: null,
    aircraft: null,
    planned: null,
    trail: null,
    trailHead: null,
    eventEntities: [],
    trailBakedPoints: [],
    trailHeadVisible: false,
    trailSampleKm: 0.25,
    lastTrailDistKm: -Infinity,
    routeLengthKm: 0,
    modelPrimitive: null,
    modelReady: false,
    modelToken: 0,
    modelError: null,
    anchorMs: 0,
    anchorProgress: 0,
    cameraFrameStop: null,
    lastReadoutMs: 0,
    rafId: 0,
    ready: false,
  };

  // 复用临时对象与 2 点 head 数组，避免逐帧 GC 分配。
  const _scratchHpr = new Cesium.HeadingPitchRoll();
  const _scratchMatrix = new Cesium.Matrix4();
  const _scratchHeadPos = new Cesium.Cartesian3();
  const _headPositions = [new Cesium.Cartesian3(), new Cesium.Cartesian3()];
  // 场景航路按压缩时长播放，洲际航段（XTR2/XTR5）每帧可前进数百米至公里级；
  // CesiumWidget._onTick 的 EntityView 在场景 preUpdate 推进进度之前采样，
  // 相机因此落后 1–3 帧、高速航段上飞机会冲出画面。这里在 preUpdate 推进
  // 进度并更新模型后，用同一采样位置同步重建相机 ENU 跟随帧；相机局部偏移
  // 直接沿用 camera.position，因此滚轮缩放/拖拽环绕仍然有效。
  const _followFrame = new Cesium.Matrix4();
  const _followOffset = new Cesium.Cartesian3();
  // 上一次真正应用到 camera.transform 的 ENU 帧。只有 camera.transform
  // 仍等于它，才说明当前局部系归本面板所有；否则说明外部模块接管了
  // 相机（机场 flyTo、实时跟踪等），此时只退出跟随、不去改写外部相机。
  const _appliedFollowFrame = new Cesium.Matrix4();
  let _followFrameApplied = false;
  let _lastFollowProgress = NaN;

  function resetFollowFrameState() {
    _followFrameApplied = false;
    _lastFollowProgress = NaN;
  }

  function syncFollowCamera() {
    if (!state.follow || !state.aircraft) return;
    if (viewer.trackedEntity !== state.aircraft) return;
    if (viewer.scene.mode === Cesium.SceneMode.MORPHING) return;
    const progress = state.progress;
    // 先核验相机局部系所有权，再做进度去重：即使暂停/播完，外部把
    // transform 复位为 world 或换成别的 ENU 也要退出跟随。
    const transform = viewer.camera.transform;
    if (Cesium.Matrix4.equals(transform, Cesium.Matrix4.IDENTITY)) {
      // 首次进入跟随时 applyTrackedCameraFrame 可能尚未建立 ENU 变换；
      // 若已经建立过又被复位为 world，说明外部代码接管/重置了相机。
      if (_followFrameApplied) exitFollow({ resetViewToAircraft: true });
      return;
    }
    if (
      _followFrameApplied &&
      !Cesium.Matrix4.equalsEpsilon(transform, _appliedFollowFrame, 1e-6)
    ) {
      // 外部代码替换了相机局部系：不把它当成本面板的局部偏移，直接退出跟随。
      exitFollow({ resetViewToAircraft: true });
      return;
    }
    // EntityView 每个 tick 会先把 camera.position（局部偏移）保存下来，
    // 外部把 transform 重置为 world 后，EntityView 会立刻把 ENU 帧装回去，
    // 但局部偏移已经变成地球半径量级。检测这种被污染的局部偏移并退出跟随，
    // 否则后续 lookAtTransform 会把相机甩到异常高度。
    if (
      _followFrameApplied &&
      Cesium.Cartesian3.magnitude(viewer.camera.position) > 2_000_000
    ) {
      exitFollow({ resetViewToAircraft: true });
      return;
    }
    if (_followFrameApplied && progress === _lastFollowProgress) return;
    const sample = sampleAt();
    if (!sample) return;
    const position = cartesianAt(sample, false);
    Cesium.Transforms.eastNorthUpToFixedFrame(
      position,
      Cesium.Ellipsoid.WGS84,
      _followFrame,
    );
    Cesium.Cartesian3.clone(viewer.camera.position, _followOffset);
    // 落地/低空时不允许相机局部偏移沉到地面以下（XTR6 落地、仰视拖拽）。
    const altM = Math.max(0, Number(sample.altFt) || 0) * 0.3048;
    if (altM < 50 && _followOffset.z < 5) _followOffset.z = 5;
    // 正上方俯视时水平偏移接近 0，给一点微小偏移防局部 up 退化。
    if (Math.abs(_followOffset.x) < 1e-3 && Math.abs(_followOffset.y) < 1e-3) {
      _followOffset.x = 0.01;
    }
    viewer.camera.lookAtTransform(_followFrame, _followOffset);
    Cesium.Matrix4.clone(_followFrame, _appliedFollowFrame);
    _followFrameApplied = true;
    _lastFollowProgress = progress;
  }

  function routeAt() {
    return EXTREME_ROUTES[state.index] || EXTREME_ROUTES[0];
  }

  function sampleAt(progressVal = state.progress) {
    return scenarioSample(routeAt(), clamp(progressVal, 0, 1));
  }

  function currentAttitude(progressVal = state.progress) {
    return scenarioAttitude(routeAt(), progressVal);
  }

  function syncAnchor(nowMs = performance.now()) {
    state.anchorMs = nowMs;
    state.anchorProgress = state.progress;
  }

  function updateSpeedUI() {
    speedSlider.value = String(speedToSlider(state.speed));
    speedValue.textContent = formatSpeed(state.speed);
    for (const b of speedButtons) {
      const target = Number(b.dataset.speed);
      b.classList.toggle('is-active', Math.abs(target - state.speed) < 0.01);
    }
  }

  function setSpeed(nextSpeed) {
    const nowMs = performance.now();
    if (state.playing) advanceProgress(nowMs);
    state.speed = clamp(Number(nextSpeed) || 1, SPEED_MIN, SPEED_MAX);
    syncAnchor(nowMs);
    updateSpeedUI();
    updateReadout(true);
  }

  function exitFollow({ resetViewToAircraft = false } = {}) {
    const wasActive = state.follow || Boolean(state.cameraFrameStop);
    state.follow = false;
    follow.classList.remove('is-active');
    state.cameraFrameStop?.();
    state.cameraFrameStop = null;
    if (viewer.trackedEntity === state.aircraft) {
      viewer.trackedEntity = undefined;
    }
    if (resetViewToAircraft && !viewer.isDestroyed?.()) {
      // 外部接管把 EntityView 的局部偏移污染成地球半径量级，不能直接
      // 还原旧 pose；改用一个以当前飞机为中心的安全视角。
      const sample = sampleAt();
      viewer.camera.lookAtTransform(Cesium.Matrix4.IDENTITY);
      if (sample) {
        viewer.camera.lookAt(
          cartesianAt(sample, false),
          new Cesium.HeadingPitchRange(
            0,
            -Cesium.Math.toRadians(35),
            FOLLOW_RANGE_M * 2,
          ),
        );
      }
    } else if (_followFrameApplied || wasActive) {
      // 仅当局部系仍归本面板所有时才复位；若外部模块已改写 transform，
      // 直接 lookAtTransform(IDENTITY) 会破坏对方的相机姿态。
      if (
        _followFrameApplied &&
        !viewer.isDestroyed?.() &&
        Cesium.Matrix4.equalsEpsilon(
          viewer.camera.transform,
          _appliedFollowFrame,
          1e-6,
        )
      ) {
        viewer.camera.lookAtTransform(Cesium.Matrix4.IDENTITY);
      }
    }
    resetFollowFrameState();
  }

  function enterFollow() {
    if (!state.active || !state.aircraft) return;
    exitFollow();
    state.follow = true;
    follow.classList.add('is-active');
    viewer.camera.cancelFlight?.();
    state.aircraft.viewFrom = trackedSelectionViewFrom(FOLLOW_RANGE_M);
    viewer.trackedEntity = state.aircraft;
    state.cameraFrameStop =
      applyTrackedCameraFrame(
        viewer,
        state.aircraft,
        state.aircraft.viewFrom,
      ) || null;
    viewer.scene.requestRender?.();
  }

  function updateModelPose() {
    if (!state.modelPrimitive || !state.modelReady) return;
    const pose = currentAttitude();
    if (!pose) return;
    const pos = cartesianAt(pose.sample, false);
    _scratchHpr.heading = Cesium.Math.toRadians(pose.track + 180);
    _scratchHpr.pitch = Cesium.Math.toRadians(pose.pitchDeg);
    _scratchHpr.roll = Cesium.Math.toRadians(pose.rollDeg);
    Cesium.Transforms.headingPitchRollToFixedFrame(
      pos,
      _scratchHpr,
      Cesium.Ellipsoid.WGS84,
      Cesium.Transforms.eastNorthUpToFixedFrame,
      _scratchMatrix,
    );
    Cesium.Matrix4.clone(_scratchMatrix, state.modelPrimitive.modelMatrix);
  }

  function loadScenarioModel(route) {
    const token = ++state.modelToken;
    state.modelReady = false;
    state.modelError = null;
    Cesium.Model.fromGltfAsync({
      url: route.modelUrl || DEFAULT_MODEL,
      minimumPixelSize: 32,
      maximumScale: 100000,
      scale: 1,
      show: true,
    })
      .then((model) => {
        if (
          token !== state.modelToken ||
          !state.active ||
          viewer.isDestroyed()
        ) {
          if (!model.isDestroyed()) model.destroy();
          return;
        }
        state.modelPrimitive = viewer.scene.primitives.add(model);
        state.modelReady = true;
        updateModelPose();
        viewer.scene.requestRender?.();
      })
      .catch((error) => {
        state.modelError = String(error?.message || error);
        console.warn('[demoScenario] model load failed', state.modelError);
      });
  }

  function commitTrailBody() {
    if (!state.trail) return;
    // 仅在固化点新增/重置时复制并赋值静态数组，不触发每帧重建。
    state.trail.polyline.positions = state.trailBakedPoints.slice();
    state.trail.show = state.trailBakedPoints.length > 1;
  }

  function syncTrailHeadPoint() {
    const sample = sampleAt();
    const baked = state.trailBakedPoints;
    if (!sample || !baked.length) {
      state.trailHeadVisible = false;
      return;
    }
    const isLow = state.altitudeMode === 'ground';
    Cesium.Cartesian3.fromDegrees(
      sample.longitude,
      sample.latitude,
      isLow ? LOW_ALT_PROJECTION_M : Math.max(0, sample.altFt) * 0.3048,
      Cesium.Ellipsoid.WGS84,
      _scratchHeadPos,
    );
    const lastBaked = baked[baked.length - 1];
    if (Cesium.Cartesian3.distanceSquared(lastBaked, _scratchHeadPos) < 1) {
      state.trailHeadVisible = false;
      return;
    }
    Cesium.Cartesian3.clone(lastBaked, _headPositions[0]);
    Cesium.Cartesian3.clone(_scratchHeadPos, _headPositions[1]);
    state.trailHeadVisible = true;
  }

  function rebuildTrailFromStart() {
    const route = routeAt();
    const isLow = state.altitudeMode === 'ground';
    const currentDistKm = state.routeLengthKm * state.progress;
    const spacingKm = Math.max(
      0.15,
      state.routeLengthKm / (MAX_TRAIL_POINTS - 2),
    );
    state.trailSampleKm = spacingKm;
    const baked = [];
    if (state.progress > 0) {
      const steps = Math.min(
        MAX_TRAIL_POINTS - 1,
        Math.floor(currentDistKm / spacingKm),
      );
      for (let i = 0; i <= steps; i++) {
        const dKm = Math.min(currentDistKm, i * spacingKm);
        const p = state.routeLengthKm > 0 ? dKm / state.routeLengthKm : 0;
        const s = scenarioSample(route, p);
        if (s) baked.push(cartesianAt(s, isLow));
      }
      state.lastTrailDistKm = steps * spacingKm;
    } else {
      const s0 = scenarioSample(route, 0);
      if (s0) baked.push(cartesianAt(s0, isLow));
      state.lastTrailDistKm = 0;
    }
    state.trailBakedPoints = baked;
    commitTrailBody();
    syncTrailHeadPoint();
  }

  function appendTrailIfNeeded() {
    const currentDistKm = state.routeLengthKm * state.progress;
    const isLow = state.altitudeMode === 'ground';
    let appended = false;
    if (currentDistKm - state.lastTrailDistKm >= state.trailSampleKm) {
      const route = routeAt();
      while (
        currentDistKm - state.lastTrailDistKm >= state.trailSampleKm &&
        state.trailBakedPoints.length < MAX_TRAIL_POINTS - 1
      ) {
        const nextDistKm = state.lastTrailDistKm + state.trailSampleKm;
        const p =
          state.routeLengthKm > 0 ? nextDistKm / state.routeLengthKm : 0;
        const s = scenarioSample(route, p);
        if (s) {
          state.trailBakedPoints.push(cartesianAt(s, isLow));
          appended = true;
        }
        state.lastTrailDistKm = nextDistKm;
      }
    }
    if (appended) commitTrailBody();
    syncTrailHeadPoint();
  }

  function createRoutePolylines() {
    const route = routeAt();
    const isLow = state.altitudeMode === 'ground';

    if (state.planned) viewer.entities.remove(state.planned);
    if (state.trail) viewer.entities.remove(state.trail);
    if (state.trailHead) viewer.entities.remove(state.trailHead);

    state.planned = viewer.entities.add({
      id: 'demo-extreme-planned',
      polyline: {
        positions: scenarioPathPositions(route, { maxChordKm: 2 }).map((p) =>
          cartesianAt(p, isLow),
        ),
        width: 3,
        material: COLORS.planned,
        depthFailMaterial: COLORS.plannedDepthFail,
        arcType: Cesium.ArcType.NONE,
        clampToGround: false,
      },
    });

    state.trail = viewer.entities.add({
      id: 'demo-extreme-trail',
      polyline: {
        positions: [],
        width: 5,
        material: COLORS.flown,
        depthFailMaterial: COLORS.flownDepthFail,
        arcType: Cesium.ArcType.NONE,
        clampToGround: false,
      },
      show: false,
    });

    state.trailHead = viewer.entities.add({
      id: 'demo-extreme-trail-head',
      polyline: {
        positions: new Cesium.CallbackProperty(() => _headPositions, false),
        width: 5,
        material: COLORS.flown,
        depthFailMaterial: COLORS.flownDepthFail,
        arcType: Cesium.ArcType.NONE,
        clampToGround: false,
      },
      show: new Cesium.CallbackProperty(() => state.trailHeadVisible, false),
    });
  }

  function updateReadout(force = false) {
    const now = performance.now();
    if (!force && now - state.lastReadoutMs < 80) return;
    state.lastReadoutMs = now;
    const pose = currentAttitude();
    const route = routeAt();
    if (!pose) return;
    const percent = Math.round(state.progress * 100);
    progress.textContent = `${percent}%`;
    progressFill.style.width = `${percent}%`;
    phase.textContent =
      `${pose.sample.phase || '航路'} · ${pose.sample.event || ''}`.trim();
    const highGround =
      state.altitudeMode === 'ground' && pose.sample.altFt > 3000;
    metrics.textContent = `高度 ${Math.round(pose.sample.altFt).toLocaleString()} ft · 速度 ${Math.round(pose.sample.speedKts)} kt · 航向 ${Math.round(pose.track)}° · 俯仰 ${pose.pitchDeg.toFixed(1)}° · 滚转 ${pose.rollDeg.toFixed(1)}° · ${route.durationSec}s 压缩${highGround ? ' · 贴地投影高空不可见，可切「3D 高度」' : ''}`;
    summary.textContent = route.summary;
    play.textContent = state.playing ? '暂停' : '播放';
    play.classList.toggle('is-playing', state.playing);
    altModeBtn.textContent =
      state.altitudeMode === 'ground' ? '低空投影' : '3D 高度';
    altModeBtn.classList.toggle('is-active', state.altitudeMode === '3d');
  }

  function createEntities() {
    const route = routeAt();
    if (!sampleAt(0)) return;
    const isLow = state.altitudeMode === 'ground';
    state.routeLengthKm = scenarioPathLengthKm(route);

    state.aircraft = viewer.entities.add({
      id: 'demo-extreme-aircraft',
      position: new Cesium.CallbackProperty(() => {
        const sample = sampleAt();
        return sample ? cartesianAt(sample, false) : undefined;
      }, false),
      // EntityView 只有在实体存在可视对象、包围球状态为 DONE 时才逐帧更新
      // trackedEntity。模型是独立 primitive，这里用透明 1px 点提供包围球，
      // 不参与画面显示。
      point: {
        pixelSize: 1,
        color: Cesium.Color.TRANSPARENT,
      },
    });
    loadScenarioModel(route);
    createRoutePolylines();

    route.waypoints.forEach((point, i) => {
      if (!point.event) return;
      const entity = viewer.entities.add({
        id: `demo-extreme-event-${state.index}-${i}`,
        position: cartesianAt(point, isLow),
        point: {
          pixelSize: 6,
          color: COLORS.event,
          outlineColor: Cesium.Color.BLACK.withAlpha(0.65),
          outlineWidth: 2,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
        label: {
          text: point.event,
          font: '12px sans-serif',
          fillColor: COLORS.event,
          outlineColor: Cesium.Color.BLACK.withAlpha(0.8),
          outlineWidth: 2,
          style: Cesium.LabelStyle.FILL_AND_OUTLINE,
          pixelOffset: new Cesium.Cartesian2(0, -14),
          distanceDisplayCondition: new Cesium.DistanceDisplayCondition(
            0,
            4_000_000,
          ),
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
      });
      entity.show = new Cesium.CallbackProperty(() => {
        const sample = sampleAt();
        if (!sample) return false;
        return sample.segmentIndex === i || sample.segmentIndex === i - 1;
      }, false);
      state.eventEntities.push(entity);
    });

    state.ready = true;
    rebuildTrailFromStart();
    updateModelPose();
    updateReadout(true);
  }

  function destroyEntities() {
    exitFollow();
    state.modelToken += 1;
    if (state.modelPrimitive) {
      viewer.scene.primitives.remove(state.modelPrimitive);
      state.modelPrimitive = null;
    }
    state.modelReady = false;
    for (const entity of [
      state.aircraft,
      state.planned,
      state.trail,
      state.trailHead,
      ...state.eventEntities,
    ]) {
      if (entity) viewer.entities.remove(entity);
    }
    state.aircraft = null;
    state.planned = null;
    state.trail = null;
    state.trailHead = null;
    state.eventEntities = [];
    state.trailBakedPoints = [];
    state.trailHeadVisible = false;
    state.ready = false;
  }

  function advanceProgress(nowMs) {
    if (!state.playing) return;
    const durationSec = state.route?.durationSec || 120;
    const elapsedSec = Math.max(0, (nowMs - state.anchorMs) / 1000);
    const nextProgress = clamp(
      state.anchorProgress + (elapsedSec * state.speed) / durationSec,
      0,
      1,
    );
    state.progress = nextProgress;
    if (nextProgress >= 1) {
      state.playing = false;
      state.progress = 1;
      syncAnchor(nowMs);
    }
  }

  function pumpRenderLoop() {
    if (!state.active || !state.playing) {
      state.rafId = 0;
      return;
    }
    viewer.scene.requestRender?.();
    state.rafId = requestAnimationFrame(pumpRenderLoop);
  }

  function ensureRenderPump() {
    if (!state.rafId && state.playing) {
      state.rafId = requestAnimationFrame(pumpRenderLoop);
    }
  }

  function onScenePreUpdate() {
    if (!state.active) return;
    const nowMs = performance.now();
    if (state.playing) {
      advanceProgress(nowMs);
      appendTrailIfNeeded();
      updateModelPose();
      updateReadout();
    }
    // 与当前采样同帧对齐跟随相机；暂停/拖动时间轴后也保持画面与飞机一致。
    syncFollowCamera();
  }

  const removePreUpdate =
    viewer.scene.preUpdate.addEventListener(onScenePreUpdate);

  // 外部图层（实时航班、卫星等）抢占 viewer.trackedEntity 时，
  // 与实时模式一样立即退出本面板的跟随，避免按钮高亮与实际相机状态不一致。
  const removeTrackedChanged =
    viewer.trackedEntityChanged?.addEventListener?.((entity) => {
      if (state.follow && entity !== state.aircraft) exitFollow();
    }) ?? null;

  function resetSimulation(index = state.index) {
    const wasFollowing = state.follow;
    state.index = clamp(index, 0, EXTREME_ROUTES.length - 1);
    state.route = routeAt();
    state.progress = 0;
    state.active = true;
    syncAnchor();
    destroyEntities();
    createEntities();
    select.value = String(state.index);
    toggle.textContent = '收起';
    toggle.setAttribute('aria-expanded', 'true');
    body.hidden = false;
    if (wasFollowing) enterFollow();
    viewer.scene.requestRender?.();
  }

  function playSimulation() {
    if (!state.active) resetSimulation();
    if (state.progress >= 1) {
      state.progress = 0;
      rebuildTrailFromStart();
    }
    state.playing = true;
    syncAnchor();
    updateReadout(true);
    ensureRenderPump();
    const win = doc.defaultView ?? globalThis.window;
    const Ctor = win?.CustomEvent || globalThis.CustomEvent;
    if (
      typeof win?.dispatchEvent === 'function' &&
      typeof Ctor === 'function'
    ) {
      win.dispatchEvent(new Ctor('gev:demo-playback-started'));
    }
  }

  function pauseSimulation() {
    if (state.playing) advanceProgress(performance.now());
    state.playing = false;
    syncAnchor();
    updateReadout(true);
    viewer.scene.requestRender?.();
  }

  function seekSimulation(value) {
    if (!state.active) resetSimulation();
    state.playing = false;
    state.progress = clamp(Number(value) || 0, 0, 1);
    syncAnchor();
    rebuildTrailFromStart();
    updateModelPose();
    updateReadout(true);
    viewer.scene.requestRender?.();
  }

  function open(index = state.index) {
    resetSimulation(index);
    if (!state.follow) enterFollow();
    if (!state.playing) playSimulation();
    ensureRenderPump();
  }

  function dispose() {
    state.playing = false;
    state.active = false;
    if (state.rafId) {
      cancelAnimationFrame(state.rafId);
      state.rafId = 0;
    }
    exitFollow();
    removePreUpdate?.();
    removeTrackedChanged?.();
    unregisterPickOwner(PICK_OWNER_ID);
    destroyEntities();
    root.remove();
  }

  toggle.addEventListener('click', () => {
    body.hidden = !body.hidden;
    const expanded = !body.hidden;
    toggle.textContent = expanded ? '收起' : '展开';
    toggle.setAttribute('aria-expanded', String(expanded));
    if (expanded && !state.active) open();
  });
  select.addEventListener('change', () => open(Number(select.value) || 0));
  play.addEventListener('click', () => {
    if (state.playing) pauseSimulation();
    else playSimulation();
  });
  reset.addEventListener('click', () => {
    resetSimulation();
    updateReadout(true);
  });
  locate.addEventListener('click', () => {
    if (!state.active) resetSimulation();
    exitFollow();
    fitCamera(viewer, state.route);
    viewer.scene.requestRender?.();
  });
  follow.addEventListener('click', () => {
    if (state.follow) exitFollow();
    else {
      enterFollow();
      ensureRenderPump();
    }
  });
  altModeBtn.addEventListener('click', () => {
    state.altitudeMode = state.altitudeMode === 'ground' ? '3d' : 'ground';
    const isLow = state.altitudeMode === 'ground';
    // 重建计划与轨迹实体，避免运行时改写 clampToGround 导致 Cesium Updater 状态残留。
    createRoutePolylines();
    rebuildTrailFromStart();
    for (const entity of state.eventEntities) {
      const idx = Number(entity.id.split('-').pop());
      const wp = state.route?.waypoints?.[idx];
      if (!wp) continue;
      entity.position = cartesianAt(wp, isLow);
    }
    updateReadout(true);
    viewer.scene.requestRender?.();
  });

  speedSlider.addEventListener('input', () => {
    setSpeed(sliderToSpeed(speedSlider.value));
  });
  speedButtons.forEach((button) =>
    button.addEventListener('click', () => {
      setSpeed(Number(button.dataset.speed) || 1);
    }),
  );

  updateSpeedUI();
  root.classList.add('is-ready');

  return {
    element: root,
    open,
    play: playSimulation,
    pause: pauseSimulation,
    suspend() {
      pauseSimulation();
      exitFollow();
      viewer.scene.requestRender?.();
    },
    seek: seekSimulation,
    reset: resetSimulation,
    getState: () => {
      const sample = sampleAt();
      const pose = currentAttitude();
      let aircraftScreen = null;
      if (state.aircraft && sample) {
        const screen = viewer.scene.cartesianToCanvasCoordinates(
          cartesianAt(sample, false),
        );
        if (screen) {
          aircraftScreen = { x: Math.round(screen.x), y: Math.round(screen.y) };
        }
      }
      return {
        active: state.active,
        index: state.index,
        progress: state.progress,
        playing: state.playing,
        speed: state.speed,
        follow: state.follow,
        altitudeMode: state.altitudeMode,
        trailPoints:
          state.trailBakedPoints.length + (state.trailHeadVisible ? 1 : 0),
        modelReady: state.modelReady,
        modelError: state.modelError,
        modelTranslation: state.modelPrimitive?.modelMatrix
          ? {
              x: Math.round(state.modelPrimitive.modelMatrix[12]),
              y: Math.round(state.modelPrimitive.modelMatrix[13]),
              z: Math.round(state.modelPrimitive.modelMatrix[14]),
            }
          : null,
        modelRef: state.modelPrimitive
          ? {
              ready: state.modelPrimitive.ready,
              show: state.modelPrimitive.show,
              inScene: viewer.scene.primitives.contains(state.modelPrimitive),
            }
          : null,
        route: state.route?.id ?? null,
        phase: sample?.phase ?? null,
        altitudeFt: sample?.altFt ?? null,
        pitchDeg: pose?.pitchDeg ?? null,
        rollDeg: pose?.rollDeg ?? null,
        turnRateDps: pose?.turnRateDps ?? null,
        aircraftScreen,
      };
    },
    dispose,
  };
}
