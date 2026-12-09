/**
 * @module worldOverlay/lifecycle
 * @description Singleton host initialization and teardown for the shared
 * world-overlay renderer. Extracted mechanically from worldOverlay.js.
 */

import * as Cesium from 'cesium';
import { state } from './state.js';
import { ensureOverlayDom, invalidateHost } from './host.js';
import { updateEntryDiagnostics } from './cohorts.js';
import { installUiOccluderObservers } from './occluders.js';
import { drawWorldOverlay, getWorldOverlayDiagnostics } from './paint.js';
import { presentActions } from './accessible.js';
import { destroyWorldOverlayDraw } from '../worldOverlayDraw.js';

function createDevFacade() {
  if (typeof window === 'undefined' || import.meta.env?.DEV !== true) return;
  window.__gevWorldOverlay = { getDiagnostics: getWorldOverlayDiagnostics };
}

/**
 * Initialize the singleton host. Repeated calls for the same viewer are no-op.
 * @param {Cesium.Viewer} viewer
 */
export function initWorldOverlay(viewer) {
  if (!viewer?.scene?.postRender?.addEventListener) {
    throw new TypeError(
      'initWorldOverlay requires a Cesium viewer with scene.postRender',
    );
  }
  if (state._viewer === viewer && state._canvas && state._removePostRender)
    return;
  if (state._viewer) destroyWorldOverlay();
  state._destroyed = false;
  state._viewer = viewer;
  ensureOverlayDom();
  state._occluder = new Cesium.EllipsoidalOccluder(
    Cesium.Ellipsoid.WGS84,
    viewer.camera?.positionWC || new Cesium.Cartesian3(),
  );
  state._cockpitActive = !!document.body?.classList?.contains('cockpit-mode');
  state._cockpitModeHandler = (event) => {
    state._cockpitActive = event?.detail?.active === true;
    invalidateHost();
  };
  window.addEventListener(
    'gev:cockpit-mode-changed',
    state._cockpitModeHandler,
  );
  state._removePostRender =
    viewer.scene.postRender.addEventListener(drawWorldOverlay);
  if (viewer.camera?.moveEnd?.addEventListener) {
    state._removeMoveEnd = viewer.camera.moveEnd.addEventListener(() =>
      invalidateHost(),
    );
  }
  installUiOccluderObservers();
  // The backing store and the occluder inventory are both deferred to the
  // first frame with real paint work: a dormant host must not hold a
  // full-viewport canvas (~19 MB at DPR 2) or scan the UI for exclusions.
  state._resizeDirty = true;
  state._occludersDirty = true;
  state._occludersForceRefresh = true;
  state._solveDirty = true;
  state._canvasNeedsClear = true;
  updateEntryDiagnostics();
  createDevFacade();
}

/** Remove all listeners, observers, entries, diagnostics, and overlay DOM. */
export function destroyWorldOverlay() {
  if (state._sonarRenderTimer !== null) clearTimeout(state._sonarRenderTimer);
  state._sonarRenderTimer = null;
  // A-4: destroy is unconditional. Whether or not a host was ever attached,
  // every pooled buffer below is released and the post-destroy guard is armed,
  // so a stray destroy can never leave pre-init buffering half-alive. A later
  // `initWorldOverlay` clears the guard and starts a fresh host.
  state._removePostRender?.();
  state._removePostRender = null;
  state._removeMoveEnd?.();
  state._removeMoveEnd = null;
  if (state._cockpitModeHandler && typeof window !== 'undefined') {
    window.removeEventListener(
      'gev:cockpit-mode-changed',
      state._cockpitModeHandler,
    );
  }
  state._cockpitModeHandler = null;
  if (state._windowResizeHandler && typeof window !== 'undefined') {
    window.removeEventListener('resize', state._windowResizeHandler);
  }
  state._windowResizeHandler = null;
  state._resizeObserver?.disconnect?.();
  state._resizeObserver = null;
  state._observedOccluderElements = new WeakSet();
  state._mutationObserver?.disconnect?.();
  state._mutationObserver = null;
  destroyWorldOverlayDraw();
  if (state._occluderRefreshTimer != null)
    clearTimeout(state._occluderRefreshTimer);
  state._occluderRefreshTimer = null;
  state._root?.remove?.();
  if (
    typeof window !== 'undefined' &&
    window.__gevWorldOverlay?.getDiagnostics === getWorldOverlayDiagnostics
  ) {
    delete window.__gevWorldOverlay;
  }
  state._sources.clear();
  state._sourceList.length = 0;
  state._domains.clear();
  state._domainList.length = 0;
  state._records.clear();
  for (let i = 0; i < state._paintItemPool.length; i++) {
    const item = state._paintItemPool[i];
    item.record = null;
    item.placement = null;
  }
  for (let i = 0; i < state._paintRectPool.length; i++) {
    state._paintRectPool[i].entry = null;
  }
  state._paintQueue.length = 0;
  state._paintItemPool.length = 0;
  state._paintRectPool.length = 0;
  state._hitRects.length = 0;
  state._accessibleActivatorByKey.clear();
  state._accessibilitySignature = '';
  state._paintRectByKey.clear();
  state._paintCount = 0;
  state._paintRectCount = 0;
  state._hitRectCount = 0;
  state._uiOcclusionRects.length = 0;
  state._uiOcclusionRectPool.length = 0;
  state._destroyed = true;
  state._viewer = null;
  state._root = null;
  state._canvas = null;
  state._ctx = null;
  if (state._actions) presentActions(null);
  state._occluder = null;
  state._occluderCameraX = Number.NaN;
  state._occluderCameraY = Number.NaN;
  state._occluderCameraZ = Number.NaN;
  state._keyhole = null;
  state._keyholeWidth = -1;
  state._keyholeHeight = -1;
  state._keyholeFadeRatio = Number.NaN;
  state._keyholeOutsideOpacity = Number.NaN;
  state._keyholeFadeTuning = null;
  state._keyholeTuningDirty = true;
  state._cockpitActive = false;
  state._resizeDirty = true;
  state._occludersDirty = true;
  state._occludersForceRefresh = false;
  state._solveDirty = true;
  state._canvasNeedsClear = true;
  state._occludersUpdatedAt = Number.NEGATIVE_INFINITY;
  state._canvasWidth = 0;
  state._canvasHeight = 0;
  state._viewport.width = 0;
  state._viewport.height = 0;
  state._canvasDpr = 1;
  for (let i = 0; i < state._paintedSourceKeys.length; i++) {
    delete state._paintedBySource[state._paintedSourceKeys[i]];
  }
  state._paintedSourceKeys.length = 0;
  Object.assign(state._diagnostics, {
    sourceCount: 0,
    entryCount: 0,
    candidateCount: 0,
    projectedCount: 0,
    selectedCount: 0,
    fadingCount: 0,
    paintedCount: 0,
    hitRectCount: 0,
    projectionMs: 0,
    solveMs: 0,
    paintMs: 0,
    solveRevision: 0,
    paintItemPoolSize: 0,
    paintRectPoolSize: 0,
    candidateIndexSize: 0,
    entriesBySource: {},
    paintedBySource: state._paintedBySource,
  });
}
