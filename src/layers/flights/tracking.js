import * as Cesium from 'cesium';
import { trackedModelZoomActive } from '../../view/trackedModelRegime.js';
import { trackedSelectionViewFrom } from '../../view/trackedCamera.js';
import {
  screenProjectedRotation,
  stabilizeScreenRotation,
} from '../../render/iconOrientation.js';
import {
  aircraftIcon,
  TRACKED_ICON_PX,
  fleetIconPx,
} from '../../render/aircraftIcons.js';
import {
  TRACKED_MODEL_MAX_LOAD_FAILS,
  TRACKED_MODEL_RETRY_BACKOFF_MS,
  CYAN_TRANSPARENT,
} from './policy.js';
import { createTrackingTrail } from './trackingTrail.js';
import { createTrackingCockpit } from './trackingCockpit.js';
import { createTrackingLabels } from './trackingLabels.js';
import { createTrackingInput } from './trackingInput.js';

export function createTracking({
  flightState,
  services,
  parts,
  layer,
  resolveAsset,
}) {
  const { selectTrackedSubjectContext, clearTrackedSubjectContext } =
    services.context;
  const { isTr3b, tr3bConvertedIds } =
    services.presentation.aircraftPresentation;
  const { clearFocusTarget } = services.presentation.focus;
  const { trackedLabelModelFromText, refreshTrackedReadout } =
    services.presentation.readout;
  const { applyTrackedCameraFrame } = services.camera;

  const trail = createTrackingTrail({ flightState, parts, services });
  const _appendTrailFix = trail.appendFix;
  const _refreshTrailDisplay = trail.refreshDisplay;
  const _startTrail = trail.startTrail;
  const _clearTrail = trail.clearTrail;
  const _destroyTrail = trail.destroyTrail;

  const cockpit = createTrackingCockpit({ flightState, parts });
  const {
    _refreshCockpitNearContacts,
    _setCockpitContactMode,
    _applyCockpitState,
  } = cockpit;

  const labels = createTrackingLabels({ flightState, parts, services });
  const {
    _routeIsPlausible,
    _contextSubjectMetadata,
    _trackedLabelParts,
    _trackedLabelText,
    _updateTrackedLabelModel,
  } = labels;

  const input = createTrackingInput({
    flightState,
    services,
    trail,
    actions: {
      _trackFlight,
      _clearTracking,
      _cancelPendingTrackingRestore,
    },
  });
  const { _onKeyDown, _installClickHandler } = input;

  function _emitAwarenessEvent(type, detail) {
    if (
      typeof window === 'undefined' ||
      !window.dispatchEvent ||
      typeof CustomEvent === 'undefined'
    )
      return;
    window.dispatchEvent(new CustomEvent(type, { detail }));
  }

  function _publishTrackedSelection(icao24, origin = 'programmatic') {
    const bb = flightState.fleetView.billboards.get(icao24);
    const info = flightState.store.records.data.get(icao24);
    if (!bb?.position || !info) return false;
    if (flightState.tracking.entity)
      flightState.tracking.entity.gevSelectionOrigin = origin;
    _emitAwarenessEvent('gev:awareness-subject-selected', {
      layerId: 'flights',
      id: icao24,
      label: parts.queries._contactLabel(icao24, info),
      position: Cesium.Cartesian3.clone(bb.position),
      origin,
    });
    selectTrackedSubjectContext(_contextSubjectMetadata(icao24));
    return true;
  }

  function _isExplicitTrackingOrigin(origin) {
    return origin === 'user' || origin === 'voice' || origin === 'tool';
  }

  /** Clear every per-SELECTION tracked-model latch: the zoom hysteresis band and
   *  the load-failure bound. */
  function _resetTrackedSelectionState() {
    flightState.tracking.zoomLatched = false;
    flightState.tracking.zoomLatchIcao = null;
    flightState.tracking.modelFailIcao = null;
    flightState.tracking.modelFailCount = 0;
    flightState.tracking.modelRetryAtMs = 0;
  }

  /** Whether the driver may start another tracked-model load this frame. */
  function _trackedModelLoadAllowed(nowMs = Date.now()) {
    if (flightState.tracking.modelFailIcao !== flightState.tracking.icao)
      return true;
    if (flightState.tracking.modelFailCount >= TRACKED_MODEL_MAX_LOAD_FAILS)
      return false;
    return nowMs >= flightState.tracking.modelRetryAtMs;
  }

  /** Record a rejected tracked-model load and arm the backoff / give-up latch. */
  function _noteTrackedModelLoadFailure(url, err) {
    if (flightState.tracking.modelFailIcao !== flightState.tracking.icao) {
      flightState.tracking.modelFailIcao = flightState.tracking.icao;
      flightState.tracking.modelFailCount = 0;
    }
    flightState.tracking.modelFailCount += 1;
    flightState.tracking.modelRetryAtMs =
      Date.now() + TRACKED_MODEL_RETRY_BACKOFF_MS;
    if (flightState.tracking.modelFailCount >= TRACKED_MODEL_MAX_LOAD_FAILS) {
      console.warn(
        `[Data:Flights] tracked 3D model gave up after ${flightState.tracking.modelFailCount} failed loads of ${url} — ` +
          'this contact stays 2D until another is selected',
        err,
      );
    }
  }

  /** The TRACKED aircraft's own model regime — DEFAULT-ON, camera-distance driven. */
  function _trackedModelRegimeActive() {
    if (flightState.tracking.zoomLatchIcao !== flightState.tracking.icao) {
      flightState.tracking.zoomLatchIcao = flightState.tracking.icao;
      flightState.tracking.zoomLatched = false;
    }
    if (
      !flightState.tracking.icao ||
      flightState._cockpitContactMode ||
      isTr3b(flightState.tracking.icao)
    ) {
      flightState.tracking.zoomLatched = false;
      return false;
    }
    flightState.tracking.zoomLatched = trackedModelZoomActive(
      flightState._viewer?.camera?.positionCartographic?.height,
      flightState.tracking.zoomLatched,
    );
    return flightState.tracking.zoomLatched;
  }

  /** Seed the tracked billboard's 2D orientation before a 3D→2D handoff. */
  function _syncTracked2dRotation() {
    if (!flightState.tracking.icao || !flightState._viewer) return;
    const pos =
      parts.motion._trackedDisplayCached() ||
      flightState.fleetView.billboards.get(flightState.tracking.icao)?.position;
    if (!pos) return;
    const projected = screenProjectedRotation(
      flightState._viewer.scene,
      pos,
      parts.motion._trackedDisplayCourse(),
      flightState.tracking.lastRotation,
    );
    const rotation = stabilizeScreenRotation(
      flightState.tracking.lastRotation,
      projected,
      0,
    );
    if (rotation !== null) flightState.tracking.lastRotation = rotation;
  }

  /**
   * Stop tracking the currently followed aircraft and release the camera in place.
   */
  function _clearTracking(
    skipViewerUntrack = false,
    { evicted = false, origin = 'programmatic' } = {},
  ) {
    flightState.tracking.cameraFrameStop?.();
    flightState.tracking.cameraFrameStop = null;
    if (!flightState.tracking.icao) {
      clearFocusTarget('flights');
      return;
    }
    const clearedIcao = flightState.tracking.icao;
    clearFocusTarget('flights', clearedIcao);

    if (flightState.fleetView.billboards.has(flightState.tracking.icao)) {
      const bb = flightState.fleetView.billboards.get(
        flightState.tracking.icao,
      );
      bb.show = true;
      bb.width = 20;
      bb.height = 20;
      bb.color = parts.rendering._fleetBillboardColor(
        flightState.tracking.icao,
      );
      bb.scale = parts.rendering._fleetBillboardScale(
        flightState.tracking.icao,
        flightState.store.records.data.get(flightState.tracking.icao)?.klass,
      );
      bb.rotation = flightState.tracking.lastRotation;
    }
    flightState._lastCamPoseSig = '';

    if (flightState._viewer && !skipViewerUntrack) {
      flightState._viewer.trackedEntity = undefined;
    }
    if (flightState.tracking.entity) {
      flightState._viewer?.entities?.remove(flightState.tracking.entity);
      flightState.tracking.entity = null;
    }
    parts.rendering._releaseTrackedModel();
    _resetTrackedSelectionState();
    flightState.tracking.icao = null;
    if (clearedIcao) parts.rendering.refreshModelSpec(clearedIcao);
    parts.rendering._applyFleetBillboardPresentation(
      clearedIcao,
      flightState.fleetView.billboards.get(clearedIcao),
    );
    clearTrackedSubjectContext('flights');
    _emitAwarenessEvent('gev:awareness-subject-cleared', {
      layerId: 'flights',
      id: clearedIcao,
      origin,
      reason: evicted ? 'evicted' : 'deliberate',
    });
    parts.motion._resetTrackedDisplay();
    _clearTrail();
  }

  function _applyPendingTrackingRestore() {
    const pending = flightState.tracking.pendingRestore;
    if (
      !pending ||
      pending.generation !== flightState.tracking.intentGeneration
    )
      return false;
    if (
      !flightState.fleetView.billboardCollection?.show ||
      !flightState.fleetView.billboards.has(pending.id)
    )
      return false;
    flightState.tracking.pendingRestore = null;
    _trackFlight(pending.id, { origin: pending.origin });
    return true;
  }

  function _cancelPendingTrackingRestore() {
    flightState.tracking.intentGeneration += 1;
    flightState.tracking.pendingRestore = null;
  }

  /** Re-image the tracked entity's billboard from the current class/conversion. */
  function _syncTrackedBillboardImage() {
    if (!flightState.tracking.icao || !flightState.tracking.entity?.billboard)
      return;
    flightState.tracking.entity.billboard.image = aircraftIcon(
      parts.rendering._iconKind(
        flightState.tracking.icao,
        flightState.store.records.data.get(flightState.tracking.icao)?.klass,
      ),
      TRACKED_ICON_PX,
    );
  }

  /** Re-render one contact after its TR-3B conversion (or the active IR style) changed. */
  function _refreshTr3bContact(icao24) {
    const id = String(icao24 || '')
      .trim()
      .toLowerCase();
    if (!id) return false;
    if (isTr3b(id)) {
      if (
        flightState.fleetView.models.has(id) ||
        flightState.fleetView.modelPending.has(id)
      )
        parts.rendering._releaseModel(id);
      const bb = flightState.fleetView.billboards.get(id);
      if (bb && id !== flightState.tracking.icao) bb.show = true;
      if (id === flightState.tracking.icao) {
        parts.rendering._releaseTrackedModel();
        _syncTracked2dRotation();
      }
    }
    const bb = flightState.fleetView.billboards.get(id);
    if (bb) parts.rendering._applyFleetBillboardPresentation(id, bb);
    if (id === flightState.tracking.icao) {
      _syncTrackedBillboardImage();
      _updateTrackedLabelModel(id);
    }
    flightState._viewer?.scene?.requestRender?.();
    return (
      flightState.fleetView.billboards.has(id) ||
      id === flightState.tracking.icao
    );
  }

  /** Re-image every converted contact this layer owns (IR style flip). */
  function _refreshTr3bForStyle() {
    for (const id of tr3bConvertedIds()) {
      if (
        flightState.fleetView.billboards.has(id) ||
        id === flightState.tracking.icao
      )
        _refreshTr3bContact(id);
    }
  }

  /** Begin tracking a specific aircraft by ICAO24 address. */
  function _trackFlight(icao24, { origin = 'programmatic' } = {}) {
    _clearTracking(false, { origin });

    const bb = flightState.fleetView.billboards.get(icao24);
    const info = flightState.store.records.data.get(icao24);
    if (!bb || !info) return;

    flightState.tracking.icao = icao24;
    _resetTrackedSelectionState();
    flightState._cachedDRFrame = -1;
    flightState.tracking.lastRotation = bb.rotation || 0;
    parts.rendering._releaseModel(icao24);
    parts.rendering.refreshModelSpec(icao24);
    bb.show = false;

    const getTrackedPosition = () =>
      parts.motion._trackedDisplayPosition(icao24) || bb.position;

    const positionProperty = new Cesium.CallbackProperty(() => {
      return getTrackedPosition();
    }, false);

    flightState.tracking.entity = flightState._viewer.entities.add({
      position: positionProperty,
      trackingReferenceFrame: Cesium.TrackingReferenceFrame.ENU,
      billboard: {
        image: aircraftIcon(
          parts.rendering._iconKind(
            flightState.tracking.icao,
            flightState.store.records.data.get(flightState.tracking.icao)
              ?.klass,
          ),
          TRACKED_ICON_PX,
        ),
        width: fleetIconPx(),
        height: fleetIconPx(),
        scale: 1,
        color: new Cesium.CallbackProperty(
          () =>
            parts.rendering._modelOwnsVisual(flightState.tracking.icao)
              ? CYAN_TRANSPARENT
              : Cesium.Color.CYAN,
          false,
        ),
        sizeInMeters: false,
        scaleByDistance: undefined,
        verticalOrigin: Cesium.VerticalOrigin.CENTER,
        alignedAxis: Cesium.Cartesian3.ZERO,
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
        rotation: new Cesium.CallbackProperty(() => {
          const tracked = flightState.store.records.data.get(
            flightState.tracking.icao,
          );
          const pos = getTrackedPosition();
          if (!tracked || !pos || !flightState._viewer)
            return flightState.tracking.lastRotation;
          const projected = screenProjectedRotation(
            flightState._viewer.scene,
            pos,
            parts.motion._trackedDisplayCourse(),
            flightState.tracking.lastRotation,
          );
          const rot = stabilizeScreenRotation(
            flightState.tracking.lastRotation,
            projected,
          );
          if (rot !== null) flightState.tracking.lastRotation = rot;
          return flightState.tracking.lastRotation;
        }, false),
      },
    });
    flightState.tracking.entity.gevSelectionOrigin = origin;
    flightState.tracking.entity.gevTrackedId = `flights:${icao24}`;
    const initialLabel = _trackedLabelParts(icao24);
    flightState.tracking.entity.gevLabelModel = trackedLabelModelFromText(
      initialLabel.text,
      '#39d0ff',
      { titleSegments: initialLabel.segments },
    );

    flightState.tracking.entity.viewFrom = trackedSelectionViewFrom();
    flightState.tracking.entity.gevDisplayPosition =
      parts.motion._trackedDisplayCached;
    flightState.tracking.entity.gevVisualPosition =
      parts.motion._trackedVisualCached;
    flightState._viewer.camera.cancelFlight();
    flightState._viewer.trackedEntity = flightState.tracking.entity;
    refreshTrackedReadout(flightState.tracking.entity);
    flightState.tracking.cameraFrameStop =
      applyTrackedCameraFrame(
        flightState._viewer,
        flightState.tracking.entity,
        flightState.tracking.entity.viewFrom,
      ) || null;

    parts.enrichment._requestTypeEnrichment(icao24, true);
    parts.enrichment._requestRouteEnrichment(icao24);
    _startTrail(icao24);
    _publishTrackedSelection(icao24, origin);

    console.log(
      `[Data:Flights] Tracking ${parts.queries._contactLabel(icao24, info)} (${icao24})`,
    );
  }

  return {
    _emitAwarenessEvent,
    _publishTrackedSelection,
    _contextSubjectMetadata,
    _isExplicitTrackingOrigin,
    _refreshCockpitNearContacts,
    _setCockpitContactMode,
    _applyCockpitState,
    _resetTrackedSelectionState,
    _trackedModelLoadAllowed,
    _noteTrackedModelLoadFailure,
    _trackedModelRegimeActive,
    _syncTracked2dRotation,
    _appendTrailFix,
    _refreshTrailDisplay,
    _startTrail,
    _clearTrail,
    _destroyTrail,
    _clearTracking,
    _applyPendingTrackingRestore,
    _cancelPendingTrackingRestore,
    _trackedLabelText,
    _updateTrackedLabelModel,
    _syncTrackedBillboardImage,
    _refreshTr3bContact,
    _refreshTr3bForStyle,
    _routeIsPlausible,
    _trackFlight,
    _onKeyDown,
    _installClickHandler,
  };
}
