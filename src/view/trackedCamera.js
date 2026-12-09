import * as Cesium from 'cesium';

const MAX_FRAME_ATTEMPTS = 120;
const ZOOM_INERTIA_STATES = new WeakMap();

/**
 * Selected-aircraft follow range, in metres, independent of altitude.
 *
 * Cesium's EntityView owns continuous following; `viewFrom` is the official
 * offset hook. 280 m behind/above keeps the whole airframe in frame at
 * 1440×900 (roughly 90 px diameter for a typical airliner) while still showing
 * livery and control-surface detail. The previous altitude-scaled 3–30 km
 * formula framed the plane too small to read on selection.
 */
export const TRACKED_FOLLOW_RANGE_M = 280;

/**
 * Closest camera-to-aircraft range while a contact is locked.
 *
 * 1 m is the requested close-up stop. It is deliberately a target-centre
 * distance, not a surface distance: the tracked model keeps its calibrated
 * real-world scale, so the camera physically enters the airframe below the
 * hull distance instead of shrinking the model to stay outside. The previous
 * 150 m floor was the hard stop that prevented any detail view.
 */
export const TRACKED_MIN_RANGE_M = 1;

/**
 * One wheel notch is normalized to this many CSS pixels. A notch then maps to
 * a fixed multiplicative range change, regardless of camera distance, wheel
 * event frequency, or inertia.
 */
export const TRACKED_WHEEL_NOTCH_PX = 120;
export const TRACKED_WHEEL_STEP_RATIO = 1.18;

/**
 * Convert a browser wheel delta to pixels. DOM_DELTA_LINE / DOM_DELTA_PAGE
 * arrive with small integers; without normalization a line-mode wheel would
 * feel many times slower than a pixel-mode wheel.
 *
 * @param {number} deltaY Raw wheel delta.
 * @param {number} [deltaMode=0] WheelEvent.deltaMode.
 * @param {number} [viewportHeightPx=800] Canvas height for page mode.
 * @returns {number} Delta normalized to CSS pixels.
 */
export function normalizeWheelDeltaPixels(
  deltaY,
  deltaMode = 0,
  viewportHeightPx = 800,
) {
  const delta = Number(deltaY);
  if (!Number.isFinite(delta)) return 0;
  const mode = Number(deltaMode);
  const scale =
    mode === 1
      ? 16
      : mode === 2
        ? Math.max(1, Number(viewportHeightPx) || 800)
        : 1;
  return delta * scale;
}

/**
 * Map one normalized wheel delta to a target camera—target range.
 *
 * The range changes by a constant ratio per notch instead of a distance
 * proportional to the remaining range. This keeps the visual zoom speed
 * constant near 1m and at 280m; clamping only applies at the 1m stop.
 *
 * @param {number} rangeM Current camera-to-target range.
 * @param {number} deltaPx Normalized wheel delta in CSS pixels.
 * @returns {number} Target range in metres.
 */
export function trackedWheelRangeAfterDelta(rangeM, deltaPx) {
  if (!Number.isFinite(rangeM) || rangeM <= 0) return rangeM;
  const delta = Number(deltaPx);
  if (!Number.isFinite(delta) || delta === 0) return rangeM;
  const steps = delta / TRACKED_WHEEL_NOTCH_PX;
  const target = rangeM * Math.pow(TRACKED_WHEEL_STEP_RATIO, steps);
  return Math.max(TRACKED_MIN_RANGE_M, target);
}

/**
 * Scale the current camera offset to an exact target range.
 *
 * `camera.position` is a Cartesian offset in the tracked frame, not a world
 * position, so keeping its direction and changing only its magnitude is the
 * inverse of `Camera.lookAtTransform(transform, offset)`. This avoids the
 * additive `zoomIn(range - targetRange)` path: at 1 m a 15% step is 0.15 m,
 * and any frame correction or direction miss can swallow that amount.
 *
 * @param {Cesium.Cartesian3} offset Current camera offset in the tracked frame.
 * @param {number} targetRangeM Desired offset magnitude in metres.
 * @param {Cesium.Cartesian3} [result] Optional destination.
 * @returns {Cesium.Cartesian3|null} Scaled offset, or null for invalid input.
 */
