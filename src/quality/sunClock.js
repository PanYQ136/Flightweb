/**
 * Automatic sun clock for FlightWeb.
 *
 * Cesium's sun is a global physical body: its direction is determined by the
 * viewer clock's absolute UTC instant, not by the camera's longitude. Keeping
 * that clock at the real UTC instant therefore gives the correct day/night
 * terminator and local solar lighting for *any* camera position. The camera
 * focus point is only used to (a) display the local solar clock and (b) decide
 * whether the shadow depth pass is useful at that altitude / sun elevation.
 *
 * The module is deliberately small and disposable: it owns exactly one timer,
 * one camera listener and one visibility listener, and all updates go through
 * the render governor so requestRenderMode stays intact.
 */
import * as Cesium from 'cesium';
import { governorRequestRender } from '../renderGovernor.js';
import { meanSolarTimeHours, solarElevationDeg } from './sunMath.js';

const DEFAULT_INTERVAL_MS = 30_000;

function normalizeMode(mode) {
  return mode === 'manual' ? 'manual' : 'auto';
}

/** Screen-centre ground point, falling back to the camera's own position. */
export function cameraFocusCartographic(viewer) {
  const scene = viewer?.scene;
  const camera = viewer?.camera;
  if (!scene || !camera) return null;
  try {
    const canvas = viewer.canvas;
    if (scene.globe && canvas) {
      const x = canvas.clientWidth / 2;
      const y = canvas.clientHeight / 2;
      const picked = camera.pickEllipsoid(
        new Cesium.Cartesian2(x, y),
        scene.globe.ellipsoid,
      );
      if (picked) return Cesium.Cartographic.fromCartesian(picked);
    }
  } catch {
    /* software WebGL / tiny canvas: use the camera position below */
  }
  try {
    return camera.positionCartographic || null;
  } catch {
    return null;
  }
}

function safeCameraHeight(viewer) {
  try {
    const height = Number(viewer?.camera?.positionCartographic?.height);
    return Number.isFinite(height) ? Math.max(0, height) : 0;
  } catch {
    return 0;
  }
}

/**
 * @param {Cesium.Viewer} viewer
 * @param {object} [options]
 * @param {'auto'|'manual'} [options.mode]
 * @param {number} [options.intervalMs]
 * @param {() => Date} [options.now]
 * @param {(info: object) => void} [options.onUpdate]
 * @returns {object} controller with setMode/syncNow/refresh/dispose
 */
