import * as Cesium from 'cesium';
import { selectModelEligible } from '../../render/modelEligibility.js';
import { shouldBackoffModelFailure } from './modelSpec.js';
import {
  aircraftIcon,
  TRACKED_ICON_PX,
  fleetIconPxForHeight,
} from '../../render/aircraftIcons.js';
import { clusterIcon } from '../../data/clusterIcon.js';
import {
  cameraPoseSignature,
  horizonOccluder,
  screenProjectedRotation,
} from '../../render/iconOrientation.js';
import { limitCourseStep, courseSlewCapDps } from '../../data/motionModel.js';
import {
  modelHeadingOffsetDeg,
  IR_RELOAD_BATCH,
  MODEL_MIN_PX,
  FLEET_DR_INTERVAL_MS,
  RENDER_DELAY_SEC,
  COURSE_SLEW_DT_MAX_SEC,
  ROTATION_REFRESH_MS,
  COURSE_MAX_DPS,
  view3dNext,
  view3dTopdownNext,
  FLEET_CLUSTER_MIN_ALT_M,
  FLEET_CLUSTER_CELL_PX,
  FLEET_CLUSTER_INTERVAL_MS,
} from './policy.js';
import {
  AIRCRAFT_ENVIRONMENT_MAP_OPTIONS,
  AIRCRAFT_FILL_SHADER,
} from '../../render/aircraftModelLighting.js';
import { familyFromModelUrl } from './aircraftLightRig.js';
import { createTrackedModelDriver } from './trackedModelDriver.js';
import { createRenderingModelSpecs } from './renderingModelSpecs.js';

