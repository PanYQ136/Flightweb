/**
 * 离线演示的“极端场景 + 动态航线模拟”面板。
 *
 * 这个面板只在 `?demo=...` 启动时挂载：
 *  - 从 `extremeScenarios.js` 读取预设航路（含高度、速度、阶段、事件）；
 *  - 用 Cesium 实体按时间推进模型位置，画完整航路和已飞轨迹；
 *  - 飞机模型来自仓库内 CSL 资产，姿态按航路切线和升降率计算；
 *  - 不接网络、不读实时源；验收可通过 `globalThis.__variflightDemoScenario` 控制。
 */
import * as Cesium from 'cesium';
import './demoScenarioPanel.css';
import {
  EXTREME_ROUTES,
  scenarioPathPositions,
  scenarioSample,
} from '../sources/demo/extremeScenarios.js';
import { scenarioAttitude } from '../sources/demo/scenarioAttitude.js';

const COLORS = {
  planned: Cesium.Color.fromCssColorString('#55b7ff').withAlpha(0.75),
  flown: Cesium.Color.fromCssColorString('#4df0a3').withAlpha(0.95),
  event: Cesium.Color.fromCssColorString('#f6c85f'),
};
const DEFAULT_MODEL = '/models/csl/types/b738.glb';
const MAX_TRAIL = 160;
const SPEEDS = [1, 10, 30];

function cartesianAt(sample) {
  return Cesium.Cartesian3.fromDegrees(
    sample.longitude,
    sample.latitude,
    Math.max(0, sample.altFt) * 0.3048,
  );
}

