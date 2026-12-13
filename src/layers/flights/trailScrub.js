/**
 * Tracked-trail scrub controller.
 *
 * Owns the 7-point interaction state machine:
 *   1. hover 0.5 s within 8 px of the line, or click the line, enters;
 *   2. the pointer is snapped to the nearest path point (grab point);
 *   3. the camera moves from the aircraft to the grab point in ~0.9 s while
 *      preserving the pre-entry range and pitch;
 *   4. tracking and live trail growth continue unchanged;
 *   5. left-drag moves the grab point along the line and the camera follows;
 *   6. without a button, Cesium's EntityView orbits the grab point;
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
  valueAlongPath,
} from './trailScrubCore.js';

const HIT_RADIUS_PX = 8;
const HOVER_ENTER_MS = 500;
const CAMERA_TRANSITION_MS = 900;
const DRAG_CLICK_MAX_PX = 4;
const SCREEN_CACHE_MS = 80;
const MAX_SCREEN_SAMPLES = 1800;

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
  const state =
    flightState.tracking.scrub ||
    (flightState.tracking.scrub = {
      active: false,
      animating: false,
      dragging: false,
    });
  const scratchTransform = new Cesium.Matrix4();
  const scratchInverse = new Cesium.Matrix4();
  const scratchOffset = new Cesium.Cartesian3();
  const scratchPosition = new Cesium.Cartesian3();
  const scratchWorld = new Cesium.Cartesian3();

  /** @type {Cesium.Entity|null} */
  let focusEntity = null;
  /** @type {(() => void)|null} */
  let focusFrameStop = null;
  /** @type {(() => void)|null} */
  let transitionRemove = null;
  /** @type {Cesium.ScreenSpaceEventHandler|null} */
  let handler = null;
  /** @type {(() => void)|null} */
  let removeWindowPointerUp = null;

  let hoverTimer = null;
  let pendingHit = null;
  let downWasActive = false;
  let downStartedAt = 0;
  let downMoved = false;
  let downX = 0;
  let downY = 0;
  let downPointerId = null;
  let previousEnableInputs = true;

  let screenCache = { at: 0, key: '', points: [] };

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
    return Cesium.Matrix4.multiplyByPointAsVector(
      inverse,
      viewer().camera.positionWC,
      scratchOffset,
    );
  }

  function screenPath() {
    const path = getPath();
    if (!path || !Array.isArray(path.positions) || path.positions.length < 2)
      return [];
    const last = path.positions[path.positions.length - 1];
    const key = `${path.positions.length}:${Math.round(last.x)}:${Math.round(
      last.y,
    )}:${Math.round(last.z)}`;
    const at = nowMs();
    if (
      screenCache.key === key &&
      at - screenCache.at < SCREEN_CACHE_MS &&
      screenCache.points.length > 1
    ) {
      return screenCache.points;
    }
    const stride = Math.max(
      1,
      Math.ceil(path.positions.length / MAX_SCREEN_SAMPLES),
    );
    const points = [];
    for (let i = 0; i < path.positions.length; i += stride) {
      const screen = viewer().scene.cartesianToCanvasCoordinates(
        path.positions[i],
        scratchWorld,
      );
      if (screen) points.push({ x: screen.x, y: screen.y, index: i });
    }
    const lastIndex = path.positions.length - 1;
    if (points.length === 0 || points[points.length - 1].index !== lastIndex) {
      const screen = viewer().scene.cartesianToCanvasCoordinates(
        path.positions[lastIndex],
        scratchWorld,
      );
      if (screen) points.push({ x: screen.x, y: screen.y, index: lastIndex });
    }
    screenCache = { at, key, points };
    return points;
  }

  function hitTest(position, maxDistancePx = HIT_RADIUS_PX) {
    if (!position) return null;
    const hit = projectToPolyline(position, screenPath());
    if (!hit || !Number.isFinite(hit.distancePx)) return null;
    if (hit.distancePx > maxDistancePx) return null;
    return hit;
  }

  function pathPointAt(index, t, nextIndex = null) {
    const path = getPath();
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
    const speedText = Number.isFinite(point.speedMps)
      ? `${Math.round(point.speedMps * 3.6)} km/h`
      : '--- km/h';
    return `${timeText} · ${altitudeText} · ${speedText}`;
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
    const v = viewer();
    const offset = state.entryOffset;
    if (!offset) return;
    focusEntity.viewFrom = Cesium.Cartesian3.clone(
      offset,
      new Cesium.Cartesian3(),
    );
    v.trackedEntity = focusEntity;
    focusFrameStop =
      services.camera.applyTrackedCameraFrame(
        v,
        focusEntity,
        focusEntity.viewFrom,
      ) || null;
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
    state.suppressClickUntil = nowMs() + 600;
    clearHover();

    flightState.tracking.cameraFrameStop?.();
    flightState.tracking.cameraFrameStop = null;
    v.trackedEntity = undefined;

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
    focusFrameStop?.();
    focusFrameStop = null;
    v.trackedEntity = undefined;
    if (focusEntity) focusEntity.show = false;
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
    state.grab = null;
    state.entryOffset = null;
    state.entryIcao = null;
    state.source = null;
    if (focusEntity) focusEntity.show = false;
    screenCache = { at: 0, key: '', points: [] };
    downWasActive = false;
    downStartedAt = 0;
    downMoved = false;
    downPointerId = null;
  }

  function restoreCameraInputs() {
    if (downPointerId == null) return;
    downPointerId = null;
    const controller = viewer()?.scene?.screenSpaceCameraController;
    if (controller) controller.enableInputs = previousEnableInputs;
  }

  function beginDrag(position) {
    const controller = viewer()?.scene?.screenSpaceCameraController;
    if (controller) {
      previousEnableInputs = controller.enableInputs !== false;
      controller.enableInputs = false;
    }
    state.dragging = true;
    downMoved = false;
    downStartedAt = nowMs();
  }

  function endDrag() {
    state.dragging = false;
    restoreCameraInputs();
  }

  /** Cesium ScreenSpaceEventHandler LEFT_DOWN. */
  function onLeftDown(position) {
    if (!viewer() || !flightState.tracking.icao || state.exiting) return;
    const hit = hitTest(position);
    const wasActive = state.active;
    if (!hit) return; // click off the line: normal selection/camera behavior
    downWasActive = wasActive;
    downX = Number(position?.x) || 0;
    downY = Number(position?.y) || 0;
    downMoved = false;
    downStartedAt = nowMs();
    downPointerId = 1;
    if (!wasActive) {
      if (!enter(hit, 'click')) return;
      // The pointerdown that entered must not be read as an exit click.
      state.suppressClickUntil = nowMs() + 600;
    } else {
      updateGrab(hit);
    }
    beginDrag(position);
  }

  /** Cesium ScreenSpaceEventHandler MOUSE_MOVE. */
  function onMouseMove(position) {
    if (!flightState.tracking.icao || state.exiting) {
      clearHover();
      return;
    }
    if (state.dragging) {
      if (!position) return;
      const moved =
        Math.abs((Number(position.x) || 0) - downX) +
        Math.abs((Number(position.y) || 0) - downY);
      if (moved > DRAG_CLICK_MAX_PX) downMoved = true;
      const hit = hitTest(position, Infinity);
      if (hit) updateGrab(hit);
      return;
    }
    if (state.active) return;
    const hit = hitTest(position);
    if (!hit) {
      clearHover();
      return;
    }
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
    if (downPointerId == null) return;
    const wasDragging = state.dragging;
    const clicked = !downMoved && nowMs() - downStartedAt <= 500;
    endDrag();
    if (wasDragging && downWasActive && clicked) {
      // A stationary click on the line exits; a drag stays in scrub mode.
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
  }

  function detachInput() {
    clearHover();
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
    focusFrameStop?.();
    focusFrameStop = null;
    detachInput();
    if (focusEntity) {
      focusEntity.show = false;
    }
    if (viewer() && state.entryIcao && viewer().trackedEntity === focusEntity) {
      viewer().trackedEntity = undefined;
    }
    reset();
  }

  return {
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
}