export function trackedWheelOffsetForRange(
  offset,
  targetRangeM,
  result = new Cesium.Cartesian3(),
) {
  if (!offset) return null;
  const rangeM = Cesium.Cartesian3.magnitude(offset);
  const target = Number(targetRangeM);
  if (
    !Number.isFinite(rangeM) ||
    rangeM <= 0 ||
    !Number.isFinite(target) ||
    target <= 0
  )
    return null;
  return Cesium.Cartesian3.multiplyByScalar(offset, target / rangeM, result);
}

/**
 * Pixel budget for the tracked model, scaled by the SHORT viewport side.
 *
 * The old fixed 200 px cap was fine at the default 280 m follow range but
 * made a 1 m close-up impossible: Cesium would scale the airframe back down
 * to the same 200 px. A FIXED fraction fixes the default range but creates a
 * second, subtler dead zone: once the camera is close enough for the cap to
 * bind, the model stops growing while the camera keeps approaching. That reads
 * as "zoom slows down near the aircraft" even though the wheel ratio is exact.
 *
 * The budget therefore ramps from 0.62 of the short side at 60 m to 0.90 at
 * the 1 m stop. The near budget leaves ~5% margin per side, and because the
 * model is scaled with the SAME range as the camera it stays outside the
 * airframe (native radius x scale < range / 2). 864 px is a hard ceiling for
 * very large canvases; at 1440×900 the near budget is 810 px.
 */
const TRACKED_CLOSEUP_VIEWPORT_FRACTION = 0.62;
export const TRACKED_CLOSEUP_NEAR_VIEWPORT_FRACTION = 0.9;
export const TRACKED_CLOSEUP_RAMP_START_M = 60;
export const TRACKED_CLOSEUP_MAX_PX = 864;

/**
 * Interpolate the tracked-model viewport fraction by camera range.
 *
 * At/outside 60 m the far 0.62 budget applies; from 60 m down to 1 m it rises
 * linearly to 0.90. Keeping the ramp tied to range (not frame count) is what
 * makes the visual response independent of wheel event frequency.
 *
 * @param {number} rangeM Camera-to-aircraft range in metres.
 * @returns {number} Fraction of the viewport short side.
 */
export function trackedCloseupViewportFraction(rangeM) {
  if (!Number.isFinite(rangeM) || rangeM >= TRACKED_CLOSEUP_RAMP_START_M)
    return TRACKED_CLOSEUP_VIEWPORT_FRACTION;
  if (rangeM <= TRACKED_MIN_RANGE_M)
    return TRACKED_CLOSEUP_NEAR_VIEWPORT_FRACTION;
  const t =
    (TRACKED_CLOSEUP_RAMP_START_M - rangeM) /
    (TRACKED_CLOSEUP_RAMP_START_M - TRACKED_MIN_RANGE_M);
  return (
    TRACKED_CLOSEUP_VIEWPORT_FRACTION +
    (TRACKED_CLOSEUP_NEAR_VIEWPORT_FRACTION -
      TRACKED_CLOSEUP_VIEWPORT_FRACTION) *
      t
  );
}

/**
 * Pixel budget for the selected-aircraft focus/label UI. This is no longer a
 * model-scale limit: the tracked model keeps its real size, while this value
 * caps the square extent used to de-emphasise nearby labels.
 *
 * @param {object} options
 * @param {number} options.viewportWidthPx
 * @param {number} options.viewportHeightPx
 * @param {number} [options.fraction] Explicit fraction; overrides range ramp.
 * @param {number} [options.rangeM] Camera-to-aircraft range for the ramp.
 * @param {number} [options.minimumPx]
 * @param {number} [options.maximumPx]
 * @returns {number} Maximum UI square extent in CSS pixels.
 */
