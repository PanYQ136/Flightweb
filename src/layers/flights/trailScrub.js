/**
 * Tracked-trail scrub controller.
 *
 * Owns the 7-point interaction state machine:
 *   1. hover 0.5 s within 8 px of the line, or click the line, enters;
 *   2. the pointer is snapped to the nearest path point (grab point);
 *   3. the camera moves from the aircraft to the grab point in ~0.9 s while
 *      preserving the pre-entry range and pitch;
 *   4. tracking and live trail growth continue unchanged;
 *   5. dragging ON the line moves the grab point and the camera follows;
 *   6. dragging OFF the line orbits the grab point with a clamped elevation
 *      band (the scrub owns the camera; Cesium's EntityView is detached);
 *   7. clicking the line again exits with a smooth camera return.
 *
 * The controller never owns flight data. It reads the rendered body path
 * maintained by trackingTrail.js and only writes Cesium camera/entity state.
 */
import * as Cesium from 'cesium';
import {
  easeInOutCubic,
  formatAltitude,
  formatFixTime,
  interpolateOffset,
  projectToPolyline,
  simplifyScreenPolyline,
  valueAlongPath,
} from './trailScrubCore.js';

/**
 * Hover/click band, in CSS pixels. Cesium's ScreenSpaceEventHandler reports
 * `clientX - rect.left` and `cartesianToCanvasCoordinates` projects through
 * `canvas.clientWidth`, so both sides are already CSS pixels — the band does
 * not need (and must not apply) a device-pixel-ratio multiplier.
 */
const HIT_RADIUS_CSS_PX = 8;
const HOVER_ENTER_MS = 500;
const CAMERA_TRANSITION_MS = 900;
const DRAG_CLICK_MAX_PX = 4;
/**
 * One frame. The old 80 ms window was also keyed only by the path tail, not by
 * the camera, so a rotation could leave 5 frames of stale screen coordinates.
 */
const SCREEN_CACHE_MS = 16;
/** Screen-space thinning tolerance for the clickable polyline. */
const SCREEN_SIMPLIFY_PX = 1.5;
/** Hard safety cap; screen thinning normally lands well below this. */
const MAX_SCREEN_SAMPLES = 12000;
const MIN_ORBIT_ELEVATION_RAD = Cesium.Math.toRadians(-6);
const MAX_ORBIT_ELEVATION_RAD = Cesium.Math.toRadians(82);
/** Orbit sensitivity; ~0.26°/px keeps a 350 px drag near a quarter turn. */
const ORBIT_RAD_PER_PX = 0.0045;
const ORBIT_MIN_RANGE_M = 8;
const ORBIT_MAX_RANGE_M = 2_000_000;

const YELLOW = Cesium.Color.fromCssColorString('#ffd45a');
const MARKER_OUTLINE = Cesium.Color.fromCssColorString('#0b141b');
const LABEL_BACKGROUND =
  Cesium.Color.fromCssColorString('#0b141b').withAlpha(0.86);

function nowMs() {
  return globalThis.performance?.now?.() ?? Date.now();
}

function clamp01(value) {
  return Math.min(1, Math.max(0, value));
}

/**
 * @param {object} deps
 * @param {object} deps.flightState
 * @param {object} deps.parts
 * @param {object} deps.services
 * @param {() => {positions: Cesium.Cartesian3[], heights: number[],
 *   times: Array<number|null>, speeds: Array<number|null>}} deps.getPath
 */
