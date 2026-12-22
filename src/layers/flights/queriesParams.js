/**
 * Query methods — params/config surface. Part of queriesMethods split (R27);
 * shared deps come from createQueryMethods().
 */
import { isExplicitLayerStateOrigin } from '../../state/layerState.js';

export function createQueryParamsMethods({
  flightState,
  parts,
  _normalizeTrackedIcao,
}) {
  return {
    /**
     * Live layer params.
     * `models3d` toggles 3D glTF model rendering for the FLEET (altitude-gated): when on,
     * surrounding aircraft become 3D models once the camera is zoomed in past MODEL_ALT_CEIL_M.
     * The TRACKED contact is NOT gated by this — it takes its 3D model by camera distance
     * regardless (see `_trackedModelRegimeActive` / trackedModelRegime.js).
     * `models3dMode` is 'proximity' (nearest MODEL_MAX in view) or 'all' (every in-view plane).
     * @param {{models3d?: boolean, models3dMode?: 'proximity'|'all', selectedFlightsTrackingId?: string|null}} params
     */
    setParams(params = {}, { origin = 'programmatic' } = {}) {
      if (
        isExplicitLayerStateOrigin(origin) &&
        !Object.hasOwn(params, 'selectedFlightsTrackingId')
      ) {
        parts.tracking._cancelPendingTrackingRestore();
      }
      if (
        typeof params.models3d === 'boolean' &&
        params.models3d !== flightState.fleetView.models3dEnabled
      ) {
        flightState.fleetView.models3dEnabled = params.models3d;
        if (!flightState.fleetView.models3dEnabled) {
          parts.rendering._releaseModels();
          parts.tracking._syncTracked2dRotation();
          // Restore fleet billboards (the horizon-cull pass re-asserts next tick), but NEVER the
          // tracked plane's own fleet billboard — its tracked entity is the visual, so re-showing it
          // here would double-image the tracked plane when 3D is turned off mid-track.
          if (flightState.fleetView.billboardCollection)
            for (const [icao, bb] of flightState.fleetView.billboards) {
              if (icao !== flightState.tracking.icao) bb.show = true;
            }
        }
      }
      if (
        (params.models3dMode === 'proximity' ||
          params.models3dMode === 'all') &&
        params.models3dMode !== flightState.fleetView.models3dMode
      ) {
        // The next fleet tick re-derives the eligible set under the new cap and releases the overflow.
        flightState.fleetView.models3dMode = params.models3dMode;
        if (flightState._cockpitContactMode) {
          parts.tracking._refreshCockpitNearContacts();
          flightState._lastFleetTickMs = 0;
        }
      }
      if (
        typeof params.irBoost === 'boolean' &&
        params.irBoost !== flightState._irBoost
      ) {
        flightState._irBoost = params.irBoost;
        parts.rendering._reloadModelsForIrBoost();
        // Sprites don't reload with the models — swap the TR-3B glyph between its
        // cold and thermal-reactive variants directly. Bounded by the operator's
        // own conversions, so this never touches the ordinary fleet.
        parts.tracking._refreshTr3bForStyle();
      }
      if (Object.hasOwn(params, 'selectedFlightsTrackingId')) {
        const requested = _normalizeTrackedIcao(
          params.selectedFlightsTrackingId,
        );
        if (requested === flightState.tracking.icao) {
          flightState.tracking.pendingRestore = null;
        } else if (requested === null) {
          parts.tracking._cancelPendingTrackingRestore();
          if (flightState.tracking.icao)
            parts.tracking._clearTracking(false, { origin });
        } else {
          const generation = ++flightState.tracking.intentGeneration;
          flightState.tracking.pendingRestore = {
            id: requested,
            generation,
            origin,
          };
          if (flightState.tracking.icao)
            parts.tracking._clearTracking(false, { origin });
          parts.tracking._applyPendingTrackingRestore();
        }
      }
      return true;
    },

    getParams() {
      return {
        models3d: flightState.fleetView.models3dEnabled,
        models3dMode: flightState.fleetView.models3dMode,
        irBoost: flightState._irBoost,
        selectedFlightsTrackingId: flightState.tracking.icao,
      };
    },

    /**
     * Re-render a contact whose TR-3B conversion just flipped (Easter egg).
     * Callers own the registry write; this only re-derives what renders.
     * @param {string} icao24 - ICAO 24-bit address.
     * @returns {boolean} True when this layer owns the contact.
     */
    refreshTr3b(icao24) {
      return parts.tracking._refreshTr3bContact(icao24);
    },
  };
}