export function trackedModelMaxPixelSize({
  viewportWidthPx,
  viewportHeightPx,
  fraction,
  rangeM,
  minimumPx = 200,
  maximumPx = TRACKED_CLOSEUP_MAX_PX,
} = {}) {
  const width = Number(viewportWidthPx);
  const height = Number(viewportHeightPx);
  const hasExplicitFraction = fraction !== undefined;
  const effectiveFraction = hasExplicitFraction
    ? Number(fraction)
    : trackedCloseupViewportFraction(rangeM);
  if (
    !Number.isFinite(width) ||
    width <= 0 ||
    !Number.isFinite(height) ||
    height <= 0 ||
    !Number.isFinite(effectiveFraction) ||
    effectiveFraction <= 0 ||
    !Number.isFinite(minimumPx) ||
    minimumPx <= 0 ||
    !Number.isFinite(maximumPx) ||
    maximumPx <= 0
  )
    return Math.max(1, Number.isFinite(minimumPx) ? minimumPx : 200);
  const shortSide = Math.min(width, height);
  return Math.min(
    maximumPx,
    Math.max(minimumPx, shortSide * effectiveFraction),
  );
}

/**
 * Build the official EntityView `viewFrom` offset for a selected aircraft.
 * ENU axes: east=+X, north=+Y, up=+Z; back and above keeps the aircraft
 * centred with its upper surfaces visible.
 *
 * @param {number} [rangeM=TRACKED_FOLLOW_RANGE_M] Camera-to-target range.
 * @param {Cesium.Cartesian3} [result] Optional destination.
 * @returns {Cesium.Cartesian3} ENU offset.
 */
export function trackedSelectionViewFrom(
  rangeM = TRACKED_FOLLOW_RANGE_M,
  result = new Cesium.Cartesian3(),
) {
  return Cesium.Cartesian3.fromElements(0, -rangeM * 0.8, rangeM * 0.6, result);
}

/**
 * Resolve the displayed scale of the tracked model.
 *
 * The follow camera deliberately keeps the asset's calibrated real-world
 * scale at every range. Close-up framing is the camera's job: at 1 m from a
 * 60 m airliner the camera is inside the hull, and the user asked for exactly
 * that "real-size, in-your-face" view rather than a shrinking model that
 * never intersects the airframe.
 *
 * @param {number} baseScale Asset's calibrated real-world scale.
 * @returns {number} Scale to apply to the model.
 */
export function trackedModelDisplayScale(baseScale) {
  return Number.isFinite(baseScale) && baseScale > 0 ? baseScale : 1;
}

/**
 * Resolve the exact position already consumed by the tracked visual whenever
 * the layer exposes one, without advancing its CallbackProperty again.
 *
 * @param {Cesium.Entity} entity Tracked entity.
 * @param {Cesium.JulianDate} time Current viewer time.
 * @param {Cesium.Cartesian3} result Destination.
 * @returns {Cesium.Cartesian3|undefined} Camera-frame position.
 */
function trackedDisplayPositionForCamera(entity, time, result) {
  const displayedPosition = entity?.gevDisplayPosition?.();
  return displayedPosition
    ? Cesium.Cartesian3.clone(displayedPosition, result)
    : entity?.position?.getValue(time, result);
}

function acquireStableTrackedZoom(controller, entity) {
  if (!controller) return () => {};
  let state = ZOOM_INERTIA_STATES.get(controller);
  if (!state) {
    state = {
      originalInertiaZoom: controller.inertiaZoom,
      originalMinimumZoomDistance: controller.minimumZoomDistance,
      originalZoomEventTypes: controller.zoomEventTypes.slice(),
      owners: new Set(),
    };
    ZOOM_INERTIA_STATES.set(controller, state);
  }
  state.owners.add(entity);
  controller.inertiaZoom = 0;
  controller.minimumZoomDistance = TRACKED_MIN_RANGE_M;
  // The wheel is handled by installTrackedWheelZoom below. Cesium's built-in
  // wheel branch is distance- and event-delta-dependent, so removing it here
  // prevents two writers from producing different zoom steps for one notch.
  controller.zoomEventTypes = controller.zoomEventTypes.filter((entry) => {
    const type = entry && typeof entry === 'object' ? entry.eventType : entry;
    return type !== Cesium.CameraEventType.WHEEL;
  });
  return () => {
    const current = ZOOM_INERTIA_STATES.get(controller);
    if (!current) return;
    current.owners.delete(entity);
    if (current.owners.size > 0) return;
    controller.inertiaZoom = current.originalInertiaZoom;
    controller.minimumZoomDistance = current.originalMinimumZoomDistance;
    controller.zoomEventTypes = current.originalZoomEventTypes;
    ZOOM_INERTIA_STATES.delete(controller);
  };
}

