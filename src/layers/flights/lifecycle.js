import * as Cesium from 'cesium';
import {
  probeLiveryAssets,
  setLiveryAssetsAbsent,
} from '../../data/liveryRegistry.js';
import { PLANE_MODEL_URL } from './policy.js';

export function createLifecycle({
  flightState,
  services,
  parts,
  layer,
  resolveAsset,
}) {
  const { clearFocusTarget } = services.presentation.focus;
  const {
    registerSpriteCollection,
    unregisterSpriteCollection,
    restoreSpriteOrder,
    restoreSpriteOrderOnEnable,
  } = services.presentation.sprites;
  const { holdContinuousRender, releaseContinuousRender } = services.render;
  const { ensureGeoidReady } = services.terrain.geoid;
  const { registerPickOwner, unregisterPickOwner } = services.picking;

  /** Warm attempts per lifetime: 1 initial call + 3 retries (GEOID_WARM_ATTEMPTS). */
  const GEOID_WARM_ATTEMPTS = 4;
  /** Linear backoff between geoid warm retries (attempt n waits n × this). */
  const GEOID_RETRY_STEP_MS = 4000;

  /**
   * Warm the EGM96 grid, retrying failed loads instead of silently staying
   * un-corrected for the session. `ensureGeoidReady()` drops its rejected
   * promise on failure (geoid.js), so every retry here re-imports for real
   * rather than re-awaiting a cached rejection.
   * @param {AbortController} lifetime - Layer lifetime; aborts stop the retries.
   * @param {number} [attemptsLeft] - Remaining retries after this one.
   * @returns {void}
   */
  function _warmGeoid(lifetime, attemptsLeft = GEOID_WARM_ATTEMPTS - 1) {
    ensureGeoidReady()
      .then(() => {
        if (!lifetime.signal.aborted)
          flightState.store.records.geoidReady = true;
      })
      .catch((error) => {
        if (lifetime.signal.aborted) return;
        if (attemptsLeft <= 0) {
          console.warn(
            '[Data:Flights] Geoid grid unavailable; baro heights stay ellipsoidal',
            error,
          );
          return;
        }
        const delay =
          GEOID_RETRY_STEP_MS * (GEOID_WARM_ATTEMPTS - 1 - attemptsLeft + 1);
        setTimeout(() => {
          if (lifetime.signal.aborted || flightState.store.records.geoidReady)
            return;
          _warmGeoid(lifetime, attemptsLeft - 1);
        }, delay);
      });
  }

  const methods = {
    /** Configure the source before initialization; an active layer keeps its owner. */
    setSource(source) {
      if (flightState._viewer)
        throw new Error('Configure the source before layer initialization');
      if (typeof source?.getSnapshot !== 'function')
        throw new TypeError('A snapshot source is required');
      // P2-12：destroy 后 lifetime 已 abort 的窗口在 setSource 就重建，
      // 不再依赖 init 才恢复，避免 await lifetime.signal 的逻辑被静默跳过。
      if (flightState.lifetime.signal.aborted)
        flightState.lifetime = new AbortController();
      flightState.store.feed._source = source;
      flightState.store.feed._lastSource =
        source.label || flightState.store.feed._lastSource;
      this.source = flightState.store.feed._lastSource;
    },

    /**
     * Initialize the flights layer.
     * Creates the BillboardCollection, resets all state, and installs the
     * click-to-track handler on the scene canvas.
     * @param {Cesium.Viewer} viewer - The CesiumJS viewer instance.
     */
    init(viewer) {
      // P1-8：init 幂等。已完整初始化 → no-op；中途抛错留下的半初始化
      // （_viewer 已赋值但集合缺失）→ 拆残留后重建，不再永久 "already initialized"。
      if (flightState._viewer) {
        if (flightState.fleetView.billboardCollection) return;
        try {
          if (flightState.fleetView.billboardCollection)
            flightState._viewer.scene.primitives.remove(
              flightState.fleetView.billboardCollection,
            );
          if (flightState.fleetView.modelCollection)
            flightState._viewer.scene.primitives.remove(
              flightState.fleetView.modelCollection,
            );
          if (flightState.fleetView.clusterCollection)
            flightState._viewer.scene.primitives.remove(
              flightState.fleetView.clusterCollection,
            );
        } catch {
          /* 残留清理失败不阻塞重建 */
        }
        flightState.fleetView.billboardCollection = null;
        flightState.fleetView.modelCollection = null;
        flightState.fleetView.clusterCollection = null;
        flightState._viewer = null;
      }
      if (typeof flightState.store.feed._source?.getSnapshot !== 'function')
        throw new TypeError('A snapshot source is required');
      if (flightState.lifetime.signal.aborted)
        flightState.lifetime = new AbortController();
      clearFocusTarget('flights');
      flightState._focusEvidenceIds.clear();
      flightState._viewer = viewer;
      flightState.fleetView.billboardCollection =
        new Cesium.BillboardCollection();
      viewer.scene.primitives.add(flightState.fleetView.billboardCollection);
      flightState.fleetView.clusterCollection =
        new Cesium.BillboardCollection();
      viewer.scene.primitives.add(flightState.fleetView.clusterCollection);
      registerSpriteCollection(
        'flights',
        flightState.fleetView.billboardCollection,
      );
      flightState.fleetView.modelCollection = new Cesium.PrimitiveCollection();
      viewer.scene.primitives.add(flightState.fleetView.modelCollection);
      // Warm the glTF cache so the tracked plane's model instantiates instantly when first needed
      // (keeps the retained instance referenced; never rendered). Captured against this epoch so a
      // destroy/re-init mid-load doesn't flip the flag for a torn-down lifecycle.
      if (!flightState.fleetView.preloadModel) {
        const epoch = flightState.fleetView.modelEpoch;
        Cesium.Model.fromGltfAsync({
          url: resolveAsset(PLANE_MODEL_URL),
          // P2：同步解析会在 init 阶段占住主线程、推迟首帧；异步交给 worker，
          // 预热目的（把 GLB 放进缓存）不变。
          asynchronous: true,
        })
          .then((m) => {
            if (epoch === flightState.fleetView.modelEpoch) {
              flightState.fleetView.preloadModel = m;
              flightState.fleetView.planeModelLoaded = true;
            } else {
              try {
                m.destroy();
              } catch {
                /* gone */
              }
            }
          })
          .catch(() => {
            /* tracked plane just stays a billboard a beat longer */
          });
      }
      flightState.fleetView.billboards = new Map();
      flightState.fleetView.modelFailures.clear();
      flightState.fleetView.cullPositions.clear();
      flightState.fleetView.detectionObjects = new Map();
      // Fresh-clone guard: ONE probe decides whether this host has livery art at
      // all, so a code-only clone never emits a 404 per (family, airline) it asks
      // for. Advisory and unawaited — per-URL demotion still covers anything the
      // probe cannot see (a 200 here but a missing family file there).
      if (!flightState.fleetView.liveryProbeStarted) {
        flightState.fleetView.liveryProbeStarted = true;
        probeLiveryAssets({
          resolveUrl: resolveAsset,
          signal: flightState.lifetime.signal,
        })
          .then((absent) => {
            if (absent)
              console.warn(
                '[Data:Flights] livery art absent on this host — base paint only',
              );
          })
          .catch(() => {
            /* probe is advisory */
          });
      }
      flightState.store.clearRecords();
      flightState.fleetView.positionHistory = new Map();
      flightState.fleetView.displayCourse.clear();
      flightState._groundSnap.clear();
      flightState.store.feed._count = 0;
      flightState.store.feed._lastUpdate = null;
      flightState.store.feed._backoff = false;
      flightState.store.feed._retryAt = 0;
      flightState.store.feed._lastError = null;
      flightState.store.feed._lastStatus = null;
      flightState.store.feed._lastSource =
        flightState.store.feed._source.label || 'Aircraft';
      flightState.store.feed._lastCoverage = 'worldwide upstream snapshot';
      flightState.tracking.icao = null;
      parts.tracking._resetTrackedSelectionState();
      flightState.tracking.entity = null;
      flightState._cockpitSubjectId = null;
      flightState._cockpitContactMode =
        document.body.classList.contains('cockpit-mode');
      flightState._cockpitNearContacts = new Set();
      if (!flightState._cockpitModeListener) {
        flightState._cockpitModeListener = (event) =>
          parts.tracking._applyCockpitState(event?.detail);
        window.addEventListener(
          'gev:cockpit-mode-changed',
          flightState._cockpitModeListener,
        );
      }
      // Fresh session — full bucket, anchor re-seeded on the first sweep.
      flightState.enrichment.ambientBudget =
        parts.enrichment._ambientBudgetKnobs().ceil;
      flightState.enrichment.ambientRefillAnchorMs = 0;

      parts.tracking._installClickHandler(viewer);

      restoreSpriteOrder(viewer);

      console.log('[Data:Flights] Initialized with billboard icons');
    },

    /**
     * Show the billboard collection and re-install the click handler.
     * @param {Cesium.Viewer} viewer
     */
    enable(viewer) {
      if (flightState.fleetView.billboardCollection)
        flightState.fleetView.billboardCollection.show = true;
      if (flightState.fleetView.clusterCollection)
        flightState.fleetView.clusterCollection.show = true;
      holdContinuousRender('flights'); // per-frame animator (perf wave 2)
      if (flightState.fleetView.modelCollection)
        flightState.fleetView.modelCollection.show = true;
      parts.tracking._setCockpitContactMode(
        document.body.classList.contains('cockpit-mode'),
      );
      // Height-datum fix: warm the geoid grid once per layer-enable. The poll loop
      // only reads geoidHeight() synchronously after this resolves (guarded by
      // _geoidReady) — never awaited per-aircraft, never blocking a poll tick.
      if (!flightState.store.records.geoidReady) {
        _warmGeoid(flightState.lifetime);
      }
      parts.tracking._installClickHandler(viewer);
      registerPickOwner('flights', (pickedId) =>
        flightState.fleetView.billboards.has(pickedId),
      );
      // Force a fresh rotation pass on the first tick after re-enable
      flightState._lastCamPoseSig = '';
      if (!flightState._preRenderRemove && viewer?.scene) {
        flightState._preRenderRemove = viewer.scene.preRender.addEventListener(
          parts.rendering._fleetTick,
        );
      }
      if (!flightState.tracking.modelPreUpdateRemove && viewer?.scene) {
        flightState.tracking.modelPreUpdateRemove =
          viewer.scene.preUpdate.addEventListener(
            parts.rendering._updateTrackedModel,
          );
      }
      if (!flightState._moveEndRemove && viewer?.camera) {
        // Arrival polish (field test 2026-07-03: "planes look weird when you first
        // come to them"): when a camera move SETTLES (voice fly-to, fast pan
        // release), force a full rotation pass on the very next frame. The
        // pose-signature gate alone can eat the settle — the final easing frames
        // of a flight land inside one quantization bucket (10 m / 0.06°), leaving
        // every icon wearing its last mid-flight rotation for up to
        // ROTATION_REFRESH_MS. Zeroing the tick throttle too means the pass runs
        // on the next preRender, not up to FLEET_DR_INTERVAL_MS later. Cost: one
        // extra rotation pass per completed camera gesture — nothing per-frame.
        flightState._moveEndRemove = viewer.camera.moveEnd.addEventListener(
          () => {
            flightState._lastCamPoseSig = '';
            flightState._lastFleetTickMs = 0;
          },
        );
      }
      restoreSpriteOrderOnEnable('flights', viewer);
      flightState.enrichment.suspended = false;
      // P2-11：re-enable 立即 drain，恢复挂起期间积压的优先级查询。
      parts.enrichment._drainEnrich();
    },

    /**
     * P1-6：BFCache 挂起——与 disable() 相同的 enrichment 挂起语义，但保留
     * 跟踪/模型/集合，pageshow 恢复后数据继续刷而不重建场景。
     */
    suspend() {
      parts.controller._abortActiveUpdates();
      flightState.enrichment.suspended = true;
      flightState.enrichment.reset();
    },

    /** P1-6：BFCache 恢复 enrichment（场景与跟踪状态保持原样）。 */
    resume() {
      flightState.enrichment.suspended = false;
      parts.enrichment._drainEnrich();
    },

    /**
     * Hide all flight billboards and tear down click/keyboard handlers.
     * Also clears any active flight tracking so the camera is released.
     * @param {Cesium.Viewer} viewer
     */
    disable(viewer) {
      parts.controller._abortActiveUpdates();
      // G10: a disabled layer must not keep a live enrichment queue/drip timer
      // or let in-flight callbacks write hidden billboards. reset() drops queued
      // jobs and clears `seen` so enable() re-enriches from scratch.
      flightState.enrichment.suspended = true;
      flightState.enrichment.reset();
      parts.tracking._cancelPendingTrackingRestore();
      if (flightState.fleetView.billboardCollection)
        flightState.fleetView.billboardCollection.show = false;
      if (flightState.fleetView.clusterCollection)
        flightState.fleetView.clusterCollection.show = false;
      releaseContinuousRender('flights');
      parts.rendering._releaseModels();
      if (flightState.fleetView.modelCollection)
        flightState.fleetView.modelCollection.show = false;
      parts.tracking._clearTracking();
      parts.tracking._destroyTrail();
      // Remove click handler + keydown listener while disabled to avoid
      // intercepting input when the layer is off
      if (flightState._clickHandler) {
        flightState._clickHandler.destroy();
        flightState._clickHandler = null;
      }
      if (flightState.tracking.entityChangedRemove) {
        flightState.tracking.entityChangedRemove();
        flightState.tracking.entityChangedRemove = null;
      }
      document.removeEventListener('keydown', parts.tracking._onKeyDown);
      unregisterPickOwner('flights');
      if (flightState._preRenderRemove) {
        flightState._preRenderRemove();
        flightState._preRenderRemove = null;
      }
      if (flightState.tracking.modelPreUpdateRemove) {
        flightState.tracking.modelPreUpdateRemove();
        flightState.tracking.modelPreUpdateRemove = null;
      }
      if (flightState._moveEndRemove) {
        flightState._moveEndRemove();
        flightState._moveEndRemove = null;
      }
    },

    /**
     * Fully tear down the flights layer — remove primitives, handlers,
     * tracked entities, and clear all internal state maps.
     * @param {Cesium.Viewer} viewer
     */
    destroy(viewer) {
      flightState.lifetime.abort();
      flightState.enrichment.dispose();
      parts.controller._abortActiveUpdates();
      releaseContinuousRender('flights'); // direct-destroy path (perf wave 2 fix)
      parts.tracking._clearTracking();
      parts.tracking._destroyTrail();
      parts.tracking._cancelPendingTrackingRestore();
      if (flightState._clickHandler) {
        flightState._clickHandler.destroy();
        flightState._clickHandler = null;
      }
      if (flightState.tracking.entityChangedRemove) {
        flightState.tracking.entityChangedRemove();
        flightState.tracking.entityChangedRemove = null;
      }
      document.removeEventListener('keydown', parts.tracking._onKeyDown);
      if (flightState._cockpitModeListener) {
        window.removeEventListener(
          'gev:cockpit-mode-changed',
          flightState._cockpitModeListener,
        );
        flightState._cockpitModeListener = null;
      }
      unregisterPickOwner('flights');
      if (flightState._preRenderRemove) {
        flightState._preRenderRemove();
        flightState._preRenderRemove = null;
      }
      if (flightState.tracking.modelPreUpdateRemove) {
        flightState.tracking.modelPreUpdateRemove();
        flightState.tracking.modelPreUpdateRemove = null;
      }
      if (flightState._moveEndRemove) {
        flightState._moveEndRemove();
        flightState._moveEndRemove = null;
      }
      parts.rendering._releaseModels();
      if (flightState.fleetView.billboardCollection) {
        // Pair the init() register: a detached collection must not stay in the
        // sprite-order registry, or restoreSpriteOrder keeps raising a primitive
        // that no longer belongs to the scene.
        unregisterSpriteCollection(
          'flights',
          flightState.fleetView.billboardCollection,
        );
        viewer.scene.primitives.remove(
          flightState.fleetView.billboardCollection,
        );
        flightState.fleetView.billboardCollection = null;
      }
      if (flightState.fleetView.clusterCollection) {
        viewer.scene.primitives.remove(flightState.fleetView.clusterCollection);
        flightState.fleetView.clusterCollection = null;
      }
      flightState.fleetView.clusterMembers.clear();
      flightState.fleetView.lastClusterMs = 0;
      if (flightState.fleetView.modelCollection) {
        viewer.scene.primitives.remove(flightState.fleetView.modelCollection); // removing destroys it + its models
        flightState.fleetView.modelCollection = null;
      }
      flightState.fleetView.modelEpoch += 1; // invalidate any in-flight load from this lifecycle (settles post-destroy)
      flightState.fleetView.modelPending.clear();
      flightState.fleetView.modelPendingSpec.clear();
      flightState.fleetView.modelGen.clear();
      flightState.fleetView.liveryMisses.clear(); // a new lifecycle may get freshly baked art
      flightState.fleetView.modelFailures.clear();
      setLiveryAssetsAbsent(false); // …so the art-tree decision is re-probed too
      flightState.fleetView.liveryProbeStarted = false;
      if (flightState.fleetView.preloadModel) {
        try {
          flightState.fleetView.preloadModel.destroy();
        } catch {
          /* gone */
        }
        flightState.fleetView.preloadModel = null;
      }
      flightState.fleetView.planeModelLoaded = false;
      flightState.fleetView.billboards.clear();
      flightState.fleetView.cullPositions.clear();
      flightState.fleetView.detectionObjects.clear();
      flightState.store.clearRecords();
      flightState.fleetView.positionHistory.clear();
      flightState.fleetView.displayCourse.clear();
      flightState._groundSnap.clear();
      flightState._displayFloorState.clear();
      flightState._focusEvidenceIds.clear();
      flightState.store.feed._count = 0;
      flightState.store.feed._lastUpdate = null;
      flightState._cockpitContactMode = false;
      flightState._cockpitNearContacts = new Set();
      flightState._cockpitSubjectId = null;
      flightState.store.feed._trackingRefreshEpoch += 1;
      flightState.store.feed._lastTrackingRefreshOutcome = {
        epoch: flightState.store.feed._trackingRefreshEpoch,
        status: 'destroyed',
        ids: new Set(),
        source: flightState.store.feed._lastSource,
        coverage: flightState.store.feed._lastCoverage,
      };
      parts.tracking._resetTrackedSelectionState(); // next lifecycle re-evaluates against the ENTER ceiling
      flightState._viewer = null;
    },
  };

  return { methods };
}