export function createRendering({
  flightState,
  services,
  parts,
  layer,
  resolveAsset,
}) {
  const { isMilitaryIcao } = services.military;
  const { tr3bIconKind, isTr3b } = services.presentation.aircraftPresentation;
  const {
    focusNowMs,
    getFocusTarget,
    nearFarScalarValueAtDistance,
    advanceProjectedSpriteFocus,
  } = services.presentation.focus;
  const { applyAircraftBillboardTreatment, applyAircraftModelTreatment } =
    services.presentation.recession;

  const modelSpecs = createRenderingModelSpecs({
    flightState,
    parts,
    layer,
    isMilitaryIcao,
    tr3bIconKind,
  });
  const {
    _syncAircraftLights,
    trackedLightInfo,
    _fleetBillboardColor,
    _cockpitContactColor,
    _fleetBillboardScale,
    _groundDepthDistance,
    _waitForModelReady,
    _disposeModel,
    _invalidateTrackedSpecCache,
    _modelSpec,
    _normalBillboardScaleByDistance,
    _cockpitBillboardScaleByDistance,
    _iconKind,
    _applyFleetBillboardPresentation,
    _modelColor,
    _modelRegimeActive,
    _modelCap,
    _modelAddDistM,
    _modelKeepDistM,
    _visibleModelSamples,
    _updateVisibleFleetModelsPerFrame,
    _attitudeFor,
    _modelMatrix,
    _groundSampleExclusions,
    _modelDisplayPosition,
    _driveFleetModelHandoff,
    _modelOwnsVisual,
    _modelIsRendering,
    _specKeyFor,
    modelInventory,
    _releaseTrackedModel,
    _releaseModel,
    _cleanupModelGen,
    _releaseModels,
    _clearFleetClusters,
  } = modelSpecs;

  function _syncModelToClass(icao24) {
    const key = _specKeyFor(flightState.store.records.data.get(icao24), icao24);
    const current = flightState.fleetView.models.get(icao24);
    if (
      (current && current._gevSpecKey !== key) ||
      (!current && flightState.fleetView.modelPending.has(icao24))
    ) {
      const bb = flightState.fleetView.billboards.get(icao24);
      if (bb && icao24 !== flightState.tracking.icao) bb.show = true;
      _releaseModel(icao24);
    }
    if (
      icao24 === flightState.tracking.icao &&
      flightState.tracking.model &&
      flightState.tracking.model._gevSpecKey !== key
    ) {
      _releaseTrackedModel();
    }
  }

  /** Enrichment-driven model refresh (§2.2.9): a type/airline backfill can change
   *  the resolved GLB without changing the silhouette class (e.g. A333 within
   *  widebody, or a livery key arriving after the first 3D load). Recompute the
   *  spec, compare it with the live/pending load, and drop stale assets so the
   *  normal eligibility pass reinjects the right one. */
  function refreshModelSpec(icao24) {
    const meta = flightState.store.records.data.get(icao24);
    if (!meta) return false;
    // A new spec (type/airline backfill) is a new asset: drop any load backoff.
    flightState.fleetView.modelFailures.delete(icao24);
    const key = _specKeyFor(meta, icao24);
    const current = flightState.fleetView.models.get(icao24);
    const pending = flightState.fleetView.modelPending.has(icao24);
    const pendingKey = flightState.fleetView.modelPendingSpec.get(icao24);
    const trackedMismatch =
      icao24 === flightState.tracking.icao &&
      flightState.tracking.model &&
      flightState.tracking.model._gevSpecKey !== key;
    const changed =
      (!!current && current._gevSpecKey !== key) ||
      (pending && pendingKey !== undefined && pendingKey !== key) ||
      !!trackedMismatch;
    if (!changed) return false;
    const bb = flightState.fleetView.billboards.get(icao24);
    if (bb && icao24 !== flightState.tracking.icao) bb.show = true;
    _syncModelToClass(icao24);
    return true;
  }

  function _reloadModelsForIrBoost() {
    flightState._irReloadQueue = [...flightState.fleetView.models.keys()];
    for (const icao of flightState.fleetView.modelPending) {
      if (!flightState.fleetView.models.has(icao))
        flightState.fleetView.modelGen.set(
          icao,
          (flightState.fleetView.modelGen.get(icao) || 0) + 1,
        );
    }
    _releaseTrackedModel();
  }

  function _drainIrReloadQueue() {
    if (!flightState._irReloadQueue) return;
    const batch = flightState._irReloadQueue.splice(0, IR_RELOAD_BATCH);
    for (const icao of batch) {
      const model = flightState.fleetView.models.get(icao);
      if (!model || model._gevIrBoost === flightState._irBoost) continue; // already right state
      const bb = flightState.fleetView.billboards.get(icao);
      if (bb && icao !== flightState.tracking.icao) bb.show = true;
      _releaseModel(icao);
    }
    if (flightState._irReloadQueue.length === 0)
      flightState._irReloadQueue = null;
  }

  /** Lazily create the glTF model for an aircraft (fire-and-forget; billboard shows until ready). */

  async function _ensureModel(icao24) {
    // Never model the TRACKED aircraft — it owns a separate entity billboard, and the fleet
    // tick skips it, so a model here would be orphaned + double-rendered.
    if (icao24 === flightState.tracking.icao) return;
    // G6: a permanently broken base GLB must not be retried at 12.5 Hz. The
    // FIRST failure arms an exponential backoff (1.5 s → 30 s cap); a spec
    // refresh or an admitted successful load clears it (P3-1 注释与代码对齐).
    const backoff = flightState.fleetView.modelFailures.get(icao24);
    if (backoff && Date.now() < backoff.backoffUntil) return;
    parts.enrichment._requestTypeEnrichment(icao24, true); // model-eligible: about to render in 3D — jump the ambient backlog
    if (
      flightState.fleetView.models.has(icao24) ||
      flightState.fleetView.modelPending.has(icao24)
    )
      return;
    // Count PENDING loads in the cap so a zoomed-in tick can't fire 100s of concurrent loads
    // (the cap is rechecked post-await too, before the add). Mode-aware so 'all' can reach MAX_ALL.
    if (
      flightState.fleetView.models.size +
        flightState.fleetView.modelPending.size >=
      _modelCap()
    )
      return;
    const epoch = flightState.fleetView.modelEpoch; // lifecycle token: if destroy() bumps it, this load is dead
    const gen = flightState.fleetView.modelGen.get(icao24) || 0; // capture; if it changes during the load, we're stale
    flightState.fleetView.modelPending.add(icao24);
    let model = null;
    /** Declared out here so the catch can detach/destroy the primitive. */
    let collection = null;
    /** Declared out here so the catch can demote a missing livery to base paint. */
    let spec = null;
    // Spec identity captured at load START — if enrichment reclassifies the
    // aircraft mid-load, the post-await admission below rejects the stale asset.
    // Boost state likewise: the creation options bake it in, so a mid-load
    // toggle must reject too (the reload queue only covers ADMITTED models).
    const specKey = _specKeyFor(
      flightState.store.records.data.get(icao24),
      icao24,
    );
    flightState.fleetView.modelPendingSpec.set(icao24, specKey);
    const loadIrBoost = flightState._irBoost;
    try {
      spec = _modelSpec(flightState.store.records.data.get(icao24), icao24);
      model = await Cesium.Model.fromGltfAsync({
        url: resolveAsset(spec.url),
        asynchronous: false,
        // Near-aircraft models must opt in explicitly; the fleet view is the
        // only place where a runway shadow is visually meaningful.
        shadows: Cesium.ShadowMode.ENABLED,
        environmentMapOptions: AIRCRAFT_ENVIRONMENT_MAP_OPTIONS,
        minimumPixelSize: MODEL_MIN_PX,
        scale: spec.scale,
        // 真涂装整机自带配色：原色直出，不能再用 billboard 的 CYAN/MIX 染色，
        // 否则白机身会被染成淡青色，视觉上等于“涂装没了”。
        color:
          flightState._irBoost || spec.livery
            ? Cesium.Color.WHITE
            : _modelColor(icao24),
        colorBlendMode: Cesium.ColorBlendMode.MIX,
        // Launch presentation keeps the code-side tint dominant for every approved
        // model; IR boost removes the remaining diffuse hint with flat UNLIT white.
        colorBlendAmount: flightState._irBoost
          ? 1.0
          : spec.livery
            ? 0
            : spec.blendAmount,
        customShader: flightState._irBoost
          ? flightState._IR_UNLIT_SHADER
          : AIRCRAFT_FILL_SHADER,
        id: icao24, // so scene.pick returns the icao for click-to-track
      });
      // FSLTL near assets split by frame: wide/line/livery variants carry the
      // nose on local +X (0°), while official/baked whole models carry it on
      // local -Y (270°). Carry the URL-derived offset on the primitive so pose
      // updates never mix the groups.
      model._gevHeadingOffsetDeg = modelHeadingOffsetDeg(spec.tier, spec.url);
      // Cesium advances Model resources only after the primitive is attached to
      // an updateable collection. Attach it hidden before checking readiness;
      // every rejection path below detaches it again.
      collection = flightState.fleetView.modelCollection;
      if (collection && !collection.isDestroyed()) {
        model.show = false;
        collection.add(model);
      }
      await _waitForModelReady(model);
    } catch {
      // A malformed GLB can resolve the factory but never become render-ready;
      // drop that primitive before the retry/demotion path below.
      _disposeModel(model, collection);
      // asset/decode fail — stay billboard. Only touch this lifecycle's state if still current
      // (a destroy/re-init may have swapped the globals while this load was in flight).
      if (epoch === flightState.fleetView.modelEpoch) {
        flightState.fleetView.modelPending.delete(icao24);
        _cleanupModelGen(icao24);
        // P1-7：涂装缺位是"换底漆"信号，不是坏资产——不写退避，下一拍立即
        // 以 base paint 重试；只有底模本身失败才指数退避（1.5s → 30s）。
        if (!shouldBackoffModelFailure(spec)) {
          flightState.fleetView.liveryMisses.add(spec.url);
        } else {
          const fails =
            (flightState.fleetView.modelFailures.get(icao24)?.fails || 0) + 1;
          flightState.fleetView.modelFailures.set(icao24, {
            fails,
            backoffUntil:
              Date.now() + Math.min(30_000, 1500 * 2 ** (fails - 1)),
          });
        }
      }
      return;
    }
    // A load from a PREVIOUS lifecycle (destroy→init happened mid-load) must NOT mutate the new
    // epoch's _modelPending/_modelGen or add to the new collection — just drop its model.
    if (epoch !== flightState.fleetView.modelEpoch) {
      _disposeModel(model, collection);
      return;
    }
    flightState.fleetView.modelPending.delete(icao24);
    // Post-await admission: reject (and DESTROY the loaded model) if anything changed during the
    // load — a release bumped the generation (track/untrack/remove), the layer toggled off / was
    // torn down, the aircraft is gone or now tracked, a model already exists, or the cap filled.
    // Recheck the shared Display 3D toggle and altitude ceiling after the async
    // load. Cockpit uses the same OFF / Proximity / All contract as map Display.
    const stale =
      (flightState.fleetView.modelGen.get(icao24) || 0) !== gen ||
      !_modelRegimeActive() ||
      !flightState.fleetView.modelCollection ||
      flightState.fleetView.modelCollection.isDestroyed() ||
      flightState.fleetView.modelCollection !== collection ||
      !flightState.store.records.data.has(icao24) ||
      icao24 === flightState.tracking.icao ||
      flightState.fleetView.models.has(icao24) ||
      flightState.fleetView.models.size >= _modelCap() ||
      // Class reclassified mid-load → this GLB/scale is for the OLD class.
      _specKeyFor(flightState.store.records.data.get(icao24), icao24) !==
        specKey ||
      // IR boost flipped mid-load → this model baked the wrong shader/tint.
      flightState._irBoost !== loadIrBoost;
    if (stale) {
      _disposeModel(model, collection);
      _cleanupModelGen(icao24); // bound the map
      return;
    }
    // Keep the pick identity explicit on the resolved primitive. This also
    // protects injected/custom loaders that do not copy the creation option.
    model.id = icao24;
    model._gevSpecKey = specKey; // class-change sync compares against this
    model._gevFamily = familyFromModelUrl(spec.url); // 灯位表按族取
    model._gevIrBoost = loadIrBoost; // boost-flip reload queue compares against this
    // Admitted, not yet the visual. Cesium's default is show=true, which would let
    // an unplaced primitive claim ownership from the billboard for the frames
    // between admission and the next fleet tick (and draw at the identity matrix,
    // i.e. the Earth's centre). The handoff turns it on once it has a matrix.
    model.show = false;
    flightState.fleetView.models.set(icao24, model);
    // P3-1：退避只在真正被接纳的成功加载后清除（stale 拒绝不算成功）。
    flightState.fleetView.modelFailures.delete(icao24);
    flightState.fleetView.planeModelLoaded = true; // GLB is cached now — the tracked entity's model can fade in its billboard
  }

  /** Debug/test surface: the 3D models that are ACTUALLY loaded right now, with
   *  the exact URL each one asked for. Reads the live `_models` map instead of
   *  recomputing eligibility, so a caller can tell "no models because the camera
   *  is out of the altitude regime" apart from "no models because nothing loaded".
   *  @returns {Array<{icao24: string, callSign: string|null, modelKey: string|null,
   *    url: string|null, baseUrl: string|null, liveried: boolean, exact: boolean,
   *    ready: boolean|null, visible: boolean}>} */

  /** Remove the 3D model for ONE aircraft (removal / track handoff).
   *  Bumps the load generation so any in-flight load for this icao is rejected on completion. */

  /** Drop an icao's generation entry once nothing references it (no live model, no in-flight
   *  load) — keeps _modelGen bounded. Shared by _releaseModel + both _ensureModel exit paths. */

  /** Remove all live models (toggle-off / zoom-out); billboards take back over next tick. */

  /** Per-frame driver for the standalone tracked model. Runs every preUpdate (not the 80 ms fleet
   *  cadence) so the centered plane moves smoothly. The tracked entity stays a pure billboard, so the
   *  follow-camera's bounding sphere is ALWAYS ready — toggling 3D, or tracking while already zoomed
   *  in, can never stall or freeze the centering (the old model-graphic-on-entity failure mode). */

  const trackedModelDriver = createTrackedModelDriver({
    flightState,
    parts,
    resolveAsset,
    deps: {
      modelSpec: _modelSpec,
      specKeyFor: _specKeyFor,
      waitForModelReady: _waitForModelReady,
      disposeModel: _disposeModel,
      modelDisplayPosition: _modelDisplayPosition,
      attitudeFor: _attitudeFor,
      modelMatrix: _modelMatrix,
      syncAircraftLights: _syncAircraftLights,
      invalidateTrackedSpecCache: _invalidateTrackedSpecCache,
    },
  });
  const _updateTrackedModel = trackedModelDriver.update;

  const _scratchClusterWin = new Cesium.Cartesian2();

  /** 清空远视角聚合，并把成员图标交还给逐机 cull（下一 tick 重新判定 show）。 */

  /**
   * P1-1 远视角聚合：把屏幕 32px 网格内的机队合成一个计数图标。
   * 只有相机高于 3,000 km 时启用；500ms 重建一次，避免每帧 7k 次投影。
   * 聚合是纯展示层：不修改 records、不参与选中/详情，近景自动恢复单机。
   */
  function _rebuildFleetClusters(nowMs, scene, camera, occluder, renderTime) {
    const coll = flightState.fleetView.clusterCollection;
    if (!coll) return;
    const heightM = camera.positionCartographic?.height;
    if (!Number.isFinite(heightM) || heightM < FLEET_CLUSTER_MIN_ALT_M) {
      if (coll.length || flightState.fleetView.clusterMembers.size)
        _clearFleetClusters();
      return;
    }
    if (nowMs - flightState.fleetView.lastClusterMs < FLEET_CLUSTER_INTERVAL_MS)
      return;
    flightState.fleetView.lastClusterMs = nowMs;
    if (coll.length) coll.removeAll();
    flightState.fleetView.clusterMembers.clear();

    const buckets = new Map();
    for (const [icao24, bb] of flightState.fleetView.billboards) {
      if (icao24 === flightState.tracking.icao) continue;
      if (_modelOwnsVisual(icao24)) continue;
      // Members are skipped by the 12 Hz per-contact pass while clustered, so
      // this 500 ms rebuild is their position-refresh point. Dead-reckon once
      // per rebuild (2 Hz) instead of every tick; at global range the movement
      // is sub-pixel between rebuilds, and the cluster centres stay current.
      const dr = parts.motion._deadReckon(
        icao24,
        flightState._scratchFleetPos,
        renderTime,
      );
      if (dr && Cesium.Cartesian3.distanceSquared(dr, bb.position) > 1.0) {
        bb.position = dr;
      }
      const visiblePoint =
        flightState.fleetView.cullPositions.get(icao24) || bb.position;
      if (!occluder.isPointVisible(visiblePoint)) continue;
      const win = Cesium.SceneTransforms.worldToWindowCoordinates(
        scene,
        bb.position,
        _scratchClusterWin,
      );
      if (!win) continue;
      const key =
        Math.floor(win.x / FLEET_CLUSTER_CELL_PX) +
        ':' +
        Math.floor(win.y / FLEET_CLUSTER_CELL_PX);
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = { sum: new Cesium.Cartesian3(), icaos: [] };
        buckets.set(key, bucket);
      }
      Cesium.Cartesian3.add(bucket.sum, bb.position, bucket.sum);
      bucket.icaos.push(icao24);
    }

    for (const bucket of buckets.values()) {
      if (bucket.icaos.length < 2) continue;
      const count = bucket.icaos.length;
      const center = Cesium.Cartesian3.divideByScalar(
        bucket.sum,
        count,
        new Cesium.Cartesian3(),
      );
      for (const icao24 of bucket.icaos) {
        const bb = flightState.fleetView.billboards.get(icao24);
        if (bb) bb.show = false;
        flightState.fleetView.clusterMembers.set(icao24, true);
      }
      coll.add({
        position: center,
        image: clusterIcon(count),
        width: 30,
        height: 30,
        verticalOrigin: Cesium.VerticalOrigin.CENTER,
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      });
    }
  }

  function _fleetTick() {
    if (
      !flightState._viewer ||
      !flightState.fleetView.billboardCollection ||
      !flightState.fleetView.billboardCollection.show
    )
      return;
    const scene = flightState._viewer.scene;
    const camera = flightState._viewer.camera;
    const nowMs = focusNowMs(Date.now());

    // (The tracked trail head is now the per-frame _trailHeadEntity segment — no 1 Hz
    // primitive rebuild needed here anymore.)

    if (nowMs - flightState._lastFleetTickMs < FLEET_DR_INTERVAL_MS) {
      _updateVisibleFleetModelsPerFrame(nowMs);
      return;
    }
    const rawTickDtMs = flightState._lastFleetTickMs
      ? nowMs - flightState._lastFleetTickMs
      : FLEET_DR_INTERVAL_MS;
    // At <60 fps the real tick gap can exceed 80 ms. Feeding the observed gap
    // into the interpolation window keeps t just short of 1 at the next tick
    // instead of clamping at 1 for the last few frames (the slow/fast sawtooth).
    modelSpecs.updateTickDt(rawTickDtMs);
    const tickDtSec = flightState._lastFleetTickMs
      ? Math.min(
          COURSE_SLEW_DT_MAX_SEC,
          (nowMs - flightState._lastFleetTickMs) / 1000,
        )
      : 0.08;
    flightState._lastFleetTickMs = nowMs;
    // P1-1：高度 LOD 只在档位切换时整批写入（进入/退出 <800km、<3000km 边界各一次），
    // 不给每帧的 billboard 集合制造脏写。Cockpit 近场小点由它自己的展示契约接管，跳过。
    const lodPx = fleetIconPxForHeight(camera.positionCartographic.height);
    if (lodPx !== flightState.fleetView.iconPx) {
      flightState.fleetView.iconPx = lodPx;
      if (lodPx === 22 && flightState.fleetView.clusterMembers.size)
        _clearFleetClusters();
      for (const [icao24, bb] of flightState.fleetView.billboards) {
        if (icao24 === flightState.tracking.icao) continue;
        if (
          flightState._cockpitContactMode &&
          flightState._cockpitNearContacts.has(icao24)
        )
          continue;
        if (bb.width !== lodPx) {
          bb.width = lodPx;
          bb.height = lodPx;
        }
      }
    }
    // Every contact in this pass shares the same delayed display instant.
    const renderTime = Cesium.JulianDate.addSeconds(
      Cesium.JulianDate.now(flightState._scratchFleetRenderTime),
      -RENDER_DELAY_SEC,
      flightState._scratchFleetRenderTime,
    );

    _drainIrReloadQueue(); // bounded per-tick slice of any pending boost-flip reload
    if (flightState._cockpitContactMode)
      parts.tracking._refreshCockpitNearContacts();
    const poseSig = cameraPoseSignature(camera);
    // Only the nearby Cockpit silhouettes need projected course; far dots are
    // rotation-free. The per-contact gate below keeps the pip path cheap.
    const doRotations =
      poseSig !== flightState._lastCamPoseSig ||
      nowMs - flightState._lastRotPassMs >= ROTATION_REFRESH_MS;
    if (doRotations) {
      flightState._lastCamPoseSig = poseSig;
      flightState._lastRotPassMs = nowMs;
    }

    const occluder = horizonOccluder(camera);
    const focusTarget = getFocusTarget();

    // 3D model regime: only when enabled AND the camera is zoomed in past the altitude ceiling.
    // Drop all models the moment we leave it (toggled off / zoomed out) so billboards resume.
    const useModels = _modelRegimeActive();
    // Drop live models AND invalidate in-flight loads on leaving the regime (else a load that
    // resolves after zoom-out could briefly add a model outside the 3D-model regime).
    if (
      !useModels &&
      (flightState.fleetView.models.size ||
        flightState.fleetView.modelPending.size)
    )
      _releaseModels();

    // 3D-model eligibility: by DISTANCE (the mode's add/keep band), with ON-SCREEN PRIORITY under the
    // cap. FOUR passes, visible-first, so the slots are spent on what you can see: (1) KEEP on-screen
    // already-modeled (hysteresis for visible planes); (2) ADD on-screen new inside the add radius,
    // nearest first; (3) KEEP off-screen already-modeled; (4) ADD off-screen new with leftover slots
    // (so a plane just off the cone still models — the "planes right next to me aren't 3D" complaint).
    // Crucially KEEP is SPLIT by frustum: an off-screen retained model (pass 3) can never starve an
    // on-screen plane that wants one (passes 1–2) — a single KEEP-everything pass could fill the cap
    // with off-screen retained models. Pure-distance let off-screen planes eat the cap; pure-frustum
    // filtering dropped near off-screen planes entirely. This does both right.
    let modelEligible = null;
    if (useModels) {
      // R4：相机海拔迟滞状态机 → 视野 3D（等效 'all' 半径，GPU 预算不变）。
      // R10：俯视第二触发 OR 合并（pitch ≤ −60° 且海拔 ≤ 300km，同款迟滞）。
      const camHeightM = camera.positionCartographic?.height ?? Infinity;
      flightState.fleetView.view3dTopdown = view3dTopdownNext(
        flightState.fleetView.view3dTopdown === true,
        camHeightM,
        Cesium.Math.toDegrees(camera.pitch),
      );
      flightState.fleetView.view3d =
        view3dNext(flightState.fleetView.view3d === true, camHeightM) ||
        flightState.fleetView.view3dTopdown;
      const cap = _modelCap();
      const camPos = camera.positionWC;
      const addM = _modelAddDistM();
      const addDistSq = addM * addM;
      const keepM = _modelKeepDistM();
      const keepDistSq = keepM * keepM;
      const cull = camera.frustum.computeCullingVolume(
        camPos,
        camera.directionWC,
        camera.upWC,
      );
      // Candidates = planes within the KEEP radius, nearest first, each tagged with on-screen-ness.
      const cand = [];
      for (const [icao, bb] of flightState.fleetView.billboards) {
        if (icao === flightState.tracking.icao) continue;
        // A converted TR-3B renders as a billboard and can never take a model, so
        // it must not occupy a CAP SLOT either — excluded here at selection time,
        // not just at the handoff below, or accumulated conversions would starve
        // ordinary contacts of 3D models. (The handoff guard stays as defence.)
        if (isTr3b(icao)) continue;
        // Ground planes compete for model slots like everyone else (owner decision
        // 2026-07-03: "3D mode is respected regardless of whether a plane is on the
        // ground or in the air — no distinction"). The cap + nearest-first ordering
        // below already bound airport clusters; grounded placement is handled by the
        // one-shot ground snap in _modelDisplayPosition.
        const d2 = Cesium.Cartesian3.distanceSquared(camPos, bb.position);
        if (d2 > keepDistSq) continue; // beyond the keep radius → never eligible
        Cesium.Cartesian3.clone(
          bb.position,
          flightState._scratchModelBS.center,
        );
        cand.push([
          icao,
          d2,
          cull.computeVisibility(flightState._scratchModelBS) !==
            Cesium.Intersect.OUTSIDE,
        ]);
      }
      cand.sort((a, b) => a[1] - b[1]); // nearest first
      if (
        cand.length > cap &&
        nowMs - flightState.fleetView.lastModelCapWarnMs > 5000
      ) {
        console.warn(
          `[Data:Flights] ${cand.length} planes in 3D range; capped at ${cap} (${flightState.fleetView.models3dMode}). On-screen planes are prioritized.`,
        );
        flightState.fleetView.lastModelCapWarnMs = nowMs;
      }
      modelEligible = selectModelEligible(cand, {
        cap,
        addDistSq,
        isModeled: (icao) => flightState.fleetView.models.has(icao),
      });
      const toRelease = [];
      for (const icao of flightState.fleetView.models.keys()) {
        if (icao !== flightState.tracking.icao && !modelEligible.has(icao))
          toRelease.push(icao);
      }
      for (const icao of toRelease) _releaseModel(icao);
    }

    // Rebuild clustering BEFORE the per-contact pass so a member that leaves a
    // bucket this tick is already un-clustered when the pass reaches it; the
    // old post-pass order left one ~80 ms tick with neither a cluster icon nor
    // its individual billboard. Cluster membership still gates the pass below.
    _rebuildFleetClusters(nowMs, scene, camera, occluder, renderTime);

    // BillboardCollection.position writes upload the whole vertex buffer. At
    // global zoom one pixel spans kilometres, so sub-kilometre motion is
    // invisible while still forcing that upload every tick. Keep the historical
    // 1 m gate near the ground and scale it with camera height above 10 km.
    const cameraHeightM = camera.positionCartographic?.height || 0;
    const minMoveSq =
      cameraHeightM > 10000 ? Math.min(1e6, (cameraHeightM * 1e-4) ** 2) : 1.0;

    for (const [icao24, bb] of flightState.fleetView.billboards) {
      if (icao24 === flightState.tracking.icao) continue; // tracked entity owns its own motion

      // P1-1：被远视角聚合收编的成员由 cluster billboard 代表，逐机图标已
      // 隐藏。继续每 tick 对它做 dead-reckon / 投影 / 颜色写入只会让整个
      // BillboardCollection 的顶点缓冲反复变脏，却没有任何可见结果；位置
      // 留到下一次 500ms 聚合重建时再采样即可（高空 500ms 位移为亚像素）。
      // 仅有 3D 模型接管的成员需要继续走完整路径，避免模型/图标交接空窗。
      const clustered = flightState.fleetView.clusterMembers.has(icao24);
      if (clustered && !flightState.fleetView.models.has(icao24)) {
        if (bb.show) bb.show = false;
        continue;
      }

      const info = flightState.store.records.data.get(icao24);

      // A hidden, already-backside contact has no visible billboard to move and
      // no model to feed. Refresh its cull point roughly once a second (staggered
      // by ICAO) so a camera swing still brings it back promptly; otherwise skip
      // the dead-reckon + vertex-buffer write for the whole back hemisphere.
      // Loaded/loading models are deliberately exempt so their handoff never
      // waits on this cache.
      const prevCullPt =
        flightState.fleetView.cullPositions.get(icao24) || bb.position;
      if (
        !bb.show &&
        !flightState.fleetView.models.has(icao24) &&
        !occluder.isPointVisible(prevCullPt) &&
        ((nowMs >> 7) & 7) !== (icao24.charCodeAt(0) & 7)
      ) {
        continue;
      }

      const dr = parts.motion._deadReckon(
        icao24,
        flightState._scratchFleetPos,
        renderTime,
      );
      // The dead-reckoned point drifts away from the fix whose cell supplied the
      // height, so a grounded contact's sprite ends up under the mesh it taxied
      // (or coasted) over. Re-floor at the DISPLAYED coordinate — read-only, and
      // never while a 3D model owns the visual (T7).
      const display = parts.motion._floorGroundedDisplayPosition(
        icao24,
        info,
        dr,
        _modelOwnsVisual(icao24),
        nowMs,
      );
      // Gate the write — assigning Billboard.position dirties the whole
      // collection's vertex buffer, so skip sub-meter moves.
      if (
        display &&
        Cesium.Cartesian3.distanceSquared(display, bb.position) > minMoveSq
      ) {
        bb.position = display;
      }

      // Round 6: occlusion-test a LIFTED point for contacts rendering below
      // (or within a wingspan of) the ellipsoid — EllipsoidalOccluder judges a
      // sub-ellipsoid point near the limb "beyond the horizon" and the fleet
      // pass would hide a plane that is really just low over high-N terrain
      // waiting for its floor to warm (ATL grounded contacts at geoid −31 m).
      const beyondHorizon = !occluder.isPointVisible(
        flightState.fleetView.cullPositions.get(icao24) || bb.position,
      );
      // A billboard flipping INTO view (horizon reveal while the camera idles)
      // gets its rotation refreshed THIS tick even without a pose change —
      // otherwise it reappears wearing its stale (often creation-north) nose for
      // up to ROTATION_REFRESH_MS. (Model-handed-off planes also read show=false
      // here; harmless — the model branch below `continue`s past the rotation.)
      const revealed = !beyondHorizon && !bb.show;
      // R10：3D 已接管视觉时 billboard 必须保持隐藏——cull 写点不得把已交接
      // 的图标重新 show（否则 2D+3D 双影）。未接管时仍由地平线可见性 governing。
      // P1-1：被远视角聚合收编的机也必须保持隐藏，由 cluster billboard 代表。
      if (_modelOwnsVisual(icao24)) {
        if (bb.show) bb.show = false;
      } else {
        const desiredShow = !beyondHorizon && !clustered;
        if (bb.show !== desiredShow) bb.show = desiredShow;
      }
      if (beyondHorizon) {
        _visibleModelSamples.delete(icao24);
        // Also hide any 3D model — otherwise a model that crossed the limb would keep
        // rendering through the hidden globe at its last matrix.
        const m = flightState.fleetView.models.get(icao24);
        if (m && m.show) m.show = false;
        continue;
      }

      // One order-independent write site composes freshness × focus × limb haze
      // for alpha, and base class/ground scale × limb taper for scale. Cesium's
      // locked NearFarScalar remains a separate multiplicative stage. This
      // narrowly amends always-visible rendering without count culling or zero
      // alpha; nearer focus behavior remains tunable rather than universal.
      const cameraDistanceM = Cesium.Cartesian3.distance(
        camera.positionWC,
        bb.position,
      );
      const distanceScale = nearFarScalarValueAtDistance(
        bb.scaleByDistance,
        cameraDistanceM,
      );
      const focus = advanceProjectedSpriteFocus(
        bb,
        bb.position,
        scene,
        camera,
        nowMs,
        focusTarget,
        undefined,
        (bb.width || 20) * (bb.scale || 1) * distanceScale * 0.5,
        (bb.height || 20) * (bb.scale || 1) * distanceScale * 0.5,
      );
      const isCockpitNear =
        flightState._cockpitContactMode &&
        flightState._cockpitNearContacts.has(icao24);
      const layerBaseColor =
        flightState._cockpitContactMode && !isCockpitNear
          ? _cockpitContactColor(icao24, info)
          : _fleetBillboardColor(icao24, info);
      const baseColor = layerBaseColor;
      const treatment = applyAircraftBillboardTreatment({
        billboard: bb,
        baseScale:
          flightState._cockpitContactMode && !isCockpitNear
            ? 1
            : _fleetBillboardScale(icao24, info?.klass),
        baseAlpha:
          flightState.store.records.missingPolls.get(icao24) ||
          flightState.store.records.isStaleVisual(icao24)
            ? 0.45
            : 1,
        baseColor,
        focusFactor: focus.factor,
        cameraDistanceM,
        cameraHeightM: camera.positionCartographic?.height,
      });
      flightState.fleetView.billboardLimbScale.set(bb, treatment.factors.scale);
      // Two-tier glyph raster (owner playtest 2026-08-16): the billboard atlas
      // has no mipmaps, so no single texture stays crisp across the ~25–150
      // device-px range scaleByDistance produces. Swap between the 64 px fleet
      // raster and the 192 px close raster on the billboard's ACTUAL on-screen
      // size — post-treatment bb.scale, so focus/limb recession counts — with
      // hysteresis so zoom oscillation never thrashes the atlas.
      if (!flightState._cockpitContactMode || isCockpitNear) {
        const glyphDevPx =
          (bb.width || 20) *
          (bb.scale || 1) *
          distanceScale *
          (globalThis.devicePixelRatio || 1);
        const wantLarge = bb._gevIconLarge ? glyphDevPx > 56 : glyphDevPx > 76;
        if (wantLarge !== !!bb._gevIconLarge) {
          bb._gevIconLarge = wantLarge;
          bb.image = aircraftIcon(
            _iconKind(icao24, info?.klass),
            wantLarge ? TRACKED_ICON_PX : undefined,
          );
        }
      }

      // Smoothed display course: the path direction _deadReckon just reported
      // for THIS aircraft (nothing else calls _deadReckon in between), rate-
      // limited so segment-boundary course steps glide instead of snapping.
      // The slew cap eases toward COURSE_MIN_DPS at low speed, and a hovering
      // aircraft (hold flag) keeps its previous nose direction outright.
      const rawCourse =
        flightState._drCourseDeg != null
          ? flightState._drCourseDeg
          : (info && info.true_track) || 0;
      const prevCourse = flightState.fleetView.displayCourse.get(icao24);
      const course =
        flightState._drCourseHold && prevCourse != null
          ? prevCourse
          : limitCourseStep(
              prevCourse,
              rawCourse,
              courseSlewCapDps(
                flightState._drSpeedMps != null
                  ? flightState._drSpeedMps
                  : ((info && info.velocity) ?? NaN),
                COURSE_MAX_DPS,
              ),
              tickDtSec,
            );
      flightState.fleetView.displayCourse.set(icao24, course);

      // 3D model takes over from the billboard for in-view planes (modelEligible). GAP-PROOF: the
      // billboard stays shown until the model is actually READY to render, so a plane is never both
      // iconless AND modelless (the "planes vanish when 3D turns on" bug). Position the model every
      // tick regardless so it's framed the instant it becomes ready.
      // Converted TR-3Bs stay 2D on purpose: the Easter egg IS the triangle, and
      // there is no GLB for it, so the model handoff is suppressed rather than
      // fed a stand-in mesh. The billboard keeps rendering (and keeps satisfying
      // the getNearby/getDetectableObjects `bb.show` visibility guards), so a
      // converted contact still works in Contacts and Cockpit.
      if (useModels && dr && modelEligible.has(icao24) && !isTr3b(icao24)) {
        _ensureModel(icao24);
        const model = flightState.fleetView.models.get(icao24);
        const ownsVisual = _driveFleetModelHandoff(
          icao24,
          model,
          bb,
          dr,
          course,
          nowMs,
          () => {
            applyAircraftModelTreatment({
              model,
              // IR boost must survive the per-tick treatment write — otherwise
              // any alpha change would repaint the ordinary tint over the hot
              // white. Boosted models also skip the recession fade: hot targets
              // stay full-strength at any range (billboards keep their normal
              // fade — full-opacity glyph walls read as overwhelming).
              baseColor: flightState._irBoost
                ? Cesium.Color.WHITE
                : _modelColor(icao24),
              alpha: flightState._irBoost ? 1 : treatment.alpha,
            });
          },
        );
        if (ownsVisual) continue; // skip billboard rotation
      } else if (useModels) {
        // R10：不在本轮预算/半径内的保留模型必须让位回 2D（隐藏模型而非留双影）。
        _visibleModelSamples.delete(icao24);
        const stale = flightState.fleetView.models.get(icao24);
        if (stale && stale.show) stale.show = false;
      }

      if (
        (!flightState._cockpitContactMode || isCockpitNear) &&
        (doRotations || revealed)
      ) {
        const rot = screenProjectedRotation(
          scene,
          bb.position,
          course,
          bb.rotation,
        );
        if (rot !== null && Math.abs(rot - bb.rotation) > 0.002) {
          bb.rotation = rot;
        }
      }
    }

    _syncAircraftLights();
  }
  return {
    _fleetBillboardColor,
    _fleetBillboardScale,
    _groundDepthDistance,
    _modelSpec,
    _normalBillboardScaleByDistance,
    _cockpitBillboardScaleByDistance,
    _iconKind,
    _applyFleetBillboardPresentation,
    _modelColor,
    _modelRegimeActive,
    _modelCap,
    _modelAddDistM,
    _modelKeepDistM,
    _modelMatrix,
    _groundSampleExclusions,
    _modelDisplayPosition,
    _driveFleetModelHandoff,
    _modelOwnsVisual,
    _modelIsRendering,
    _specKeyFor,
    _syncModelToClass,
    refreshModelSpec,
    _reloadModelsForIrBoost,
    _drainIrReloadQueue,
    _ensureModel,
    _releaseModel,
    _cleanupModelGen,
    _releaseModels,
    modelInventory,
    trackedLightInfo,
    _releaseTrackedModel,
    _updateTrackedModel,
    _fleetTick,
  };
}