function installTrackedWheelZoom(viewer, entity, isFramed) {
  const canvas = viewer?.scene?.canvas;
  if (!canvas) return () => {};
  const offset = new Cesium.Cartesian3();
  // The wheel owns a committed range instead of reading the live camera range
  // for every event. A frame correction can change camera.position between
  // events; using that as the next base would make the same notch produce a
  // different step depending on frame timing. The live value is adopted only
  // when it changed enough to be an external action (pinch, drag, reset).
  let committedRangeM = null;
  const onWheel = (event) => {
    if (
      !isFramed() ||
      viewer.isDestroyed() ||
      viewer.trackedEntity !== entity ||
      !viewer.scene.screenSpaceCameraController.enableZoom
    )
      return;
    const delta = normalizeWheelDeltaPixels(
      event.deltaY,
      event.deltaMode,
      canvas.clientHeight,
    );
    if (!Number.isFinite(delta) || delta === 0) return;
    event.preventDefault();
    const camera = viewer.camera;
    if (viewer.scene.mode === Cesium.SceneMode.MORPHING) return;
    const liveRange = Cesium.Cartesian3.magnitude(camera.position);
    if (!Number.isFinite(liveRange) || liveRange <= 0) return;
    if (
      committedRangeM === null ||
      Math.abs(liveRange - committedRangeM) >
        Math.max(0.05, committedRangeM * 0.03)
    ) {
      committedRangeM = liveRange;
    }
    const targetRange = Math.min(
      trackedWheelRangeAfterDelta(committedRangeM, delta),
      1e7,
    );
    const nextOffset = trackedWheelOffsetForRange(
      camera.position,
      targetRange,
      offset,
    );
    if (!nextOffset) return;
    // Official Camera transform API: preserve the tracked-frame direction and
    // set the offset magnitude exactly. `lookAtTransform` is equivalent to a
    // zoom that cannot drift with distance-dependent damping.
    camera.lookAtTransform(camera.transform, nextOffset);
    const applied = Cesium.Cartesian3.magnitude(camera.position);
    if (Number.isFinite(applied) && applied > 0) committedRangeM = applied;
    viewer.scene.requestRender?.();
  };
  canvas.addEventListener('wheel', onWheel, { passive: false });
  return () => canvas.removeEventListener('wheel', onWheel);
}

/**
 * Keep a tracked-frame camera on the same side of its target and outside the
 * minimum readable range.
 *
 * @param {{position: Cesium.Cartesian3, direction: Cesium.Cartesian3}} camera Camera-like object.
 * @param {Cesium.Cartesian3} previousPosition Previous tracked-frame camera position.
 * @param {number} [minimumRangeM=TRACKED_MIN_RANGE_M] Minimum target range.
 * @returns {boolean} Whether the camera position was corrected.
 */
export function clampTrackedCameraPosition(
  camera,
  previousPosition,
  minimumRangeM = TRACKED_MIN_RANGE_M,
) {
  const crossedOrigin =
    Cesium.Cartesian3.dot(camera.position, previousPosition) <= 0;
  const forwardDistance = -Cesium.Cartesian3.dot(
    camera.position,
    camera.direction,
  );
  const rangeSquared = Cesium.Cartesian3.magnitudeSquared(camera.position);
  if (crossedOrigin) {
    Cesium.Cartesian3.normalize(previousPosition, camera.position);
    Cesium.Cartesian3.multiplyByScalar(
      camera.position,
      minimumRangeM,
      camera.position,
    );
    return true;
  }
  if (
    forwardDistance < minimumRangeM ||
    rangeSquared < minimumRangeM * minimumRangeM
  ) {
    Cesium.Cartesian3.multiplyByScalar(
      camera.direction,
      -minimumRangeM,
      camera.position,
    );
    return true;
  }
  return false;
}