function routeCartesians(route) {
  return scenarioPathPositions(route, 96).map(cartesianAt);
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function fitCamera(viewer, route) {
  const points = routeCartesians(route);
  if (!points.length) return;
  const sphere = Cesium.BoundingSphere.fromPoints(points);
  const range = Math.max(30_000, Math.min(sphere.radius * 2.2, 4_000_000));
  viewer.camera.flyToBoundingSphere(sphere, {
    duration: 1.2,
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
  legend.append(legendPlanned, legendFlown);
  const phase = css(doc, 'div', 'dsp-phase', '待选择场景');
  const metrics = css(doc, 'div', 'dsp-metrics');
  const progress = css(doc, 'div', 'dsp-progress', '0%');
  const progressBar = css(doc, 'div', 'dsp-progress-bar');
  const progressFill = css(doc, 'i', 'dsp-progress-fill');
  progressBar.appendChild(progressFill);
  const controls = css(doc, 'div', 'dsp-controls');
  const play = css(doc, 'button', 'dsp-btn', '播放');
  const reset = css(doc, 'button', 'dsp-btn', '重置');
  const locate = css(doc, 'button', 'dsp-btn', '定位');
  const follow = css(doc, 'button', 'dsp-btn', '跟随');
  const speeds = css(doc, 'div', 'dsp-speeds');
  const speedButtons = SPEEDS.map((n) => {
    const b = css(doc, 'button', 'dsp-speed', `${n}×`);
    b.type = 'button';
    b.dataset.speed = String(n);
    speeds.appendChild(b);
    return b;
  });
  controls.append(play, reset, locate, follow, speeds);
  progressBar.append(progress);
  body.append(select, summary, legend, phase, metrics, progressBar, controls);
  root.append(head, body);
  host.appendChild(root);

  const state = {
    index: 0,
    progress: 0,
    playing: false,
    speed: 10,
    follow: false,
    active: false,
    route: null,
    aircraft: null,
    planned: null,
    trail: null,
    eventEntities: [],
    trailPositions: [],
    modelPrimitive: null,
    modelReady: false,
    modelToken: 0,
    modelError: null,
    lastFrameMs: 0,
    lastTrailAtMs: 0,
    lastCameraAtMs: 0,
    ready: false,
  };

  function routeAt() {
    return EXTREME_ROUTES[state.index] || EXTREME_ROUTES[0];
  }

  function sampleAt(progress = state.progress) {
    return scenarioSample(routeAt(), clamp(progress, 0, 1));
  }

  function currentAttitude(progress = state.progress) {
    const route = routeAt();
    return scenarioAttitude(route, progress);
  }

  function updatePosition() {
    if (!state.aircraft) return;
    updateModelPose();
    viewer.scene.requestRender?.();
    if (state.follow) updateFollowCamera();
  }

  function updateFollowCamera(force = false) {
    if (!state.follow || !state.aircraft) return;
    const now = performance.now();
    if (!force && now - state.lastCameraAtMs < 100) return;
    const pose = currentAttitude();
    if (!pose) return;
    state.lastCameraAtMs = now;
    viewer.camera.lookAt(
      cartesianAt(pose.sample),
      new Cesium.HeadingPitchRange(
        Cesium.Math.toRadians(pose.track + 180),
        Cesium.Math.toRadians(-12),
        480,
      ),
    );
  }

  function updateModelPose() {
    if (!state.modelPrimitive || !state.modelReady) return;
    const pose = currentAttitude();
    if (!pose) return;
    const modelMatrix = Cesium.Transforms.headingPitchRollToFixedFrame(
      cartesianAt(pose.sample),
      new Cesium.HeadingPitchRoll(
        Cesium.Math.toRadians(pose.track + 180),
        Cesium.Math.toRadians(pose.pitchDeg),
        Cesium.Math.toRadians(pose.rollDeg),
      ),
      Cesium.Ellipsoid.WGS84,
      Cesium.Transforms.eastNorthUpToFixedFrame,
      new Cesium.Matrix4(),
    );
    state.modelPrimitive.modelMatrix = modelMatrix;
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
        if (token !== state.modelToken || !state.active) return;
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

  function updateTrail(force = false) {
    const now = performance.now();
    if (!force && now - state.lastTrailAtMs < 100) return;
    state.lastTrailAtMs = now;
    const route = routeAt();
    const n = Math.max(
      2,
      Math.min(MAX_TRAIL, Math.ceil(state.progress * MAX_TRAIL) + 2),
    );
    const pts = [];
    for (let i = 0; i < n; i++) {
      const sample = scenarioSample(route, (state.progress * i) / (n - 1));
      if (sample) pts.push(cartesianAt(sample));
    }
    state.trailPositions = pts;
  }

  function updateReadout() {
    const pose = currentAttitude();
    const route = routeAt();
    if (!pose) return;
    const percent = Math.round(state.progress * 100);
    progress.textContent = `${percent}%`;
    progressFill.style.width = `${percent}%`;
    phase.textContent =
      `${pose.sample.phase || '航路'} · ${pose.sample.event || ''}`.trim();
    metrics.textContent = `高度 ${Math.round(pose.sample.altFt).toLocaleString()} ft · 速度 ${Math.round(pose.sample.speedKts)} kt · 航向 ${Math.round(pose.track)}° · 俯仰 ${pose.pitchDeg.toFixed(1)}° · 滚转 ${pose.rollDeg.toFixed(1)}° · ${route.durationSec}s 压缩`;
    summary.textContent = route.summary;
    play.textContent = state.playing ? '暂停' : '播放';
  }

  function createEntities() {
    const route = routeAt();
    if (!sampleAt(0)) return;
    state.aircraft = viewer.entities.add({
      id: 'demo-extreme-aircraft',
      position: new Cesium.CallbackProperty(() => {
        const sample = sampleAt();
        return sample ? cartesianAt(sample) : undefined;
      }, false),
    });
    loadScenarioModel(route);
    state.planned = viewer.entities.add({
      id: 'demo-extreme-planned',
      polyline: {
        positions: routeCartesians(route),
        width: 3,
        material: COLORS.planned,
        arcType: Cesium.ArcType.GEODESIC,
        clampToGround: false,
      },
    });
    state.trail = viewer.entities.add({
      id: 'demo-extreme-trail',
      polyline: {
        positions: new Cesium.CallbackProperty(
          () => state.trailPositions,
          false,
        ),
        width: 5,
        material: COLORS.flown,
        arcType: Cesium.ArcType.GEODESIC,
        clampToGround: false,
      },
      show: new Cesium.CallbackProperty(
        () => state.trailPositions.length > 1,
        false,
      ),
    });
    route.waypoints.forEach((point, i) => {
      if (!point.event) return;
      const entity = viewer.entities.add({
        id: `demo-extreme-event-${state.index}-${i}`,
        position: Cesium.Cartesian3.fromDegrees(
          point.longitude,
          point.latitude,
          Math.max(0, point.altFt) * 0.3048,
        ),
        point: {
          pixelSize: 6,
          color: COLORS.event,
          outlineColor: Cesium.Color.BLACK.withAlpha(0.65),
          outlineWidth: 2,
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
        },
      });
      // 事件标签只显示当前航段附近，避免 6 个标签堆在一起遮住飞机。
      entity.show = new Cesium.CallbackProperty(() => {
        const sample = sampleAt();
        if (!sample) return false;
        return sample.segmentIndex === i || sample.segmentIndex === i - 1;
      }, false);
      state.eventEntities.push(entity);
    });
    state.ready = true;
    updatePosition();
    updateTrail(true);
    updateReadout();
  }

  function destroyEntities() {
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
      ...state.eventEntities,
    ]) {
      if (entity) viewer.entities.remove(entity);
    }
    state.aircraft = null;
    state.planned = null;
    state.trail = null;
    state.eventEntities = [];
    state.trailPositions = [];
    state.ready = false;
  }

  function resetSimulation(index = state.index) {
    state.index = clamp(index, 0, EXTREME_ROUTES.length - 1);
    state.route = routeAt();
    state.progress = 0;
    state.active = true;
    destroyEntities();
    createEntities();
    select.value = String(state.index);
    toggle.textContent = '收起';
    toggle.setAttribute('aria-expanded', 'true');
    body.hidden = false;
  }

  function playSimulation() {
    if (!state.active) resetSimulation();
    state.playing = true;
    state.lastFrameMs = performance.now();
    updateReadout();
  }

  function pauseSimulation() {
    state.playing = false;
    updateReadout();
  }

  function seekSimulation(value) {
    if (!state.active) resetSimulation();
    state.playing = false;
    state.progress = clamp(Number(value) || 0, 0, 1);
    state.lastFrameMs = performance.now();
    updatePosition();
    updateTrail(true);
    updateReadout();
    if (state.follow) updateFollowCamera(true);
    viewer.scene.requestRender?.();
  }

  function tick(nowMs) {
    requestAnimationFrame(tick);
    if (!state.active) return;
    if (state.playing) {
      if (!state.lastFrameMs) state.lastFrameMs = nowMs;
      const dt = Math.min(
        0.25,
        Math.max(0, (nowMs - state.lastFrameMs) / 1000),
      );
      state.lastFrameMs = nowMs;
      state.progress = clamp(
        state.progress + (dt * state.speed) / (state.route?.durationSec || 120),
        0,
        1,
      );
      if (state.progress >= 1) {
        state.playing = false;
        state.progress = 1;
      }
      updatePosition();
      updateTrail();
      updateReadout();
    }
  }

  function open(index = state.index) {
    resetSimulation(index);
    // 默认进入“跟随飞机”的近景：预设航线 + 已飞轨迹在局部可见。
    // 这里用 Camera.lookAt 而不是 EntityView：模型资产异步加载时
    // viewer.trackedEntity 会等 boundingSphere，实测会把镜头卡在全球视角。
    state.follow = true;
    follow.classList.add('is-active');
    if (viewer.trackedEntity) viewer.trackedEntity = undefined;
    updateFollowCamera(true);
    if (!state.playing) playSimulation();
  }

  function dispose() {
    state.playing = false;
    state.active = false;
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
    updateReadout();
  });
  locate.addEventListener('click', () => {
    if (!state.active) resetSimulation();
    state.follow = false;
    follow.classList.remove('is-active');
    fitCamera(viewer, state.route);
  });
  follow.addEventListener('click', () => {
    state.follow = !state.follow;
    follow.classList.toggle('is-active', state.follow);
    if (state.follow) updateFollowCamera(true);
  });
  speedButtons.forEach((button) =>
    button.addEventListener('click', () => {
      state.speed = Number(button.dataset.speed) || 10;
      for (const b of speedButtons)
        b.classList.toggle('is-active', b === button);
      updateReadout();
    }),
  );
  const initialSpeedButton = speedButtons.find(
    (b) => Number(b.dataset.speed) === state.speed,
  );
  initialSpeedButton?.classList.add('is-active');

  requestAnimationFrame(tick);
  root.classList.add('is-ready');
  return {
    element: root,
    open,
    play: playSimulation,
    pause: pauseSimulation,
    seek: seekSimulation,
    reset: resetSimulation,
    getState: () => {
      const sample = sampleAt();
      const pose = currentAttitude();
      let aircraftScreen = null;
      if (state.aircraft && sample) {
        const screen = viewer.scene.cartesianToCanvasCoordinates(
          cartesianAt(sample),
        );
        if (screen)
          aircraftScreen = { x: Math.round(screen.x), y: Math.round(screen.y) };
      }
      return {
        active: state.active,
        index: state.index,
        progress: state.progress,
        playing: state.playing,
        speed: state.speed,
        follow: state.follow,
        trailPoints: state.trailPositions.length,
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
