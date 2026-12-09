/**
 * @module worldOverlay/state
 * @description Central mutable state container for the world-overlay host.
 * Every piece of host state that used to be a module-level `let`/`const` in
 * worldOverlay.js lives here, so the extracted submodules share one object
 * instead of scattering singletons. Field names keep their historical
 * underscore prefix to make the mechanical extraction auditable.
 */

import * as Cesium from 'cesium';

const _paintedBySource = Object.create(null);

export const state = {
  /** @type {Cesium.Viewer|null} */
  _viewer: null,
  /** @type {HTMLElement|null} */
  _root: null,
  /** @type {HTMLCanvasElement|null} */
  _canvas: null,
  /** @type {CanvasRenderingContext2D|null} */
  _ctx: null,
  /**
   * The focusable mirror of painted actionable cards, as its view renders it:
   * `{owner, items, status, announced}`, or null without a host. `announced`
   * counts accepted focuses, so a repeated announcement is spoken again.
   * Subscribers (the application shell, which publishes it to a store) receive
   * every change; the module itself needs no Vue, for the portable transit
   * entry.
   * @type {?{owner: object, items: object[], status: string, announced: number}}
   */
  _actions: null,
  _actionsListeners: new Set(),
  _accessibilitySignature: '',
  _accessibleActivatorByKey: new Map(),
  /** @type {Function|null} */
  _removePostRender: null,
  /** @type {Function|null} */
  _removeMoveEnd: null,
  _resizeObserver: null,
  _mutationObserver: null,
  _observedOccluderElements: new WeakSet(),
  _occluderRefreshTimer: null,
  _sonarRenderTimer: null,
  _cockpitModeHandler: null,
  _windowResizeHandler: null,
  _cockpitActive: false,
  /**
   * Armed unconditionally by `destroyWorldOverlay` (with or without a host)
   * and cleared by `initWorldOverlay`. A destroyed host must not be
   * resurrected by a late source callback, so every mutating export
   * short-circuits while this is true.
   */
  _destroyed: false,
  _resizeDirty: true,
  _occludersDirty: true,
  // C-7: set by DOM/layout invalidations so the next frame recomputes the
  // exclusion inventory immediately instead of waiting out the refresh floor.
  _occludersForceRefresh: false,
  _solveDirty: true,
  _canvasNeedsClear: true,
  _occludersUpdatedAt: Number.NEGATIVE_INFINITY,
  _canvasWidth: 0,
  _canvasHeight: 0,
  _canvasDpr: 1,
  /**
   * Monotonic per-frame identity. Pooled candidate/rectangle records carry the
   * stamp of the frame that last published them, which replaces the per-frame
   * `Map.clear()` + refill cycle that reallocated a hash table every frame.
   */
  _frameStamp: 0,

  /** @type {Map<string, object>} */
  _sources: new Map(),
  /** @type {Array<object>} Append-only iteration order for `_sources`. */
  _sourceList: [],
  /** @type {Map<string, object>} */
  _domains: new Map(),
  /** @type {Array<object>} Append-only iteration order for `_domains`. */
  _domainList: [],
  /** @type {Map<string, object>} */
  _records: new Map(),
  _scratchViewProjection: new Cesium.Matrix4(),
  _viewProjectionScalars: {},
  _viewport: { width: 0, height: 0 },
  _occluder: null,
  _occluderCameraX: Number.NaN,
  _occluderCameraY: Number.NaN,
  _occluderCameraZ: Number.NaN,
  /** Cached keyhole geometry, versioned by both its box and shared tuning. */
  _keyhole: null,
  _keyholeWidth: -1,
  _keyholeHeight: -1,
  _keyholeFadeRatio: Number.NaN,
  _keyholeOutsideOpacity: Number.NaN,
  // C-10: cached frozen snapshot of the shared keyhole fade tuning. The
  // upstream setter (`setKeyholeFadeTuning`) has zero callers today, so the
  // values are effectively constants; the cache is invalidated on every host
  // mutation (`invalidateHost`), canvas resize, and lifecycle transition, so a
  // future tuning change is picked up without a per-frame allocation.
  _keyholeFadeTuning: null,
  _keyholeTuningDirty: true,

  _uiOcclusionRects: [],
  _uiOcclusionRectPool: [],
  _paintQueue: [],
  _paintItemPool: [],
  _paintRectPool: [],
  _paintRectByKey: new Map(),
  _hitRects: [],
  _paintedBySource,
  _paintedSourceKeys: [],
  // Live lengths of the pooled frame buffers. Pool arrays are never truncated
  // per frame, so their backing stores survive instead of being re-grown.
  _paintCount: 0,
  _paintRectCount: 0,
  _hitRectCount: 0,

  _diagnostics: {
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
    paintedBySource: _paintedBySource,
  },
};