export function createTrailScrub({ flightState, parts, services, getPath }) {
  const state = {
    active: false,
    animating: false,
    dragging: false,
    orbit: null,
    orbitDragging: false,
  };
  const scratchTransform = new Cesium.Matrix4();
  const scratchInverse = new Cesium.Matrix4();
  const scratchOffset = new Cesium.Cartesian3();
  const scratchPosition = new Cesium.Cartesian3();
  const scratchWorld = new Cesium.Cartesian3();
  const scratchScreen = new Cesium.Cartesian2();

  /** @type {Cesium.Entity|null} */
  let focusEntity = null;
  /** @type {(() => void)|null} */
  let transitionRemove = null;
  /** @type {Cesium.ScreenSpaceEventHandler|null} */
  let handler = null;
  /** @type {(() => void)|null} */
  let removeWindowPointerUp = null;

  let hoverTimer = null;
  let pendingHit = null;
  let downWasActive = false;
  let downMoved = false;
  let downX = 0;
  let downY = 0;
  let downPointerId = null;
  let previousEnableInputs = true;
  let orbitDownX = 0;
  let orbitDownY = 0;
  /** @type {(() => void)|null} */
  let orbitRenderRemove = null;
  let savedCursor = null;
  let cursorOwner = false;
  let savedUserSelect = null;

  let screenCache = {
    at: 0,
    key: '',
    fastKey: '',
    points: [],
    path: null,
  };

  function viewer() {
    return flightState._viewer;
  }

  function trackedPosition() {
    const entity = flightState.tracking.entity;
    if (!entity) return null;
    const position =
      entity.gevDisplayPosition?.() ||
      entity.position?.getValue(viewer().clock.currentTime, scratchPosition);
    return position ? Cesium.Cartesian3.clone(position) : null;
  }

  /**
   * Current camera offset in the target's ENU frame. This is the value that
   * preserves range and pitch when the focus moves from the aircraft to the
   * trail point.
   */
  function cameraOffsetFor(target) {
    if (!target) return null;
    const transform = Cesium.Transforms.eastNorthUpToFixedFrame(
      target,
      Cesium.Ellipsoid.WGS84,
      scratchTransform,
    );
    const inverse = Cesium.Matrix4.inverse(transform, scratchInverse);
    // multiplyByPoint (not ...AsVector): camera.positionWC is a world POINT, so
    // the ENU origin must be subtracted. Treating it as a direction returned a
    // ~Earth-radius vector and flung the camera thousands of km away on entry.
    return Cesium.Matrix4.multiplyByPoint(
      inverse,
      viewer().camera.positionWC,
      scratchOffset,
    );
  }

  /** Camera pose fingerprint; any orbit/zoom invalidates the hit polyline. */
  function cameraKey() {
    const camera = viewer()?.camera;
    if (!camera) return '';
    const round = (value) => Math.round(Number(value) * 1000) / 1000;
    return [
      round(camera.positionWC.x),
      round(camera.positionWC.y),
      round(camera.positionWC.z),
      round(camera.directionWC.x),
      round(camera.directionWC.y),
      round(camera.directionWC.z),
      round(camera.upWC.x),
      round(camera.upWC.y),
      round(camera.upWC.z),
    ].join(',');
  }

  /**
   * O(1) fingerprint of everything scrubPath can read without copying the
   * body arrays or rebuilding the head curve. trailBodyVersion catches
   * backfills that replace points without changing the array length/tail.
   */
  function fastPathKey() {
    const t = flightState.tracking || {};
    const positions = t.trailPathPositions;
    if (!Array.isArray(positions) || positions.length < 2) return '';
    const head =
      parts.motion?._trackedTrailCached?.() ||
      (t.icao ? parts.motion?._trackedDisplayPosition?.(t.icao) : null);
    const tip = head || positions[positions.length - 1];
    if (!tip) return '';
    const endFix = t.trailBodyEndFix;
    const endPart =
      endFix && endFix.position
        ? `${endFix.timeSec ?? ''}:${Math.round(
            endFix.position.x,
          )}:${Math.round(endFix.position.y)}:${Math.round(endFix.position.z)}`
        : '';
    const rawCourse = parts.motion?._trackedDisplayCourse?.();
    const course = Number.isFinite(rawCourse) ? Math.round(rawCourse * 10) : 0;
    const center = parts.motion?._trackedModelCenterWorld?.();
    const centerPart = center
      ? `${Math.round(center.x)}:${Math.round(center.y)}:${Math.round(center.z)}`
      : '';
    const envelope = Math.round(parts.motion?._trackedModelEnvelopeM?.() || 0);
    return [
      t.trailBodyVersion || 0,
      positions.length,
      Math.round(tip.x),
      Math.round(tip.y),
      Math.round(tip.z),
      endPart,
      course,
      centerPart,
      envelope,
      cameraKey(),
    ].join('|');
  }

  function screenPath() {
    const at = nowMs();
    const fastKey = fastPathKey();
    if (
      fastKey &&
      screenCache.fastKey === fastKey &&
      at - screenCache.at < SCREEN_CACHE_MS &&
      screenCache.points.length > 1
    ) {
      return screenCache.points;
    }
    const path = getPath();
    if (!path || !Array.isArray(path.positions) || path.positions.length < 2)
      return [];
    const last = path.positions[path.positions.length - 1];
    const key = `${path.positions.length}:${Math.round(last.x)}:${Math.round(
      last.y,
    )}:${Math.round(last.z)}:${cameraKey()}`;
    if (
      screenCache.key === key &&
      screenCache.fastKey === fastKey &&
      at - screenCache.at < SCREEN_CACHE_MS &&
      screenCache.points.length > 1
    ) {
      return screenCache.points;
    }
    const stride = Math.max(
      1,
      Math.ceil(path.positions.length / MAX_SCREEN_SAMPLES),
    );
    const projected = [];
    for (let i = 0; i < path.positions.length; i += stride) {
      const screen = viewer().scene.cartesianToCanvasCoordinates(
        path.positions[i],
        scratchScreen,
      );
      if (screen) projected.push({ x: screen.x, y: screen.y, index: i });
    }
    const lastIndex = path.positions.length - 1;
    if (
      projected.length === 0 ||
      projected[projected.length - 1].index !== lastIndex
    ) {
      const screen = viewer().scene.cartesianToCanvasCoordinates(
        path.positions[lastIndex],
        scratchScreen,
      );
      if (screen)
        projected.push({ x: screen.x, y: screen.y, index: lastIndex });
    }
    const points = simplifyScreenPolyline(projected, SCREEN_SIMPLIFY_PX);
    screenCache = { at, key, fastKey, points, path };
    return points;
  }

  function hitTest(position, maxDistancePx = null) {
    if (!position) return null;
    const limit = maxDistancePx == null ? HIT_RADIUS_CSS_PX : maxDistancePx;
    const hit = projectToPolyline(position, screenPath());
    if (!hit || !Number.isFinite(hit.distancePx)) return null;
    if (hit.distancePx > limit) return null;
    return hit;
  }

  /**
   * Scrub owns the camera while active: a small spherical orbit around the grab
   * point. Cesium's EntityView keeps its own orbit state and would fight a
   * post-hoc pitch clamp (the camera stayed pinned at the limit until the
   * controller unwound), so the scrub drives `lookAtTransform` itself with an
   * explicit elevation band.
   */
  function syncOrbitFromCamera(target) {
    const offset = cameraOffsetFor(target);
    if (!offset) return null;
    const horizontal = Math.hypot(offset.x, offset.y);
    const rangeM = Cesium.Cartesian3.magnitude(offset);
    if (!(rangeM > 1e-3)) return null;
    state.orbit = {
      azimuthRad: Math.atan2(offset.x, offset.y),
      elevationRad: Math.atan2(offset.z, horizontal),
      rangeM,
    };
    return state.orbit;
  }

  function orbitOffset(target = scratchWorld) {
    const orbit = state.orbit;
    if (!orbit) return null;
    const cosElevation = Math.cos(orbit.elevationRad);
    return Cesium.Cartesian3.fromElements(
      orbit.rangeM * cosElevation * Math.sin(orbit.azimuthRad),
      orbit.rangeM * cosElevation * Math.cos(orbit.azimuthRad),
      orbit.rangeM * Math.sin(orbit.elevationRad),
      target,
    );
  }

  function applyOrbitOffset() {
    if (!state.active || state.animating || state.exiting || !state.orbit)
      return;
    const entity = focusEntity;
    if (!entity) return;
    const v = viewer();
    const target = entity.position?.getValue(
      v.clock.currentTime,
      scratchPosition,
    );
    if (!target) return;
    const transform = Cesium.Transforms.eastNorthUpToFixedFrame(
      target,
      Cesium.Ellipsoid.WGS84,
      scratchTransform,
    );
    v.camera.lookAtTransform(transform, orbitOffset(scratchWorld));
  }

  function clampOrbitElevation() {
    const orbit = state.orbit;
    if (!orbit) return;
    orbit.elevationRad = Math.min(
      MAX_ORBIT_ELEVATION_RAD,
      Math.max(MIN_ORBIT_ELEVATION_RAD, orbit.elevationRad),
    );
  }

  function pathPointAt(index, t, nextIndex = null) {
    // Resolve against the SAME path snapshot the hit test used. Re-reading
    // getPath() here could shift indices when the live head grew between the
    // two calls, which moved the grab point by a vertex.
    const path = screenCache.path || getPath();
    if (!path || !Array.isArray(path.positions) || path.positions.length < 2)
      return null;
    const i = Math.max(
      0,
      Math.min(path.positions.length - 1, Math.floor(index)),
    );
    const requested = nextIndex == null ? null : Number(nextIndex);
    const j =
      requested != null && Number.isFinite(requested)
        ? Math.max(
            0,
            Math.min(path.positions.length - 1, Math.floor(requested)),
          )
        : Math.min(path.positions.length - 1, i + 1);
    const world = Cesium.Cartesian3.lerp(
      path.positions[i],
      path.positions[j],
      clamp01(t),
      new Cesium.Cartesian3(),
    );
    const timeSec = valueAlongPath(i, t, path.times, j);
    const heightM = valueAlongPath(i, t, path.heights, j);
    const speedMps = valueAlongPath(i, t, path.speeds, j);
    return { world, timeSec, heightM, speedMps, index: i, t: clamp01(t) };
  }

  /**
   * Scrub owns the canvas cursor only while it is hovered/active; the previous
   * inline value is restored on leave so other picking states are untouched.
   */
  function setCursor(kind) {
    const canvas = viewer()?.scene?.canvas;
    if (!canvas) return;
    if (!cursorOwner) {
      savedCursor = canvas.style.cursor;
      cursorOwner = true;
    }
    const next = kind || '';
    if (canvas.style.cursor !== next) canvas.style.cursor = next;
  }

  function restoreCursor() {
    if (!cursorOwner) return;
    cursorOwner = false;
    const canvas = viewer()?.scene?.canvas;
    if (canvas) canvas.style.cursor = savedCursor ?? '';
    savedCursor = null;
  }

  /**
   * Dragging off the line orbits the camera, but the same drag also selects
   * page text under the overlays (toolbar, detail card) because the pointer
   * leaves the canvas. The scrub owns the gesture while active, so suppress
   * selection for exactly that window.
   */
  function lockTextSelection() {
    if (savedUserSelect !== null) return;
    const root = document.documentElement;
    savedUserSelect = root.style.userSelect ?? '';
    root.style.userSelect = 'none';
  }

  function unlockTextSelection() {
    if (savedUserSelect === null) return;
    document.documentElement.style.userSelect = savedUserSelect;
    savedUserSelect = null;
  }

  function ensureMarker() {
    if (focusEntity) return focusEntity;
    focusEntity = viewer().entities.add({
      id: 'gev-trail:scrub-focus',
      position: new Cesium.Cartesian3(),
      show: false,
      point: {
        pixelSize: 10,
        color: YELLOW,
        outlineColor: MARKER_OUTLINE,
        outlineWidth: 2,
        // The grab point must stay visible over the trail and terrain.
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      },
      label: {
        text: '',
        font: '12px "JetBrains Mono", Consolas, monospace',
        fillColor: YELLOW,
        showBackground: true,
        backgroundColor: LABEL_BACKGROUND,
        backgroundPadding: new Cesium.Cartesian2(7, 4),
        pixelOffset: new Cesium.Cartesian2(12, -8),
        verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
        horizontalOrigin: Cesium.HorizontalOrigin.LEFT,
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      },
    });
    focusEntity.gevSelectionOrigin = 'trail-scrub';
    return focusEntity;
  }

  function labelFor(point) {
    const timeText = formatFixTime(point.timeSec);
    const altitudeText = formatAltitude(point.heightM);
    // Old fixes often have no speed sample; showing "--- km/h" there reads as a
    // broken value. Time + altitude are the required readout, so omit speed
    // when it is genuinely unknown.
    if (!Number.isFinite(point.speedMps))
      return `${timeText} · ${altitudeText}`;
    return `${timeText} · ${altitudeText} · ${Math.round(
      point.speedMps * 3.6,
    )} km/h`;
  }

  function updateGrab(hit) {
    const point = pathPointAt(hit.index, hit.t, hit.nextIndex);
    if (!point) return null;
    const entity = ensureMarker();
    entity.show = true;
    entity.position = point.world;
    if (entity.label) entity.label.text = labelFor(point);
    state.grab = point;
    return point;
  }

  function attachFocusFrame() {
    if (!state.active || !focusEntity) return;
    // The scrub now owns the camera directly (see applyOrbitOffset), so the
    // hand-off is just seeding the spherical orbit from the pose the transition
    // ended on. No retained EntityView state is involved.
    syncOrbitFromCamera(
      focusEntity.position?.getValue(
        viewer().clock.currentTime,
        scratchPosition,
      ),
    );
    applyOrbitOffset();
  }

  function stopTransition() {
    transitionRemove?.();
    transitionRemove = null;
    state.animating = false;
  }

  /**
   * Animate a camera offset around a moving target. Using lookAt in preUpdate
   * keeps the target centred for both the outbound (static grab point) and
   * return (moving aircraft) legs, and the last inserted frame exactly
   * matches the EntityView viewFrom so attaching it cannot teleport.
   */
  function animateTo(targetProvider, endOffset, duration, onDone) {
    const v = viewer();
    if (!v || !v.scene?.preUpdate || !endOffset) {
      onDone?.();
      return;
    }
    stopTransition();
    const startTarget = targetProvider();
    if (!startTarget) {
      onDone?.();
      return;
    }
    const startOffset = cameraOffsetFor(startTarget);
    if (!startOffset) {
      onDone?.();
      return;
    }
    const from = Cesium.Cartesian3.clone(startOffset);
    const to = Cesium.Cartesian3.clone(endOffset);
    const started = nowMs();
    state.animating = true;
    transitionRemove = v.scene.preUpdate.addEventListener(() => {
      if (!state.active && !state.exiting) return;
      const target = targetProvider();
      if (!target) return;
      const elapsed = nowMs() - started;
      const t = clamp01(elapsed / duration);
      const offset = interpolateOffset(from, to, easeInOutCubic(t));
      v.camera.lookAt(
        target,
        Cesium.Cartesian3.fromElements(
          offset.x,
          offset.y,
          offset.z,
          scratchWorld,
        ),
      );
      if (t >= 1) {
        stopTransition();
        onDone?.();
      }
    });
  }

  function clearHover() {
    if (hoverTimer != null) {
      clearTimeout(hoverTimer);
      hoverTimer = null;
    }
    pendingHit = null;
  }

  function enter(hit, source) {
    const v = viewer();
    if (
      state.active ||
      state.exiting ||
      !v ||
      !flightState.tracking.icao ||
      !flightState.tracking.entity ||
      !hit
    )
      return false;
    const target = trackedPosition();
    if (!target) return false;
    const offset = cameraOffsetFor(target);
    if (!offset) return false;
    const point = updateGrab(hit);
    if (!point) return false;

    state.active = true;
    state.exiting = false;
    state.source = source;
    state.entryIcao = flightState.tracking.icao;
    state.entryOffset = Cesium.Cartesian3.clone(offset);
    state.entryRangeM = Cesium.Cartesian3.distance(v.camera.positionWC, target);
    state.entryPitchDeg = Cesium.Math.toDegrees(
      Math.atan2(offset.z, Math.hypot(offset.x, offset.y)),
    );
    state.suppressClickUntil = nowMs() + 600;
    clearHover();
    setCursor('grab');
    lockTextSelection();
    state.orbit = null;
    state.orbitDragging = false;

    flightState.tracking.cameraFrameStop?.();
    flightState.tracking.cameraFrameStop = null;
    v.trackedEntity = undefined;
    // Scrub owns every camera gesture while active; Cesium must not also write
    // the camera or its orbit state diverges from the clamped spherical orbit.
    disableCameraInputs();

    const focusTarget = () => {
      if (!focusEntity?.position) return null;
      const position = focusEntity.position.getValue(
        viewer().clock.currentTime,
        scratchPosition,
      );
      return position ? Cesium.Cartesian3.clone(position) : null;
    };
    animateTo(focusTarget, state.entryOffset, CAMERA_TRANSITION_MS, () => {
      if (!state.active) return;
      attachFocusFrame();
    });
    return true;
  }

  function exit(source) {
    if (!state.active) return false;
    const v = viewer();
    const aircraft = flightState.tracking.entity;
    if (!v || !aircraft || !flightState.tracking.icao) {
      dispose();
      return true;
    }
    state.exiting = true;
    state.source = source;
    state.suppressClickUntil = nowMs() + 700;
    clearHover();
    stopTransition();
    v.trackedEntity = undefined;
    if (focusEntity) focusEntity.show = false;
    state.orbitDragging = false;
    const aircraftTarget = () => trackedPosition();
    const endOffset =
      state.entryOffset || Cesium.Cartesian3.clone(aircraft.viewFrom);
    animateTo(aircraftTarget, endOffset, CAMERA_TRANSITION_MS, () => {
      if (
        !state.exiting ||
        !flightState.tracking.icao ||
        !flightState.tracking.entity
      ) {
        reset();
        return;
      }
      const entity = flightState.tracking.entity;
      entity.viewFrom = Cesium.Cartesian3.clone(
        endOffset,
        new Cesium.Cartesian3(),
      );
      v.trackedEntity = entity;
      restoreCameraInputs();
      flightState.tracking.cameraFrameStop =
        services.camera.applyTrackedCameraFrame(v, entity, entity.viewFrom) ||
        null;
      reset();
    });
    return true;
  }

  function reset() {
    clearHover();
    state.active = false;
    state.exiting = false;
    state.animating = false;
    state.dragging = false;
    state.orbitDragging = false;
    state.orbit = null;
    state.grab = null;
    state.entryOffset = null;
    state.entryIcao = null;
    state.source = null;
    state.suppressClickUntil = 0;
    if (focusEntity) focusEntity.show = false;
    screenCache = { at: 0, key: '', fastKey: '', points: [], path: null };
    downWasActive = false;
    downMoved = false;
    downPointerId = null;
    restoreCameraInputs();
    unlockTextSelection();
    restoreCursor();
  }

  function disableCameraInputs() {
    const controller = viewer()?.scene?.screenSpaceCameraController;
    if (!controller) return;
    if (controller.enableInputs !== false) previousEnableInputs = true;
    controller.enableInputs = false;
  }

  function restoreCameraInputs() {
    const controller = viewer()?.scene?.screenSpaceCameraController;
    if (controller) controller.enableInputs = previousEnableInputs;
  }

  function beginDrag(position) {
    disableCameraInputs();
    state.dragging = true;
    downMoved = false;
    setCursor('grabbing');
  }

  function endDrag() {
    state.dragging = false;
    if (state.active) setCursor('grab');
    else restoreCursor();
  }

  function beginOrbit(position) {
    state.orbitDragging = true;
    orbitDownX = Number(position?.x) || 0;
    orbitDownY = Number(position?.y) || 0;
    setCursor('grabbing');
  }

  function endOrbit() {
    state.orbitDragging = false;
    if (state.active) setCursor('grab');
  }

  /** Pointer drag OFF the line: orbit the grab point inside the pitch band. */
  function orbitBy(dx, dy) {
    const orbit = state.orbit;
    if (!orbit) return;
    orbit.azimuthRad -= dx * ORBIT_RAD_PER_PX;
    orbit.elevationRad -= dy * ORBIT_RAD_PER_PX;
    clampOrbitElevation();
    applyOrbitOffset();
  }

  /** Wheel: change range while keeping the grab point centred. */
  function onWheel(delta) {
    if (!state.active || state.animating || state.exiting) return;
    const orbit = state.orbit;
    if (!orbit) return;
    const step = Number(delta) || 0;
    if (!step) return;
    orbit.rangeM = Math.min(
      ORBIT_MAX_RANGE_M,
      Math.max(ORBIT_MIN_RANGE_M, orbit.rangeM * Math.exp(-step * 0.0015)),
    );
    applyOrbitOffset();
  }

  /** Cesium ScreenSpaceEventHandler LEFT_DOWN. */
  function onLeftDown(position) {
    if (!viewer() || !flightState.tracking.icao || state.exiting) return;
    const hit = hitTest(position);
    const wasActive = state.active;
    if (!hit) {
      // Off the line while scrubbing: the gesture orbits the grab point, it
      // never moves the grab point and never exits.
      if (wasActive && !state.animating) beginOrbit(position);
      return;
    }
    downWasActive = wasActive;
    downX = Number(position?.x) || 0;
    downY = Number(position?.y) || 0;
    downMoved = false;
    downPointerId = 1;
    if (!wasActive) {
      if (!enter(hit, 'click')) return;
      // The pointerdown that entered must not be read as an exit click.
      state.suppressClickUntil = nowMs() + 600;
    }
    // Deliberately do NOT move the grab point here. A stationary click is the
    // exit gesture, and moving first made the marker (and camera) jump to the
    // click before the return animation started. The grab follows the pointer
    // once the gesture is classified as a drag.
    beginDrag(position);
  }

  /** Cesium ScreenSpaceEventHandler MOUSE_MOVE. */
  function onMouseMove(position) {
    if (!flightState.tracking.icao || state.exiting) {
      clearHover();
      return;
    }
    if (state.orbitDragging) {
      if (!position) return;
      const dx = (Number(position.x) || 0) - orbitDownX;
      const dy = (Number(position.y) || 0) - orbitDownY;
      orbitDownX = Number(position.x) || 0;
      orbitDownY = Number(position.y) || 0;
      orbitBy(dx, dy);
      return;
    }
    if (state.dragging) {
      if (!position) return;
      const moved =
        Math.abs((Number(position.x) || 0) - downX) +
        Math.abs((Number(position.y) || 0) - downY);
      if (moved > DRAG_CLICK_MAX_PX) downMoved = true;
      if (downMoved) {
        const hit = hitTest(position, Infinity);
        if (hit) {
          updateGrab(hit);
          applyOrbitOffset();
        }
      }
      return;
    }
    if (state.active) {
      setCursor('grab');
      return;
    }
    const hit = hitTest(position);
    if (!hit) {
      clearHover();
      restoreCursor();
      return;
    }
    setCursor('pointer');
    pendingHit = hit;
    if (hoverTimer != null) return;
    hoverTimer = setTimeout(() => {
      hoverTimer = null;
      const candidate = pendingHit;
      if (!candidate || state.active) return;
      enter(candidate, 'hover');
    }, HOVER_ENTER_MS);
  }

  /** Cesium ScreenSpaceEventHandler LEFT_UP. */
  function onLeftUp(position) {
    if (state.orbitDragging) {
      endOrbit();
      return;
    }
    if (downPointerId == null) return;
    const wasDragging = state.dragging;
    // A stationary click on the line exits, no matter how long it was held.
    // The old extra 500 ms gate meant a slow click silently did nothing.
    const clicked = !downMoved;
    endDrag();
    if (wasDragging && downWasActive && clicked) {
      exit('line-click');
    }
  }

  /**
   * The flight layer's normal LEFT_CLICK path calls this before selecting or
   * deselecting. Active scrub owns every click; a click just after exit is
   * also consumed so an empty-space pick cannot deselect the aircraft.
   */
  function consumeClick() {
    if (state.active) return true;
    if (
      Number.isFinite(state.suppressClickUntil) &&
      nowMs() <= state.suppressClickUntil
    ) {
      state.suppressClickUntil = 0;
      return true;
    }
    return false;
  }

  function attachInput() {
    const v = viewer();
    const nextCanvas = v?.scene?.canvas;
    if (!nextCanvas || handler) return;
    handler = new Cesium.ScreenSpaceEventHandler(nextCanvas);
    handler.setInputAction(
      (movement) => onLeftDown(movement.position),
      Cesium.ScreenSpaceEventType.LEFT_DOWN,
    );
    handler.setInputAction(
      (movement) => onMouseMove(movement.endPosition),
      Cesium.ScreenSpaceEventType.MOUSE_MOVE,
    );
    handler.setInputAction(
      (movement) => onLeftUp(movement.position),
      Cesium.ScreenSpaceEventType.LEFT_UP,
    );
    // A pointer released outside the canvas must still end the drag.
    removeWindowPointerUp = () => onLeftUp(null);
    window.addEventListener('pointerup', removeWindowPointerUp, true);
    window.addEventListener('blur', removeWindowPointerUp, true);
    handler.setInputAction(
      (delta) => onWheel(delta),
      Cesium.ScreenSpaceEventType.WHEEL,
    );
    if (!orbitRenderRemove && v.scene?.preRender) {
      // Sole camera writer while active; guarded internally by state flags.
      orbitRenderRemove = v.scene.preRender.addEventListener(applyOrbitOffset);
    }
  }

  function detachInput() {
    clearHover();
    restoreCursor();
    if (orbitRenderRemove) {
      orbitRenderRemove();
      orbitRenderRemove = null;
    }
    if (handler) {
      handler.destroy();
      handler = null;
    }
    if (removeWindowPointerUp) {
      window.removeEventListener('pointerup', removeWindowPointerUp, true);
      window.removeEventListener('blur', removeWindowPointerUp, true);
      removeWindowPointerUp = null;
    }
  }

  /** Stop all scrub activity without animating (track change / layer teardown). */
  function dispose() {
    stopTransition();
    clearHover();
    endDrag();
    endOrbit();
    detachInput();
    if (focusEntity) {
      focusEntity.show = false;
    }
    reset();
  }

  const api = {
    attachInput,
    detachInput,
    dispose,
    enter,
    exit,
    consumeClick,
    hitTest,
    get active() {
      return state.active === true;
    },
    get state() {
      return state;
    },
  };
  // tracking.js / queriesMethods 读的是 tracking.scrub 上的 API（consumeClick、
  // active、state）；早期版本把裸 state 存进这个槽位，导致每次点击都在
  // `consumeClick is not a function` 处抛错，整条选择链路失效。
  flightState.tracking.scrub = api;
  return api;
}
