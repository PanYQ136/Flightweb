/**
 * Cockpit 近/远距接触显示模式切换（不触碰 3D 模型实例）。
 * 单向依赖 Cesium 与 view/cockpitAirLod.js，无 DOM 副作用，不回引 tracking.js。
 */
import * as Cesium from 'cesium';
import { nextCockpitNearContacts } from '../../view/cockpitAirLod.js';

export function createTrackingCockpit({ flightState, parts }) {
  /**
   * Refresh the Cockpit AIR near/far band without consulting model state.
   * Near contacts keep their 2D aircraft silhouette when 3D is off, loading, or
   * capped; only a ready admitted model may take that silhouette over later.
   */
  function _refreshCockpitNearContacts({ applyPresentation = true } = {}) {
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
    if (!applyPresentation) return;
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
    if (next) _refreshCockpitNearContacts({ applyPresentation: false });
    else flightState._cockpitNearContacts = new Set();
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

  return {
    _refreshCockpitNearContacts,
    _setCockpitContactMode,
    _applyCockpitState,
  };
}
