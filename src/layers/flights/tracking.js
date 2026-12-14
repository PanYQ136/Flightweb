import * as Cesium from 'cesium';
import { formatNumber, t } from '../../i18n/index.js';
import { unitLabel } from '../../ui/unitLabels.js';
import { nextCockpitNearContacts } from '../../view/cockpitAirLod.js';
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
import { routePlausible } from '../../domain/routePlausible.js';
import {
  bindTrackingClickGesture,
  isTrackingSelectionGesture,
  isTrackingClickGesture,
} from '../../view/trackingClickGesture.js';
import {
  TRACKED_MODEL_MAX_LOAD_FAILS,
  TRACKED_MODEL_RETRY_BACKOFF_MS,
  CYAN_TRANSPARENT,
  trackedLabelStaleActive,
} from './policy.js';
import { roundHeadingDegrees } from '../../geo/headingDegrees.js';
import { createTrackingTrail } from './trackingTrail.js';

export function createTracking({
  flightState,
  services,
  parts,
  layer,
  resolveAsset,
}) {
  const {
    selectTrackedSubjectContext,
    clearTrackedSubjectContext,
    refreshTrackedSubjectContext,
  } = services.context;
  const { isTr3b, tr3bTypeLabel, tr3bConvertedIds } =
    services.presentation.aircraftPresentation;
  const { clearFocusTarget } = services.presentation.focus;
  const { trackedLabelModelFromText, refreshTrackedReadout } =
    services.presentation.readout;
  const { applyTrackedCameraFrame } = services.camera;
  const { resolvePickId, isOwnedByOtherLayer, pickContact } = services.picking;

  const trail = createTrackingTrail({ flightState, parts, services });
  const _appendTrailFix = trail.appendFix;
  const _refreshTrailDisplay = trail.refreshDisplay;
  const _startTrail = trail.startTrail;
  const _clearTrail = trail.clearTrail;
  const _destroyTrail = trail.destroyTrail;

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
      // Canonical display chain (callsign → registration → hex). Publishing a
      // bare `callsign || icao24` here resurrected the pre-enrichment behavior:
      // a callsign-less contact reached Context as its raw hex even once adsbdb
      // had supplied a registration. Identity below stays `icao24`.
      label: parts.queries._contactLabel(icao24, info),
      position: Cesium.Cartesian3.clone(bb.position),
      origin,
    });
    selectTrackedSubjectContext(_contextSubjectMetadata(icao24));
    return true;
  }

  /**
   * Describe the selected contact for the shared context slot the voice tools
   * and Cockpit read. Values are the LIVE descriptor, not a selection-time
   * snapshot, so a long follow never narrates a position the plane has left.
   * @param {string} icao24 Contact identity.
   * @returns {object|null} Context metadata, or null when the contact is gone.
   */

  function _contextSubjectMetadata(icao24) {
    const described = parts.queries._describeFlight(icao24);
    if (!described) return null;
    const altFt = Math.round((described.altitudeM || 0) * 3.28084);
    const route =
      described.route && _routeIsPlausible(icao24, described.route)
        ? `${described.route.origin.code} → ${described.route.destination.code}`
        : null;
    return {
      id: icao24,
      layerId: 'flights',
      layerName: 'Live Flights',
      source: flightState.store.feed._lastSource,
      label: parts.queries._contactLabel(
        icao24,
        flightState.store.records.data.get(icao24),
      ),
      latitude: described.latitude,
      longitude: described.longitude,
      // Flat text only: the voice payload compacts properties through a
      // string cleaner that drops nested objects.
      properties: {
        name: parts.queries._contactLabel(
          icao24,
          flightState.store.records.data.get(icao24),
        ),
        operator: described.airline || '',
        callsign: described.callsign || '',
        registration: described.registration || '',
        type: described.typeName || described.typeCode || '',
        altitude: described.onGround
          ? 'on ground'
          : `${altFt.toLocaleString('en-US')} ft`,
        speed: Number.isFinite(described.velocityMps)
          ? `${Math.round(described.velocityMps * 1.944)} kt`
          : '',
        heading: Number.isFinite(described.track)
          ? `${roundHeadingDegrees(described.track)}°`
          : '',
        route: route || '',
        icao24,
        // Honesty cue: the contact is coasting on dead reckoning, so the
        // narrated position/velocity are last-known rather than live.
        // i18n-ignore: voice-context data, English for the model
        status: described.stale ? 'stale (missed polls)' : 'live',
      },
    };
  }

  function _isExplicitTrackingOrigin(origin) {
    return origin === 'user' || origin === 'voice' || origin === 'tool';
  }

  /**
   * Refresh the Cockpit AIR near/far band without consulting model state.
   * Near contacts keep their 2D aircraft silhouette when 3D is off, loading, or
   * capped; only a ready admitted model may take that silhouette over later.
   */

  function _refreshCockpitNearContacts() {
    if (
      !flightState._cockpitContactMode ||
      !flightState._viewer?.camera?.positionWC
    ) {
      if (flightState._cockpitNearContacts.size)
        flightState._cockpitNearContacts = new Set();
      return;
    }
    const previous = flightState._cockpitNearContacts;
    const distancesSquared = [];
    for (const [icao24, bb] of flightState.fleetView.billboards) {
      if (icao24 === flightState.tracking.icao || !bb?.position) continue;
      distancesSquared.push([
        icao24,
        Cesium.Cartesian3.distanceSquared(
          flightState._viewer.camera.positionWC,
          bb.position,
        ),
      ]);
    }
    const next = nextCockpitNearContacts(
      previous,
      distancesSquared,
      parts.rendering._modelAddDistM(),
      parts.rendering._modelKeepDistM(),
    );
    flightState._cockpitNearContacts = next;
    let presentationChanged = false;
    for (const [icao24, bb] of flightState.fleetView.billboards) {
      if (previous.has(icao24) === next.has(icao24)) continue;
      parts.rendering._applyFleetBillboardPresentation(icao24, bb);
      presentationChanged = true;
    }
    if (presentationChanged) flightState._lastCamPoseSig = '';
  }

  /** Switch all current and future ambient contacts between silhouettes and cockpit pips. */

  function _setCockpitContactMode(active) {
    const next = active === true;
    if (flightState._cockpitContactMode === next) return;
    flightState._cockpitContactMode = next;
    if (next) _refreshCockpitNearContacts();
    else flightState._cockpitNearContacts = new Set();
    // The collection stays visible in cockpit. Near AIR contacts retain their
    // aircraft silhouette until a ready model takes over; far contacts are pips.
    // Never destroy on entry: tearing down hundreds of live glTF instances
    // synchronously blocked Chrome's renderer into Page Unresponsive.
    if (flightState.fleetView.modelCollection)
      flightState.fleetView.modelCollection.show = true;
    flightState.tracking.trail?.setVisible(!next);
    if (flightState.tracking.trailHeadEntity)
      flightState.tracking.trailHeadEntity.show = !next;
    for (const [icao24, bb] of flightState.fleetView.billboards)
      parts.rendering._applyFleetBillboardPresentation(icao24, bb);
    flightState._lastCamPoseSig = '';
    flightState._lastFleetTickMs = 0;
  }

  function _applyCockpitState(detail = {}) {
    const active = detail?.active === true;
    flightState._cockpitSubjectId = active
      ? String(detail?.subjectId || '')
          .trim()
          .toLowerCase() || null
      : null;
    _setCockpitContactMode(active);
  }

  /** Clear every per-SELECTION tracked-model latch: the zoom hysteresis band and
   *  the load-failure bound. Called from each path that changes which contact is
   *  selected — deselect, re-track, cross-layer handoff, init, destroy.
   *
   *  This must live in the production lifecycle, not only in the predicate's
   *  icao-change guard: a deselect followed by a same-turn re-track of the SAME
   *  icao (Contacts re-entry, a cross-layer round trip back to the original
   *  layer) never makes `_trackedIcao` *observably* change, so the guard never
   *  fires. Without the reset, a contact dropped inside the hysteresis band comes
   *  back as a MODEL above the ENTER ceiling, and a contact whose GLB had already
   *  failed out would never get its retries back. */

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
      return true; // untried selection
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

  /**
   * The TRACKED aircraft's own model regime — DEFAULT-ON, camera-distance driven
   * (owner directive 2026-08-19). Unlike the fleet, this does NOT consult the
   * DISPLAY-rail `models3d` toggle: the selected contact is a single model, it is
   * what the camera is pointed at, and zooming in on a target should resolve it
   * into an aircraft without the operator arming anything. The toggle keeps
   * owning the FLEET (`_modelRegimeActive`), which is the draw-call budget.
   *
   * Thresholds + hysteresis live in trackedModelRegime.js: enter at
   * TRACKED_MODEL_ENTER_ALT_M (150_000 m — the owner's playtested swap distance,
   * deliberately NEARER than the fleet's 800 km ceiling this used to inherit),
   * hand back only above TRACKED_MODEL_EXIT_ALT_M, so orbiting AT the boundary
   * cannot flap billboard↔model. See that module's header for why the tracked
   * contact now goes 3D closer in than the fleet does.
   *
   * In cockpit you are sitting 7 m behind and 2.6 m above your own aircraft's
   * origin, so its ~26 m airframe would fill the visor. First-person means your
   * own airframe is not drawn.
   */

  function _trackedModelRegimeActive() {
    if (flightState.tracking.zoomLatchIcao !== flightState.tracking.icao) {
      flightState.tracking.zoomLatchIcao = flightState.tracking.icao;
      flightState.tracking.zoomLatched = false;
    }
    // A converted TR-3B has no 3D asset — suppressing the regime keeps its
    // tracked billboard fully opaque (the colour callback reads this too), so
    // the triangle stays the visual all the way in.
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
   * Stop tracking the currently followed aircraft.
   *
   * Restores the hidden billboard, removes the tracked Entity, resets lerp
   * state, and RELEASES the camera IN PLACE — no flyTo. Deselect used to fly
   * an ~80 km pulled-back overview; the owner field-ruled that wrong
   * (2026-07-02: "it randomly zooms way up and loses my context"). The camera
   * now simply stays at its current position/orientation, immediately free to
   * orbit/zoom. Applies to every deselect path: click-empty-space, Escape,
   * aged-out plane, layer disable, and voice stopTracking.
   *
   * @param {boolean} [skipViewerUntrack=false] - ANOTHER layer just grabbed the
   *   follow-camera: tear down our own state but leave viewer.trackedEntity
   *   alone (the new owner controls it).
   * @param {object} [options] - Clear origin.
   * @param {boolean} [options.evicted=false] - The contact aged out of the feed
   *   rather than being deselected. Consumers that keep a readout on screen
   *   (the Cockpit Contact panel) hold last-known values for an eviction and
   *   only tear down on a deliberate clear.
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

    // Restore the original billboard appearance. The rotation is re-seeded from
    // the tracked entity's last rendered rotation and a rotation pass is forced
    // (_lastCamPoseSig below): the fleet billboard otherwise reappears with the
    // STALE screen rotation it had when tracking began — up to a full
    // ROTATION_REFRESH_MS of a wrong (possibly reversed) nose on release.
    if (flightState.fleetView.billboards.has(flightState.tracking.icao)) {
      const bb = flightState.fleetView.billboards.get(
        flightState.tracking.icao,
      );
      bb.show = true;
      bb.width = 20;
      bb.height = 20;
      // Ground/military-aware restore (a plane untracked while taxiing must come
      // back muted-gray at ground scale, not white at full scale).
      bb.color = parts.rendering._fleetBillboardColor(
        flightState.tracking.icao,
      );
      bb.scale = parts.rendering._fleetBillboardScale(
        flightState.tracking.icao,
        flightState.store.records.data.get(flightState.tracking.icao)?.klass,
      );
      bb.rotation = flightState.tracking.lastRotation;
    }
    flightState._lastCamPoseSig = ''; // force a fleet rotation pass on the next tick

    // Stop tracking and remove the entity. skipViewerUntrack: when ANOTHER layer just grabbed the
    // follow-camera, we tear down our own state but must NOT clear viewer.trackedEntity (the new owner
    // controls it now — clearing it would yank the camera off their plane). Releasing trackedEntity
    // does NOT move the camera: Cesium resets the lookAt transform in place, so the view stays where
    // the follow left it and the user can immediately orbit/zoom.
    if (flightState._viewer && !skipViewerUntrack) {
      flightState._viewer.trackedEntity = undefined;
    }
    if (flightState.tracking.entity) {
      flightState._viewer.entities.remove(flightState.tracking.entity);
      flightState.tracking.entity = null;
    }
    parts.rendering._releaseTrackedModel();
    _resetTrackedSelectionState(); // the zoom band + load-failure budget belong to the selection we just dropped
    flightState.tracking.icao = null;
    // R6：取消选中 → 恢复 P1-11 中性底漆策略，主动同步该机模型规格。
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
    // Invalidate the per-frame DR cache + reconciliation state so a same-frame re-track
    // cannot read the previous aircraft's cached/smoothed position.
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

  /** Multi-line tracked presentation text: "CS · FL · kts" + "Airline · Type" +
   *  "ORIG → DEST". The route line is gated by
   *  routePlausible so a wrong-leg adsbdb route is hidden, not displayed.
   *  While the plane is in its missed-poll grace (coasting on dead reckoning
   *  with sticky metadata), the first line carries a "· STALE" cue — the fleet's
   *  45%-alpha billboard fade doesn't apply to the tracked plane (its entity
   *  owns the visual), so without this the readout would present last-known
   *  velocity/altitude as live. */

  function _trackedLabelParts(icao24) {
    const info = flightState.store.records.data.get(icao24);
    if (!info)
      return { text: icao24, segments: [{ text: icao24, dim: false }] };
    // A whitespace-only callsign ("   ") is truthy, so `(info.callsign || icao24)`
    // kept it, then .trim() emptied it → the callsign slot dropped out of the
    // readout. `_contactLabel` trims FIRST, then falls through registration to
    // the ICAO hex, so a callsign-less enriched contact heads its readout with
    // the tail number rather than raw hex.
    const cs = parts.queries._contactLabel(icao24, info);
    const altFt = Math.round((info.altitude || 0) * 3.28084);
    // Flight levels are an aviation code; feet and knots read in the active
    // language ("0 фт · 1 уз").
    const quantity = (value, unit) =>
      `${formatNumber(value, { useGrouping: false })} ${unitLabel(unit)}`;
    const fl =
      altFt >= 18000 ? `FL${Math.round(altFt / 100)}` : quantity(altFt, 'ft');
    const spd = info.velocity
      ? quantity(Math.round(info.velocity * 1.944), 'kts')
      : '';
    // P2-21 口径：追踪标签的 STALE 表示"这一架自己连续丢拍/变暗"，
    // 与快照级 STALE（age > 10min）和服务端 cache stale（2min 信用策略）是
    // 三个独立语义，README「 freshness 口径」一节有对照表。
    // 2026-12-13：feed._backoff 不再直接计入——一次瞬时超时/退避会让标签闪
    // STALE，而飞机仍在按拍刷新。改由 policy.trackedLabelStaleActive 看这一架
    // 自己的缺席/变暗/接触龄（直连补数会持续刷新被跟踪目标），源级故障由
    // 状态栏负责表达。
    const staleActive = trackedLabelStaleActive({
      missing: Boolean(flightState.store.records.missingPolls.get(icao24)),
      staleVisual: flightState.store.records.isStaleVisual(icao24),
      lastContactEpochMs: info.lastContactEpochMs,
    });
    const stale = staleActive ? t('STALE') : '';
    const tokens = [cs, fl, spd, stale].filter(Boolean);
    // F4/P2-4: while coasting, the velocity token is last-known, not live —
    // mark it dim so the host paints it at reduced alpha (fleet-fade parity).
    // P0-5：每段携带其后的分隔符，使 Σ段宽 == measureText(title).width，
    // 否则分段绘制相对整行居中左偏且 token 粘连。
    const segments = tokens.map((text, i) => ({
      text: i < tokens.length - 1 ? `${text} · ` : text,
      dim: staleActive && spd !== '' && text === spd,
    }));
    const lines = [tokens.join(' · ')];
    // Converted contacts report their class as TR-3B and nothing else — the
    // operator/type identity is exactly what the Easter egg is replacing.
    const ident = isTr3b(icao24)
      ? tr3bTypeLabel(icao24)
      : [info.airline, info.typeName || info.typeCode]
          .filter(Boolean)
          .join(' · ');
    if (ident) lines.push(ident);
    if (info.route && _routeIsPlausible(icao24, info.route)) {
      lines.push(`${info.route.origin.code} → ${info.route.destination.code}`);
    }
    return { text: lines.join('\n'), segments };
  }

  function _trackedLabelText(icao24) {
    return _trackedLabelParts(icao24).text;
  }

  /** Write the explicit tracked presentation model and refresh its host entry. */

  function _updateTrackedLabelModel(icao24) {
    if (!flightState.tracking.entity || icao24 !== flightState.tracking.icao)
      return;
    const label = _trackedLabelParts(icao24);
    flightState.tracking.entity.gevLabelModel = trackedLabelModelFromText(
      label.text,
      '#39d0ff',
      { titleSegments: label.segments },
    );
    refreshTrackedReadout(flightState.tracking.entity);
    // The readout and the context slot describe the same contact — refresh them
    // together so voice never narrates a fix the card has already replaced.
    refreshTrackedSubjectContext(_contextSubjectMetadata(icao24));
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

  /**
   * Re-render one contact after its TR-3B conversion (or the active IR style)
   * changed. Converting drops any 3D model so the triangle owns the visual; the
   * billboard image, tracked entity, and tracked card are all re-derived here.
   * @param {string} icao24 - ICAO 24-bit address.
   * @returns {boolean} True when the layer owns this contact.
   */

  function _refreshTr3bContact(icao24) {
    const id = String(icao24 || '')
      .trim()
      .toLowerCase();
    if (!id) return false;
    if (isTr3b(id)) {
      // Drop the 3D handoff for this contact — the fleet tick now skips it, so
      // an already-loaded model would otherwise linger with the billboard hidden.
      if (
        flightState.fleetView.models.has(id) ||
        flightState.fleetView.modelPending.has(id)
      )
        parts.rendering._releaseModel(id);
      const bb = flightState.fleetView.billboards.get(id);
      if (bb && id !== flightState.tracking.icao) bb.show = true; // horizon cull re-asserts next tick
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

  /** Plausibility check anchored to the plane's billboard position (coarse is
   *  fine here — this gates a LABEL, and it must not touch the tracked frame
   *  cache). Missing data → true (never hide what we can't judge). */

  function _routeIsPlausible(icao24, route) {
    const info = flightState.store.records.data.get(icao24);
    const bb = flightState.fleetView.billboards.get(icao24);
    if (!info || !bb || !bb.position) return true;
    const carto = Cesium.Cartographic.fromCartesian(
      bb.position,
      Cesium.Ellipsoid.WGS84,
      flightState._scratchCarto,
    );
    if (!carto) return true;
    return routePlausible({
      latDeg: Cesium.Math.toDegrees(carto.latitude),
      lonDeg: Cesium.Math.toDegrees(carto.longitude),
      altitudeM: info.altitude ?? null,
      verticalRateMps: info.verticalRate ?? null,
      origin: route.origin,
      destination: route.destination,
    });
  }

  /**
   * Begin tracking a specific aircraft by ICAO24 address.
   *
   * Clears any existing tracked flight, hides its billboard, and creates a
   * new Entity with:
   *  - A CallbackProperty position driven by dead-reckoning (_deadReckon).
   *  - A CallbackProperty alignedAxis set to the surface normal at the
   *    dead-reckoned position (keeps the icon tangent to the earth).
   *  - A CallbackProperty rotation from the aircraft's true_track heading.
   *  - An explicit host presentation model with callsign, flight level, speed,
   *    identity, and plausible route text.
   *
   * The viewer's trackedEntity is set to this entity so the camera follows it.
   *
   * @param {string} icao24 - ICAO 24-bit transponder address to track.
   */

  function _trackFlight(icao24, { origin = 'programmatic' } = {}) {
    _clearTracking(false, { origin }); // switching planes — the new follow-camera takes over

    const bb = flightState.fleetView.billboards.get(icao24);
    const info = flightState.store.records.data.get(icao24);
    if (!bb || !info) return;

    flightState.tracking.icao = icao24;
    _resetTrackedSelectionState(); // fresh selection: enter at the ENTER ceiling, full load-retry budget
    flightState._cachedDRFrame = -1;
    flightState.tracking.lastRotation = bb.rotation || 0;
    // Drop any fleet 3D model for this aircraft — the tracked entity now owns its visual (its
    // own billboard + model graphic), and the fleet tick skips the tracked icao, so a leftover
    // fleet model would be orphaned + double-rendered.
    parts.rendering._releaseModel(icao24);
    // R6：选中态旁路规格立即生效——主动丢弃旧规格加载/在途模型，
    // 不等下一次轮询；tracked 模型本 tick 以选中规格重建。
    parts.rendering.refreshModelSpec(icao24);

    // Hide the billboard — the tracked entity replaces it visually
    bb.show = false;

    // Helper: smoothed, per-frame-cached tracked position (see _trackedDisplayPosition —
    // one computation shared by the position/alignedAxis/rotation/trail-head callbacks,
    // with discontinuity reconciliation). Falls back to the last billboard position when
    // the aircraft has no fix.
    const getTrackedPosition = () =>
      parts.motion._trackedDisplayPosition(icao24) || bb.position;

    // Dead-reckoning position property — smooth continuous motion between API updates.
    const positionProperty = new Cesium.CallbackProperty(() => {
      return getTrackedPosition();
    }, false);

    // Create tracked entity: a 2D billboard when zoomed out, a 3D model when zoomed in past the
    // TRACKED altitude ceiling. That handoff is DEFAULT behaviour — it does NOT wait on the
    // DISPLAY-rail 3D toggle, which arms the FLEET. The plane the user zooms into always
    // resolves into an aircraft.
    //
    // The billboard stays SHOWN at all times and is hidden by going TRANSPARENT (alpha 0), not by
    // show=false. This is deliberate: viewer.trackedEntity derives the follow-camera framing from
    // the entity's bounding sphere, and a 3D model graphic reports a PENDING sphere until its glTF
    // finishes loading. If we hid the billboard outright, tracking a plane while already zoomed in
    // would stall the centering until the model loaded. A shown-but-transparent billboard always
    // supplies a ready sphere, so framing is instant; we only drop its alpha once the model GLB is
    // preloaded (_planeModelLoaded), so there's neither a billboard+model double-image nor a gap.
    // The tracked entity is a PURE BILLBOARD — no label or model graphic. The 3D model for the
    // tracked plane is a standalone primitive driven by _updateTrackedModel(); keeping it off the
    // entity is what makes the follow-camera's bounding sphere always ready (see _trackedModel).
    // Keep Cesium's generated entity ID: re-init without destroy can temporarily
    // overlap collections, and an explicit ICAO ID would throw on that duplicate.
    flightState.tracking.entity = flightState._viewer.entities.add({
      position: positionProperty,
      // Force Cesium's built-in EntityView and our close-range camera guard to
      // use the same local frame. AUTO can select a velocity frame while the
      // model matrix uses aircraft orientation; alternating between those
      // frames makes the target oscillate forward/back on screen.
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
        // R7：追踪机与机队同尺寸；青色 + 描边感由颜色承担，不再放大一档。
        scale: 1,
        // Solid cyan when the billboard is the visual (zoomed out, 3D off, or model still loading);
        // transparent once the STANDALONE tracked model is actually up (ready + shown).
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
        // The tracked target must never vanish into tile geometry — tracking a
        // taxiing plane at street level would otherwise bury the cyan icon inside
        // the runway skin exactly like the fleet ground icons (_groundDepthDistance);
        // its shared-host tracked card is top-composited separately.
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
        // Screen-projected rotation, evaluated per frame: exact in tracked-orbit
        // mode where camera.heading lives in the entity's reference frame.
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

    // A billboard has a ~zero bounding sphere, so Cesium's default follow distance is
    // far too tight (the user had to scroll out to read the plane). Give the entity the
    // official EntityView viewFrom — a fixed 280 m behind/above offset — so selection
    // auto-zooms to a readable whole-aircraft frame. The tracked camera's 1 m floor
    // then lets the mouse wheel pull in to a close-up without losing the airframe.
    // (ENU: east=+X, north=+Y, up=+Z.)
    flightState.tracking.entity.viewFrom = trackedSelectionViewFrom();

    // Cancel any in-progress camera flight first — otherwise Cesium won't apply the
    // tracked entity's viewFrom on the first frame, so voice-initiated tracking (which
    // often fires mid-fly_to_location) would follow the plane WITHOUT centering/framing it
    // the way a click (idle camera) does.
    // Expose the camera's already-settled position to cross-module HUD consumers (the tracked-target
    // readout) so they draw at the SAME spot the camera framed, without recomputing the dead-reckon in
    // postRender (which would jitter the label against the now-stable plane).
    flightState.tracking.entity.gevDisplayPosition =
      parts.motion._trackedDisplayCached;
    // Separate accessor on purpose: `gevDisplayPosition` carries the follow-camera
    // anti-jitter contract and must keep returning the cached DR position. Presentation
    // that should weld to the AIRCRAFT YOU SEE reads `gevVisualPosition` instead.
    flightState.tracking.entity.gevVisualPosition =
      parts.motion._trackedVisualCached;
    flightState._viewer.camera.cancelFlight();
    // Camera follows the tracked entity
    flightState._viewer.trackedEntity = flightState.tracking.entity;
    // Publish AFTER the follow camera is attached: the readout bridge keys its
    // active entity off `viewer.trackedEntity`, so refreshing before the
    // assignment was a no-op that only worked through the change listener.
    refreshTrackedReadout(flightState.tracking.entity);
    flightState.tracking.cameraFrameStop =
      applyTrackedCameraFrame(
        flightState._viewer,
        flightState.tracking.entity,
        flightState.tracking.entity.viewFrom,
      ) || null;

    // Track-history trail (PRD F1): seed from local history + async backfill.
    // Ground traffic draws NO trail (a taxi path is noise, not a track) — if the
    // plane takes off while tracked, the on_ground→false transition in update()
    // starts one.
    parts.enrichment._requestTypeEnrichment(icao24, true); // tracked plane — front of the enrichment queue
    parts.enrichment._requestRouteEnrichment(icao24);
    // Round 2 (owner): grounded contacts get trails too — a landed-but-taxiing
    // aircraft's history is retrievable on select. Grounded flights positions
    // are already surface-clamped (the surfaceM chain), so seeds/appends drape.
    _startTrail(icao24);

    _publishTrackedSelection(icao24, origin);

    console.log(
      `[Data:Flights] Tracking ${parts.queries._contactLabel(icao24, info)} (${icao24})`,
    );
  }

  /**
   * Global keydown handler — Escape deselects the tracked flight.
   *
   * R1：键盘 Esc 归「当前最上层」所有。搜索框/下拉/可编辑元素先消费的事件
   * （preventDefault 或已阻止冒泡）不得再取消航班跟踪；否则在输入框里按 Esc
   * 会连带清空选中目标（桌面与手机均可复现）。
   * @param {KeyboardEvent} e
   */

  function _onKeyDown(e) {
    if (e.key !== 'Escape') return;
    // 被上层浮层消费过的 Esc 不再向下穿透。
    if (e.defaultPrevented) return;
    // 焦点在编辑类控件里时，Esc 只属于该控件（关闭建议、清空输入等）。
    const target = e.target;
    const editable = target?.closest?.(
      'input, select, textarea, [contenteditable=""], [contenteditable="true"]',
    );
    if (editable) return;
    if (!flightState.tracking.icao) return;
    _cancelPendingTrackingRestore();
    _clearTracking(false, { origin: 'user' });
  }

  /**
   * Install a LEFT_CLICK handler on the scene canvas for flight selection.
   *
   * Picking logic checks both `picked.primitive` and `picked.id` because
   * different CesiumJS versions surface BillboardCollection hits differently.
   * Also registers a global keydown listener for the Escape key.
   *
   * Idempotent — returns immediately if a handler is already installed.
   *
   * @param {Cesium.Viewer} viewer
   */

  function _installClickHandler(viewer) {
    if (flightState._clickHandler) return; // already installed

    // Cross-layer untrack: if ANOTHER layer (vessels, satellites, …) grabs the follow-camera, drop our
    // tracking so its model/entity/update-loop don't orphan — without touching viewer.trackedEntity
    // (the new owner controls it). Guarded so the intermediate untrack→retrack of OUR OWN switch
    // (viewer.trackedEntity briefly undefined) doesn't self-clear.
    if (!flightState.tracking.entityChangedRemove) {
      flightState.tracking.entityChangedRemove =
        viewer.trackedEntityChanged.addEventListener(() => {
          if (
            flightState.tracking.icao &&
            flightState._viewer &&
            flightState._viewer.trackedEntity &&
            flightState._viewer.trackedEntity !== flightState.tracking.entity &&
            flightState.tracking.scrub?.active !== true
          ) {
            _clearTracking(true, {
              origin:
                flightState._viewer.trackedEntity?.gevSelectionOrigin ||
                'programmatic',
            });
          }
        });
    }

    flightState._clickHandler = new Cesium.ScreenSpaceEventHandler(
      viewer.scene.canvas,
    );
    trail.scrub.attachInput();
    bindTrackingClickGesture(flightState._clickHandler, (click, gesture) => {
      // Camera drags never select or deselect, even if they finish over a plane.
      // Duration alone is allowed through so a stationary long press can still
      // select/switch contacts; the destructive empty-space branch below applies
      // the full travel + duration click classifier.
      if (!isTrackingSelectionGesture(gesture)) return;
      // Cockpit mode owns the camera and keeps the current aircraft as its
      // first-person reference. A globe click must not fall through to the
      // normal empty-space deselection path; cockpit has explicit exit controls.
      if (document.body.classList.contains('cockpit-mode')) return;
      // Trail scrub owns its own pointer gestures; a click that enters,
      // drags, or exits the trail must never fall through to selection or
      // empty-space deselection.
      if (
        typeof flightState.tracking.scrub?.consumeClick === 'function' &&
        flightState.tracking.scrub.consumeClick()
      )
        return;
      const picked = pickContact
        ? pickContact(viewer.scene, click.position)
        : viewer.scene.pick(click.position);

      if (picked) {
        // Clicking the tracked entity itself — ignore (don't deselect)
        if (picked.id === flightState.tracking.entity) return;

        // Clicking the plane we're ALREADY tracking (its standalone 3D model or
        // any pick carrying its icao) — same no-op as the 2D tracked-entity click
        // above. H1: the model used to have no pick id, so this fell through to
        // "empty space" and deselected the very plane being tracked.
        if (flightState.tracking.icao) {
          const rawPick =
            typeof picked.id === 'string' ? picked.id : picked.primitive?.id;
          if (
            picked.primitive === flightState.tracking.model ||
            rawPick === flightState.tracking.icao
          )
            return;
        }

        // For BillboardCollection picks, the billboard may be at picked.primitive or picked.id
        const billboard = picked.primitive;
        if (
          billboard &&
          billboard.id &&
          flightState.fleetView.billboards.has(billboard.id)
        ) {
          _cancelPendingTrackingRestore();
          _trackFlight(billboard.id, { origin: 'user' });
          return;
        }
        // Some CesiumJS versions surface the id as a string on picked.id instead
        if (
          picked.id &&
          typeof picked.id === 'string' &&
          flightState.fleetView.billboards.has(picked.id)
        ) {
          _cancelPendingTrackingRestore();
          _trackFlight(picked.id, { origin: 'user' });
          return;
        }
      }

      // A pick that belongs to a sibling layer (satellite,
      // vessel, station, CCTV camera…) is not "empty space" — leave tracking
      // alone and let that layer handle it. resolvePickId String()-coerces the
      // heterogeneous pick ids (numeric NORAD ids, AIS record objects) so the
      // registry predicates can recognize them (H2).
      if (picked) {
        const pickedId = resolvePickId(picked);
        if (pickedId && isOwnedByOtherLayer('flights', pickedId)) return;
      }

      // Clicked empty space — deselect only for a clean, short click. A slow
      // stationary press may select above, but cannot release existing tracking.
      if (!isTrackingClickGesture(gesture)) return;
      if (flightState.tracking.icao) {
        _cancelPendingTrackingRestore();
        _clearTracking(false, { origin: 'user' });
      }
    });

    document.addEventListener('keydown', _onKeyDown);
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