/**
 * Apply an entity's requested follow offset once, then let Cesium's ENU
 * EntityView exclusively own continuous following.
 *
 * Cesium can retain the previous world-space camera position when tracking
 * switches across a large distance. The view then only rotates toward the new
 * aircraft, and the next zoom can drive the camera through the ellipsoid.
 * Applying the exact frame for the handoff makes selection deterministic. We
 * deliberately do not rebuild it every frame: Cesium's EntityView already
 * follows the same ENU entity, and two writers create sub-pixel camera jitter
 * that becomes visible at minimum range.
 *
 * @param {Cesium.Viewer} viewer Active viewer.
 * @param {Cesium.Entity} entity Newly tracked entity.
 * @param {Cesium.Cartesian3} viewFrom Desired camera offset in the tracked frame.
 * @returns {(() => void)|undefined} Disposer for this one tracked-frame owner.
 */
export function applyTrackedCameraFrame(viewer, entity, viewFrom) {
  if (!viewer || !entity || !viewFrom) return;
  let attempts = 0;
  const trackedTransform = new Cesium.Matrix4();
  const trackedPosition = new Cesium.Cartesian3();
  const resolvedViewFrom = new Cesium.Cartesian3();
  const cameraOffset = new Cesium.Cartesian3();
  const previousCameraPosition = new Cesium.Cartesian3();
  let framed = false;
  const restoreZoomInertia = acquireStableTrackedZoom(
    viewer.scene.screenSpaceCameraController,
    entity,
  );
  let stopped = false;
  let remove = null;
  let removeWheel = null;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    remove?.();
    removeWheel?.();
    restoreZoomInertia();
  };

  // preUpdate is deliberate. preRender fires after Cesium has prepared
  // billboard/model draw state, so changing the tracked transform there makes
  // the camera and target visual disagree for one frame (visible as a
  // front/back oscillation). The controller then enforces the minimum range
  // during the same update pass.
  remove = viewer.scene.preUpdate.addEventListener(() => {
    if (viewer.isDestroyed() || viewer.trackedEntity !== entity) {
      stop();
      return;
    }
    attempts += framed ? 0 : 1;
    // Prefer the display cache exposed by the flight layer. Calling the
    // CallbackProperty from preUpdate can advance dead reckoning again while
    // Cesium's billboard/label still holds the prior visualizer sample. At a
    // 1 m close-up that sub-frame difference becomes visible as the
    // label swinging around the icon during an orbit, especially immediately
    // after a 2D→3D→2D handoff.
    if (!framed) {
      const position = trackedDisplayPositionForCamera(
        entity,
        viewer.clock.currentTime,
        trackedPosition,
      );
      if (!position) {
        if (attempts >= MAX_FRAME_ATTEMPTS) stop();
        return;
      }
      const transform = Cesium.Transforms.eastNorthUpToFixedFrame(
        position,
        Cesium.Ellipsoid.WGS84,
        trackedTransform,
      );
      const offset =
        typeof viewFrom.getValue === 'function'
          ? viewFrom.getValue(viewer.clock.currentTime, resolvedViewFrom)
          : Cesium.Cartesian3.clone(viewFrom, resolvedViewFrom);
      if (
        !offset ||
        Cesium.Cartesian3.magnitudeSquared(offset) < Cesium.Math.EPSILON12
      ) {
        stop();
        return;
      }
      viewer.camera.lookAtTransform(transform, offset);
      Cesium.Cartesian3.clone(viewer.camera.position, previousCameraPosition);
      framed = true;
      removeWheel = installTrackedWheelZoom(viewer, entity, () => framed);
      return;
    }

    // Normal frames are intentionally read-only: EntityView is the sole
    // continuous camera writer. Only a programmatic zoom that bypasses the
    // controller's minimumZoomDistance needs correction.
    if (clampTrackedCameraPosition(viewer.camera, previousCameraPosition)) {
      Cesium.Cartesian3.clone(viewer.camera.position, cameraOffset);
      viewer.camera.lookAtTransform(viewer.camera.transform, cameraOffset);
    }
    Cesium.Cartesian3.clone(viewer.camera.position, previousCameraPosition);
  });
  return stop;
}