export function createSunClock(
  viewer,
  {
    mode = 'auto',
    intervalMs = DEFAULT_INTERVAL_MS,
    now = () => new Date(),
    onUpdate = () => {},
  } = {},
) {
  if (!viewer?.clock || !viewer?.scene) {
    throw new TypeError('createSunClock requires a Cesium viewer');
  }

  let currentMode = normalizeMode(mode);
  let timer = null;
  let moveTimer = null;
  let cameraPollAt = 0;
  let lastCameraKey = '';
  let disposed = false;
  let lastInfo = null;

  const syncClock = () => {
    if (currentMode !== 'auto') return false;
    try {
      viewer.clock.shouldAnimate = false;
      viewer.clock.currentTime = Cesium.JulianDate.fromDate(now());
      return true;
    } catch {
      return false;
    }
  };

  const readInfo = () => {
    let date = now();
    try {
      const clockDate = Cesium.JulianDate.toDate(viewer.clock.currentTime);
      if (clockDate instanceof Date && !Number.isNaN(clockDate.getTime())) {
        date = clockDate;
      }
    } catch {
      /* keep the wall-clock fallback */
    }
    const focus = cameraFocusCartographic(viewer);
    const lat = Number(focus?.latitude);
    const lon = Number(focus?.longitude);
    const latDeg = Number.isFinite(lat) ? Cesium.Math.toDegrees(lat) : 0;
    const lonDeg = Number.isFinite(lon) ? Cesium.Math.toDegrees(lon) : 0;
    const elevation = solarElevationDeg(date, latDeg, lonDeg);
    const solarHour = meanSolarTimeHours(date, lonDeg);
    return {
      date,
      focus: focus ? { latitude: lat, longitude: lon } : null,
      latitudeDeg: latDeg,
      longitudeDeg: lonDeg,
      sunElevationDeg: elevation,
      localSolarTimeHours: solarHour,
      cameraHeightMeters: safeCameraHeight(viewer),
      mode: currentMode,
    };
  };

  const update = ({ sync = false, render = true } = {}) => {
    if (disposed) return lastInfo;
    if (sync) syncClock();
    const info = readInfo();
    lastInfo = info;
    viewer.__sunInfo = info;
    try {
      onUpdate(info);
    } catch (error) {
      console.error('[sun-clock] update listener failed', error);
    }
    if (render) governorRequestRender('sun-clock');
    return info;
  };

  const stopTimer = () => {
    if (timer != null) {
      clearInterval(timer);
      timer = null;
    }
  };

  const startTimer = () => {
    if (disposed || timer != null || !(intervalMs > 0)) return;
    if (typeof globalThis.setInterval !== 'function') return;
    timer = globalThis.setInterval(() => update({ sync: true }), intervalMs);
  };

  const onVisibilityChange = () => {
    if (disposed) return;
    if (globalThis.document?.hidden) {
      stopTimer();
      return;
    }
    if (currentMode === 'auto') {
      startTimer();
      update({ sync: true });
    } else {
      update({ render: false });
    }
  };

  const scheduleCameraUpdate = () => {
    if (disposed) return;
    if (moveTimer != null) return;
    moveTimer = globalThis.setTimeout?.(() => {
      moveTimer = null;
      // The sun's direction did not change, but the focus point and the useful
      // shadow range did. Recompute the policy; Cesium already renders the
      // camera move itself, so this only needs one settling request.
      update({ render: true });
    }, 180);
  };

  const onCameraMoveEnd = () => scheduleCameraUpdate();
  const onCameraChanged = () => scheduleCameraUpdate();

  // Programmatic setView()/flyTo() does not always raise Camera.changed or
  // moveEnd on every Cesium build. A cheap throttled post-render check keeps
  // the focus point and shadow range correct for those jumps without
  // re-picking the ellipsoid on every frame.
  const onPostRender = () => {
    if (disposed) return;
    const nowMs = Date.now();
    if (nowMs - cameraPollAt < 500) return;
    cameraPollAt = nowMs;
    try {
      const cart = viewer.camera.positionCartographic;
      const heading = Number(viewer.camera.heading) || 0;
      const pitch = Number(viewer.camera.pitch) || 0;
      const key = `${cart.latitude.toFixed(4)},${cart.longitude.toFixed(
        4,
      )},${Math.round(cart.height)},${heading.toFixed(3)},${pitch.toFixed(3)}`;
      if (key !== lastCameraKey) {
        lastCameraKey = key;
        scheduleCameraUpdate();
      }
    } catch {
      /* camera temporarily undefined during teardown */
    }
  };

  const setMode = (nextMode) => {
    const next = normalizeMode(nextMode);
    if (next === currentMode) {
      if (next === 'auto') update({ sync: true });
      return lastInfo;
    }
    currentMode = next;
    if (next === 'auto') {
      syncClock();
      startTimer();
      return update({ sync: false });
    }
    stopTimer();
    return update({ render: false });
  };

  const syncNow = () => {
    if (currentMode !== 'auto') return update({ render: false });
    return update({ sync: true });
  };

  const refresh = () => update({ render: true });

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    stopTimer();
    if (moveTimer != null) {
      clearTimeout(moveTimer);
      moveTimer = null;
    }
    globalThis.document?.removeEventListener?.(
      'visibilitychange',
      onVisibilityChange,
    );
    viewer.camera?.moveEnd?.removeEventListener?.(onCameraMoveEnd);
    viewer.camera?.changed?.removeEventListener?.(onCameraChanged);
    viewer.scene?.postRender?.removeEventListener?.(onPostRender);
    if (viewer.__sunClock === controller) viewer.__sunClock = null;
    viewer.__sunInfo = null;
  };

  globalThis.document?.addEventListener?.(
    'visibilitychange',
    onVisibilityChange,
  );
  viewer.camera?.moveEnd?.addEventListener?.(onCameraMoveEnd);
  viewer.camera?.changed?.addEventListener?.(onCameraChanged);
  viewer.scene?.postRender?.addEventListener?.(onPostRender);

  if (currentMode === 'auto') {
    syncClock();
    startTimer();
  }
  update({ render: false });

  const controller = {
    get mode() {
      return currentMode;
    },
    get info() {
      return lastInfo;
    },
    setMode,
    syncNow,
    refresh,
    dispose,
  };
  viewer.__sunClock = controller;
  return controller;
}
