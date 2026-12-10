import * as Cesium from 'cesium';
import { cyberSonarBaseAlpha } from '../../cyberSonar.js';
import { selectModelEligible } from '../../render/modelEligibility.js';
import {
  basePaintModelSpec,
  civilAircraftModelSpec,
  nearModelSpec,
  selectedPaintModelSpec,
  shouldBackoffModelFailure,
} from './modelSpec.js';
import { isEmergency } from '../../domain/aircraftEmergency.js';
import { sampleHistoryAttitude, stepAttitude } from '../../domain/attitude.js';
import {
  rollModelSample,
  stepVisibleFleetModels,
} from '../../domain/modelInterpolation.js';
import { cockpitContactDotImage } from '../../render/cockpitContactDot.js';
import {
  aircraftIcon,
  TRACKED_ICON_PX,
  fleetIconPx,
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
  MIL_TINT,
  EMERGENCY_TINT,
  COCKPIT_CONTACT_SIZE_PX,
  COCKPIT_CIVILIAN_COLOR,
  MODEL_ALT_CEIL_M,
  MODEL_MAX_ALL,
  MODEL_MAX,
  COCKPIT_MODEL_MAX,
  MODEL_ALL_ADD_M,
  MODEL_PROX_ADD_M,
  MODEL_ALL_KEEP_M,
  MODEL_PROX_KEEP_M,
  MODEL_HEADING_OFFSET_DEG,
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
  SELECTED_BASE_BLEND_AMOUNT,
  FLEET_CLUSTER_MIN_ALT_M,
  FLEET_CLUSTER_CELL_PX,
  FLEET_CLUSTER_INTERVAL_MS,
} from './policy.js';
import { AIRCRAFT_ENVIRONMENT_MAP_OPTIONS } from '../../render/aircraftModelLighting.js';
import {
  createAircraftLightSystem,
  familyFromModelUrl,
} from './aircraftLightRig.js';
import { createTrackedModelDriver } from './trackedModelDriver.js';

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

  /** 机载灯光系统（懒建）：一个 BillboardCollection 挂全机队光点。 */
  let _aircraftLights = null;

  function _ensureAircraftLights() {
    if (_aircraftLights) return _aircraftLights;
    const scene = flightState._viewer?.scene;
    if (!scene || scene.isDestroyed()) return null;
    _aircraftLights = createAircraftLightSystem(scene);
    return _aircraftLights;
  }

  /** 每帧把灯光贴到模型矩阵上；隐藏/释放的机模由 retain 收灯。 */
  function _syncAircraftLights() {
    const sys = _ensureAircraftLights();
    if (!sys) return;
    const t = performance.now() / 1000;
    const seen = new Set();
    for (const [icao, model] of flightState.fleetView.models) {
      // 追踪机在下面以 __tracked__ 单独挂灯；如果机队表里还留着同一架，
      // 会重复生成一整组灯点，灯组数量翻倍并互相叠影。
      if (icao === flightState.tracking.icao) continue;
      const meta = flightState.store.records.data.get(icao);
      sys.update(icao, model, { onGround: !!meta?.onGround, timeSeconds: t });
      seen.add(icao);
    }
    const tracked = flightState.tracking.model;
    if (tracked) {
      const meta = flightState.store.records.data.get(
        flightState.tracking.icao,
      );
      sys.update('__tracked__', tracked, {
        onGround: !!meta?.onGround,
        timeSeconds: t,
      });
      seen.add('__tracked__');
    }
    sys.retain(seen);
  }

  /** 只读诊断：追踪飞机灯组当前世界坐标。 */
  function trackedLightInfo() {
    const sys = _ensureAircraftLights();
    return sys?.inspect?.('__tracked__') ?? null;
  }

  /** True while this contact's latest poll broadcast an emergency code. */

  function _isEmergency(
    icao24,
    info = flightState.store.records.data.get(icao24),
  ) {
    return isEmergency(info?.emergency);
  }

  /** Fleet (untracked) billboard tint: red while broadcasting an emergency,
   *  amber for known-military, white otherwise.
   *  Ground traffic gets NO special tint (owner verdict 2026-07-03 field test). */

  function _fleetBillboardColor(
    icao24,
    info = flightState.store.records.data.get(icao24),
  ) {
    if (_isEmergency(icao24, info)) return EMERGENCY_TINT;
    return isMilitaryIcao(icao24) ? MIL_TINT : Cesium.Color.WHITE;
  }

  /** Cockpit far-contact dot tint: the emergency red outranks the category tint. */

  function _cockpitContactColor(
    icao24,
    info = flightState.store.records.data.get(icao24),
  ) {
    if (_isEmergency(icao24, info)) return EMERGENCY_TINT;
    return isMilitaryIcao(icao24) ? MIL_TINT : COCKPIT_CIVILIAN_COLOR;
  }

  /** R7：机型/落地乘数已废除——全机队统一固定屏幕像素，选中用颜色区分。
   *  保留函数签名仅供历史调用点过渡，恒返回 1。 */
  function _fleetBillboardScale() {
    return 1;
  }

  /** Depth-test policy for aircraft billboards. Round 5 (owner directive
   *  2026-07-06: "I just want the planes and their lines to ALWAYS be
   *  visible... evenly applied"): EVERY contact renders depth-test-free at
   *  every distance — grounded, low, and airborne alike. The photoreal mesh
   *  writes depth and residual baro/floor error will always leave some sprite
   *  geometry at or below it; a uniform rule beats the grounded-only /
   *  low-AGL-only conditions that kept leaving classes of contacts buried
   *  (2026-07-03 Van Nuys grounded case; 2026-07-06 Austin QNH-below-field
   *  case). Far-side planes are still removed by the fleet tick's horizon
   *  occluder, which never depended on depth. Kept as a function so the
   *  callers' restyle sites stay diff-stable. */

  function _groundDepthDistance() {
    return Number.POSITIVE_INFINITY;
  }

  /**
   * Cesium can resolve Model.fromGltfAsync while the primitive is still not
   * render-ready (e.g. a livery whose texture load aborts after JSON parsing).
   * Waiting for `readyEvent` turns that silent failure into a rejected load so
   * the existing livery-demotion path can reload the base paint; a finite timeout
   * keeps a malformed/unsupported asset from leaving the contact on a billboard
   * forever.
   */
  function _waitForModelReady(model, timeoutMs = 5000) {
    if (model.ready) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let remove = null;
      const timer = setTimeout(() => {
        if (remove) remove();
        reject(new Error('MODEL_READY_TIMEOUT'));
      }, timeoutMs);
      remove = model.readyEvent.addEventListener(() => {
        clearTimeout(timer);
        resolve();
      });
      if (model.ready) {
        clearTimeout(timer);
        if (remove) remove();
        resolve();
      }
    });
  }

  /** Remove a primitive from its collection before destroying it. A Model only
   *  advances to ready once it is attached to a scene; failure paths therefore
   *  need to detach it explicitly to avoid leaving a half-loaded object behind. */
  function _disposeModel(model, collection) {
    if (!model) return;
    try {
      if (collection && !collection.isDestroyed()) collection.remove(model);
    } catch {
      /* collection already gone */
    }
    try {
      model.destroy();
    } catch {
      /* model already destroyed */
    }
  }

  /** 规格缓存键：选中态单独一段前缀，取消选中后自然回到远景口径。 */
  function _specCacheKey(meta, selected) {
    return (
      (selected ? 'sel|' : '') +
      (typeof meta === 'string'
        ? meta
        : `${meta?.klass || ''}|${meta?.typeCode || ''}|${meta?.airlineIcao || ''}`)
    );
  }

  /** 近景熔断后作废当前选中机的规格缓存，下一次取规格立刻回远景。 */
  function _invalidateTrackedSpecCache() {
    const meta = flightState.store.records.data.get(flightState.tracking.icao);
    if (!meta) return;
    flightState.fleetView.specCache.delete(_specCacheKey(meta, true));
  }

  function _modelSpec(meta, icao24) {
    const id = icao24 ?? meta?.icao24 ?? null;
    // R6 选中态旁路：仅当前追踪机允许家族近似涂装；缓存键独立（sel|），
    // 取消选中后原键缓存仍是 P1-11 的中性底漆规格，策略自动恢复。
    const selected = !!id && id === flightState.tracking.icao;
    const key = _specCacheKey(meta, selected);
    const cached = flightState.fleetView.specCache.get(key);
    if (cached) {
      // A livery that already 404'd in this session stays demoted: repeated
      // contacts of the same airline must not re-request missing art.
      if (cached.livery && flightState.fleetView.liveryMisses.has(cached.url)) {
        if (_selectedRetryOnce(cached.url, selected)) return cached;
        return _demotedSpec(key, meta, selected);
      }
      return cached;
    }
    const civilSpec = selected
      ? selectedPaintModelSpec(meta)
      : civilAircraftModelSpec(meta);
    // 跟随态升级：仅当前选中机走 FSLTL 近景模块；远景机队永不命中这里。
    const spec = (selected && nearModelSpec(civilSpec, meta)) || civilSpec;
    if (spec.livery && flightState.fleetView.liveryMisses.has(spec.url)) {
      if (!_selectedRetryOnce(spec.url, selected))
        return _demotedSpec(key, meta, selected);
    }
    flightState.fleetView.specCache.set(key, spec);
    return spec;
  }

  /** R6：选中态对会话内已 404 的涂装 URL 允许重试一次（避免永久降级），
   *  命中失败后才回底漆；未选中态永不重试（P1-7 口径不变）。 */
  function _selectedRetryOnce(url, selected) {
    if (!selected) return false;
    const retried = flightState.fleetView.selectedLiveryRetried;
    if (retried.has(url)) return false;
    retried.add(url);
    flightState.fleetView.liveryMisses.delete(url);
    return true;
  }

  /** Base-paint spec for a (family, airline) whose livery GLB is absent locally. */

  function _demotedSpec(key, meta, selected = false) {
    const base = basePaintModelSpec(meta);
    // R6/C2：选中态降级（示意涂装 URL 会话内 404）也走白色兜底——
    // 只要处于选中路径就永不回到 CYAN 蓝模。
    if (selected) {
      base.selectedBase = true;
      base.blendAmount = SELECTED_BASE_BLEND_AMOUNT;
    }
    flightState.fleetView.specCache.set(key, base);
    return base;
  }

  /** R7：距离缩放已移除（固定屏幕尺寸）；保留空实现仅供快照渲染器过渡调用。 */
  function _normalBillboardScaleByDistance() {
    return undefined;
  }

  function _cockpitBillboardScaleByDistance() {
    return undefined;
  }

  /** Sprite kind for one contact's billboard. Identity for every aircraft except
   *  the ones the operator converted into a TR-3B (Easter egg), which draw the
   *  black-triangle glyph — its thermal-reactive variant while an IR style owns
   *  the scene. Routing EVERY `aircraftIcon()` call through this is what makes a
   *  conversion survive the poll reconciler and the two-tier raster swap. */

  const _iconKind = (icao24, klass) =>
    tr3bIconKind(icao24, klass, { hot: flightState._irBoost });

  /** Apply the current normal/cockpit visual contract to one owned fleet billboard. */

  function _applyFleetBillboardPresentation(icao24, bb) {
    if (!bb) return;
    const limbScale = flightState.fleetView.billboardLimbScale.get(bb) ?? 1;
    const isCockpitContact =
      flightState._cockpitContactMode && icao24 !== flightState.tracking.icao;
    const isCockpitNear =
      isCockpitContact && flightState._cockpitNearContacts.has(icao24);
    if (isCockpitContact && !isCockpitNear) {
      const freshnessAlpha = cyberSonarBaseAlpha(bb);
      bb.image = cockpitContactDotImage();
      bb.width = COCKPIT_CONTACT_SIZE_PX;
      bb.height = COCKPIT_CONTACT_SIZE_PX;
      bb.scale = limbScale;
      // R7：cockpit 小点独立模式，但同样不得随距离变化。
      bb.scaleByDistance = undefined;
      bb.color = _cockpitContactColor(icao24).withAlpha(freshnessAlpha);
      bb.rotation = 0;
      return;
    }

    const meta = flightState.store.records.data.get(icao24);
    // P1-1：高度 LOD。选中机保持近档尺寸（可读性优先），机队按相机高度取 22/12/6。
    const iconPx =
      icao24 === flightState.tracking.icao
        ? fleetIconPx()
        : fleetIconPxForHeight(
            flightState._viewer?.camera?.positionCartographic?.height,
          );
    bb.image = aircraftIcon(
      _iconKind(icao24, meta?.klass),
      bb._gevIconLarge ? TRACKED_ICON_PX : undefined,
    );
    // R7 已推翻：近档沿用 22px，中/远档按 LOD 缩小；选中态仍由颜色区分。
    bb.width = iconPx;
    bb.height = iconPx;
    bb.scale = limbScale;
    bb.scaleByDistance = undefined;
    bb.sizeInMeters = false;
    // R7 陷地消除：锚点显式居中（机腹锚点会把图标下半压进地形皮肤）。
    bb.verticalOrigin = Cesium.VerticalOrigin.CENTER;
    bb.color = _fleetBillboardColor(icao24).withAlpha(cyberSonarBaseAlpha(bb));
  }

  /**
   * Per-preRender fleet pass at ~12Hz: dead-reckons every untracked billboard,
   * horizon-culls billboards beyond the limb (no far-side depth with the globe
   * hidden), and refreshes screen-projected icon rotations whenever the camera
   * pose changed (plus a 1s drift catch-up while idle). Driven by
   * scene.preRender — NOT camera.changed, whose granularity is globally
   * degraded by other layers mutating camera.percentageChanged.
   * @returns {void}
   */

  /** Model tint, mirroring the billboard color rules. */

  function _modelColor(icao24) {
    if (icao24 === flightState.tracking.icao) return Cesium.Color.CYAN;
    return _fleetBillboardColor(icao24);
  }

  /** The FLEET's 3D-model regime: models3d enabled AND the camera zoomed in past the altitude
   *  ceiling. Since 2026-08-22 the toggle DEFAULTS ON in `proximity`, which is itself the
   *  budget: models only appear below MODEL_ALT_CEIL_M and only for the nearest MODEL_MAX in
   *  view. The toggle still OWNS the fleet — an operator who wants every in-view plane arms
   *  `all`, and one who wants none turns 3D off — this predicate is unchanged. The TRACKED
   *  contact does not route through here: it is one model, it is what the camera is aimed at,
   *  and it takes its own default-on, hysteretic zoom regime
   *  (`_trackedModelRegimeActive`). */

  function _modelRegimeActive() {
    if (!flightState.fleetView.models3dEnabled) return false;
    const h =
      flightState._viewer?.camera?.positionCartographic?.height ?? Infinity;
    return h < MODEL_ALT_CEIL_M;
  }

  /** Active model cap — the eligibility pre-pass AND _ensureModel's admission checks must use the
   *  SAME value, else 'all' (MODEL_MAX_ALL) would mark planes eligible that _ensureModel then refuses
   *  at the lower MODEL_MAX, silently degrading 'all' to 'proximity'. */

  function _modelCap() {
    const mapCap =
      _effectiveModels3dMode() === 'all' ? MODEL_MAX_ALL : MODEL_MAX;
    // 增强 D：GPU 分档上限 low=60 / medium=150 / high=350（?gpu= 覆盖后由 main 写入）。
    const tier = globalThis.__GEV_GPU_TIER;
    const gpuCap = tier === 'low' ? 60 : tier === 'medium' ? 150 : 350;
    // `Math.min` on purpose: cockpit may only ever LOWER the GLB budget. Cockpit is
    // already the heaviest mode (20 Hz camera setView ahead of scene update, photoreal
    // retraversal, the cloud pass) and every model is its own draw call.
    const base = flightState._cockpitContactMode
      ? Math.min(COCKPIT_MODEL_MAX, mapCap)
      : mapCap;
    return Math.min(base, gpuCap);
  }

  /** Active ADD radius (m) — new planes inside this range get a model. Mode-aware: 'all' reaches far. */

  function _modelAddDistM() {
    return _effectiveModels3dMode() === 'all'
      ? MODEL_ALL_ADD_M
      : MODEL_PROX_ADD_M;
  }

  /** Active KEEP radius (m) — a modeled plane keeps its model out to here (hysteresis vs ADD). */

  function _modelKeepDistM() {
    return _effectiveModels3dMode() === 'all'
      ? MODEL_ALL_KEEP_M
      : MODEL_PROX_KEEP_M;
  }

  /**
   * R4：相机海拔进入视野 3D 时，等效 operator 的 'all' 半径（视野内近者优先，
   * 上限仍受 GPU 分档 _modelCap 约束）；退出后回到 operator 自选模式。
   * 迟滞状态每 preRender 更新一次（view3dNext），交接仍走 _driveFleetModelHandoff。
   */
  function _effectiveModels3dMode() {
    return flightState.fleetView.view3d
      ? 'all'
      : flightState.fleetView.models3dMode;
  }

  /** Per-model 12.5 Hz [from, to] sample cache for C0-continuous per-frame transforms. */
  const _modelSamples = new Map();
  /** Incrementally maintained subset of _modelSamples that is actually visible. */
  const _visibleModelSamples = new Map();
  /** Smoothed observed tick period; keeps t from clamping at 1 before the next tick. */
  let _emaTickDtMs = FLEET_DR_INTERVAL_MS;
  const _scratchInterpPos = new Cesium.Cartesian3();

  function _updateVisibleFleetModelsPerFrame(nowMs) {
    stepVisibleFleetModels(
      _visibleModelSamples,
      flightState.fleetView.models,
      flightState.tracking.icao,
      nowMs,
      _scratchInterpPos,
      (_icao24, model, pose) => {
        _modelMatrix(
          pose.position,
          pose.courseDeg,
          model.modelMatrix,
          pose.pitchDeg,
          pose.rollDeg,
          model._gevHeadingOffsetDeg,
        );
        model._gevLightPosition = Cesium.Cartesian3.clone(
          pose.position,
          model._gevLightPosition ?? new Cesium.Cartesian3(),
        );
      },
    );
  }

  /** Current smoothed pose for one contact. Uses the SAME delayed fix
   *  bracket as motion._deadReckon() and interpolates speed, vertical rate and
   *  local fix-pair turn rate across it, so attitude does not freeze for the
   *  whole 15–30 s poll interval. The legacy smoothAttitude() remains exported
   *  for unit-test compatibility; this render path uses the faster follow +
   *  slew-rate limiter. */
  function _attitudeFor(icao24) {
    const meta = flightState.store.records.data.get(icao24);
    if (!meta) return { pitchDeg: 0, rollDeg: 0 };
    if (meta.onGround) {
      meta.attitudePitchDeg = 0;
      meta.attitudeRollDeg = 0;
      meta.attitudeInitialized = true;
      return { pitchDeg: 0, rollDeg: 0 };
    }
    const renderEpochMs = Date.now() - RENDER_DELAY_SEC * 1000;
    const history = flightState.fleetView.positionHistory.get(icao24);
    const target = sampleHistoryAttitude(history, renderEpochMs, meta);
    const nowMs = globalThis.performance?.now?.() ?? Date.now();
    const dtSec = meta.attitudeInitialized
      ? Math.min(Math.max((nowMs - meta.attitudeUpdatedMs) / 1000, 0), 2)
      : 0;
    const pose = stepAttitude(
      {
        pitchDeg: meta.attitudePitchDeg,
        rollDeg: meta.attitudeRollDeg,
      },
      target,
      dtSec,
    );
    meta.attitudePitchDeg = pose.pitchDeg;
    meta.attitudeRollDeg = pose.rollDeg;
    meta.attitudeInitialized = true;
    meta.attitudeUpdatedMs = nowMs;
    return pose;
  }

  /** World model matrix from a position + course heading and optional pose
   *  (pitch/roll 0 by default; ENU frame). Writes into `result` and returns it
   *  — pass each model's OWN `.modelMatrix` so models never share one mutable
   *  matrix object. `Model.modelMatrix` is a plain field (not a cloning setter);
   *  Cesium clones it per frame in updateModelMatrix(). Sharing a single scratch
   *  made every model render at the LAST-written transform — all stacked on one
   *  plane — and, once the tracked model wrote the scratch every frame, the stack
   *  point oscillated frame-to-frame: the "flickering like mad" bug. */

  function _modelMatrix(
    pos,
    headingDeg,
    result = flightState._scratchModelMtx,
    pitchDeg = 0,
    rollDeg = 0,
    headingOffsetDeg = MODEL_HEADING_OFFSET_DEG,
  ) {
    flightState._scratchModelHpr.heading = Cesium.Math.toRadians(
      (headingDeg || 0) + headingOffsetDeg,
    );
    flightState._scratchModelHpr.pitch = Cesium.Math.toRadians(
      Number.isFinite(pitchDeg) ? pitchDeg : 0,
    );
    flightState._scratchModelHpr.roll = Cesium.Math.toRadians(
      Number.isFinite(rollDeg) ? rollDeg : 0,
    );
    return Cesium.Transforms.headingPitchRollToFixedFrame(
      pos,
      flightState._scratchModelHpr,
      Cesium.Ellipsoid.WGS84,
      undefined,
      result,
    );
  }

  /** Everything scene.sampleHeight must NOT hit when snapping a grounded model: the
   *  vertical pick ray at a plane's own lat/lon otherwise lands on its (or a parked
   *  neighbor's) billboard/model instead of the tile skin. Cesium's ray-pick exclusion
   *  matches picked-object IDs, and every billboard AND model in this layer carries its
   *  icao as `id`, so the icao strings cover both; the tracked entity is excluded as the
   *  object itself. Built lazily — only when a sample actually fires (one-shot). */

  function _groundSampleExclusions() {
    const out = [...flightState.fleetView.billboards.keys()];
    if (flightState.tracking.entity) out.push(flightState.tracking.entity);
    return out;
  }

  /** Position a 3D MODEL renders at. Airborne planes use their dead-reckoned position
   *  verbatim. GROUNDED planes' meta altitude is last-known baro or 0 m — nowhere near
   *  the photoreal tile skin in ellipsoid heights (buried ~100+ m at inland airports,
   *  hovering ~30 m at sea-level ones), and unlike the ground billboards a depth-tested
   *  model can't hide behind disableDepthTestDistance. So a modeled grounded plane rides
   *  a ONE-SHOT cached scene.sampleHeight of the skin at its lat/lon (groundSnap.js,
   *  CCTV-B9b discipline: never per-frame; taxiing >50 m retires the cached value to a
   *  bounded last-known and resamples), plus
   *  the belly offset so it sits on its gear rather than sinking to the model-origin
   *  fuselage centerline. Until the FIRST sample lands (tiles streaming / sample miss)
   *  there is no safe depth-tested placement at all: this returns null, the caller
   *  keeps the 2D billboard visible and the model hidden, and it retries later. Once
   *  a contact has resolved once, a later outage holds that measurement inside
   *  groundSnap's drift bound instead — a taxiing aircraft does not pop back to 2D
   *  because a resample is mid-backoff. */

  function _modelDisplayPosition(icao24, pos, result) {
    const meta = flightState.store.records.data.get(icao24);
    if (!meta || !meta.onGround) return pos;
    const h = flightState._groundSnap.heightFor(
      flightState._viewer,
      icao24,
      pos,
      _groundSampleExclusions,
    );
    if (h == null) return null;
    const carto = Cesium.Cartographic.fromCartesian(
      pos,
      Cesium.Ellipsoid.WGS84,
      flightState._scratchGroundCarto,
    );
    carto.height = h + _modelSpec(meta, icao24).bellyM;
    return Cesium.Cartesian3.fromRadians(
      carto.longitude,
      carto.latitude,
      carto.height,
      Cesium.Ellipsoid.WGS84,
      result,
    );
  }

  /** Atomically hand one fleet contact from its billboard to a safely placed,
   * ready 3D model. Missing/loading models and unresolved terrain always leave
   * the billboard owning the visual, so no render frame can hide both.
   * `beforeShow` runs only on the committing path — the per-tick model treatment
   * belongs to a model that is about to draw, not to one still waiting. */

  function _driveFleetModelHandoff(
    icao24,
    model,
    bb,
    pos,
    course,
    nowMs,
    beforeShow,
  ) {
    if (!model) {
      _visibleModelSamples.delete(icao24);
      bb.show = true;
      return false;
    }
    const displayPos = _modelDisplayPosition(
      icao24,
      pos,
      flightState._scratchGroundPos,
    );
    if (!displayPos) {
      _visibleModelSamples.delete(icao24);
      model.show = false; // no ground evidence → nothing safe to place a depth-tested model at
      bb.show = true;
      return false;
    }
    // The matrix is written BEFORE the readiness test on purpose: a model can flip
    // `ready` during scene update after this tick, and a first rendered frame on a
    // stale load-start matrix is the one-frame jump this ordering prevents.
    const attitude = _attitudeFor(icao24);
    const sampleNowMs = nowMs;
    const sample = rollModelSample(
      _modelSamples.get(icao24),
      sampleNowMs,
      _emaTickDtMs,
      displayPos,
      course,
      attitude.pitchDeg,
      attitude.rollDeg,
      Cesium.Cartesian3.clone,
    );
    _modelSamples.set(icao24, sample);
    _modelMatrix(
      sample.fromPos,
      sample.fromCourse,
      model.modelMatrix,
      sample.fromPitch,
      sample.fromRoll,
      model._gevHeadingOffsetDeg,
    );
    // 灯组原点必须与机体实际落点一致：modelMatrix 的原点会被 Cesium 的
    // 包围球居中改写，直接取矩阵平移会落到地下几十米。这里把插值起点坐标
    // 原样留给灯光系统。
    model._gevLightPosition = Cesium.Cartesian3.clone(
      sample.fromPos,
      model._gevLightPosition ?? new Cesium.Cartesian3(),
    );
    if (!model.ready) {
      _visibleModelSamples.delete(icao24);
      model.show = false; // not loaded yet → keep the 2D icon, no half-model flash
      bb.show = true;
      return false;
    }
    beforeShow?.();
    if (!model.show) model.show = true;
    _visibleModelSamples.set(icao24, sample);
    if (bb.show) bb.show = false; // hand off ONLY once the model renders
    return true;
  }

  /**
   * Whether a 3D model — not the billboard — is what the user actually SEES for
   * this contact, and therefore whether the display floor should stand aside.
   *
   * Model EXISTENCE is not ownership. A fleet model that is still loading, or has
   * no resolved ground to stand on, stays hidden while `bb.show` stays true (the
   * gap-proof handoff: "hand off ONLY once the model renders"), and a tracked model
   * is retained but hidden whenever the model regime is off — 3D disabled, camera
   * zoomed past the ceiling, or cockpit mode. Gating on `has()`/existence therefore
   * suppressed the clamp in exactly the states where the BILLBOARD is the visual,
   * putting the burial straight back.
   *
   * Cesium's own default `show === true` is the reason admission clears it
   * explicitly: a fleet model registered in `_models` the instant its glTF resolves
   * would otherwise claim ownership — at the identity matrix — for the frames
   * between admission and the next fleet tick, while the BILLBOARD was still the
   * visual. Ownership means actually rendering, and every site that sets `show`
   * true does so only after committing a matrix.
   *
   * The two halves:
   *  - Fleet: the rendering test alone. Safe for the ground snap either way,
   *    because a fleet model is positioned from the RAW dead-reckon, not from
   *    the billboard.
   *  - Tracked: the rendering test AND `_trackedModelRegimeActive()`. The tracked
   *    model is fed from `_trackedDisplayPosition`, so once it is live the clamp
   *    must stand aside: two different chains would otherwise be deciding one
   *    contact's ground, and the billboard's is the one the operator is not
   *    looking at (T7). The regime check is what makes a regime
   *    flip take effect on the same frame rather than waiting for
   *    `_updateTrackedModel` to clear `show`; the rendering test is what keeps a
   *    null or still-loading tracked model from claiming a visual it is not
   *    drawing yet.
   * @param {string} icao24
   * @param {Cesium.Model|null} [model] Resolved fleet model; null means absent.
   * @returns {boolean}
   */

  function _modelOwnsVisual(icao24, model) {
    if (icao24 === flightState.tracking.icao) {
      return (
        parts.tracking._trackedModelRegimeActive() &&
        _modelIsRendering(flightState.tracking.model)
      );
    }
    return _modelIsRendering(
      model === undefined ? flightState.fleetView.models.get(icao24) : model,
    );
  }

  /** A model is the visual only once it actually draws — loaded AND shown.
   *
   * `show` is sufficient evidence of a safe placement because only ONE site ever
   * sets it true for a fleet model (`_driveFleetModelHandoff`, after the matrix is
   * committed) and one for the tracked model (`_updateTrackedModel`, likewise);
   * everything else — admission, an unresolved ground, a not-yet-ready glTF, the
   * limb cull, a regime exit — only ever clears it. */

  function _modelIsRendering(model) {
    return !!model && model.ready === true && model.show === true;
  }

  /** Spec identity for a LOADED model: URL and scale together (same-URL classes
   *  differ by scale — airliner vs quadjet both ship airplane.glb). */

  const _specKeyFor = (meta, icao24) => {
    const spec = _modelSpec(meta, icao24);
    return `${spec.url}@${spec.scale}`;
  };

  /** Class-change model sync (enrichment AND poll-path klass updates): when the
   *  aircraft's live model or in-flight load no longer matches its class's spec,
   *  drop it so the eligibility pass reloads the right asset at the right scale.
   *  Gap-proof: the fleet billboard is re-shown BEFORE the release so the
   *  contact never goes invisible for the tick gap; _releaseModel's generation
   *  bump also invalidates any pending load. The tracked standalone model gets
   *  the same rule (its billboard entity is always the fallback visual). */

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
        environmentMapOptions: AIRCRAFT_ENVIRONMENT_MAP_OPTIONS,
        minimumPixelSize: MODEL_MIN_PX,
        scale: spec.scale,
        color: flightState._irBoost ? Cesium.Color.WHITE : _modelColor(icao24),
        colorBlendMode: Cesium.ColorBlendMode.MIX,
        // Launch presentation keeps the code-side tint dominant for every approved
        // model; IR boost removes the remaining diffuse hint with flat UNLIT white.
        colorBlendAmount: flightState._irBoost ? 1.0 : spec.blendAmount,
        customShader: flightState._irBoost
          ? flightState._IR_UNLIT_SHADER
          : undefined,
        id: icao24, // so scene.pick returns the icao for click-to-track
      });
      // FSLTL near models have the nose on +X (after their FSLTL_YAW root);
      // legacy/CSL fleet models have it on -X. Carry the per-model offset on
      // the primitive so pose updates never mix the two.
      // FSLTL near models use a 270° offset because Cesium's heading frame
      // puts local +X at heading + 90°; legacy/CSL far models keep 180°.
      // Carry the per-model offset on the primitive so pose updates never mix them.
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
  function modelInventory() {
    const out = [];
    for (const [icao24, model] of flightState.fleetView.models) {
      const record = flightState.store.records.data.get(icao24);
      const spec = record ? _modelSpec(record, icao24) : null;
      out.push({
        icao24,
        callSign: record?.callSign ?? record?.flight ?? null,
        modelKey: spec?.modelKey ?? null,
        // The spec is authoritative for what was requested; `model.url` is what
        // Cesium actually fetched (same value, but it survives a spec-cache reset).
        url: model?.url || spec?.url || null,
        baseUrl: spec?.baseUrl ?? null,
        liveried: Boolean(spec?.livery),
        exact: Boolean(spec?.exact),
        approximate: Boolean(spec?.approximate),
        noUv: Boolean(spec?.noUv),
        ready: typeof model?.ready === 'boolean' ? model.ready : null,
        visible: model?.show !== false,
      });
    }
    return out;
  }

  /** Remove the 3D model for ONE aircraft (removal / track handoff).
   *  Bumps the load generation so any in-flight load for this icao is rejected on completion. */

  function _releaseModel(icao24) {
    _modelSamples.delete(icao24);
    _visibleModelSamples.delete(icao24);
    const m = flightState.fleetView.models.get(icao24);
    const pending = flightState.fleetView.modelPending.has(icao24);
    // Only bump the generation when there's something to invalidate (an in-flight load or a
    // live model) — so removing never-modeled aircraft doesn't grow _modelGen.
    if (m || pending) {
      flightState.fleetView.modelGen.set(
        icao24,
        (flightState.fleetView.modelGen.get(icao24) || 0) + 1,
      );
    }
    if (m) {
      if (
        flightState.fleetView.modelCollection &&
        !flightState.fleetView.modelCollection.isDestroyed()
      ) {
        try {
          flightState.fleetView.modelCollection.remove(m);
        } catch {
          /* gone */
        }
      }
      flightState.fleetView.models.delete(icao24);
    }
    // Do NOT clear _modelPending here — the in-flight load's OWN post-await removes it. Keeping
    // it (a) prevents a duplicate load from starting and (b) keeps the bumped gen entry alive so
    // the resolving load's gen-check still rejects it.
    _cleanupModelGen(icao24);
  }

  /** Drop an icao's generation entry once nothing references it (no live model, no in-flight
   *  load) — keeps _modelGen bounded. Shared by _releaseModel + both _ensureModel exit paths. */

  function _cleanupModelGen(icao24) {
    if (
      !flightState.fleetView.modelPending.has(icao24) &&
      !flightState.fleetView.models.has(icao24)
    ) {
      flightState.fleetView.modelGen.delete(icao24);
      flightState.fleetView.modelPendingSpec.delete(icao24);
    }
  }

  /** Remove all live models (toggle-off / zoom-out); billboards take back over next tick. */

  function _releaseModels() {
    _modelSamples.clear();
    _visibleModelSamples.clear();
    flightState._irReloadQueue = null; // a full release supersedes any pending boost-flip drain
    // Invalidate in-flight loads so a completion after this bulk release can't add a model.
    for (const icao of flightState.fleetView.modelPending)
      flightState.fleetView.modelGen.set(
        icao,
        (flightState.fleetView.modelGen.get(icao) || 0) + 1,
      );
    if (
      flightState.fleetView.modelCollection &&
      !flightState.fleetView.modelCollection.isDestroyed()
    ) {
      for (const m of flightState.fleetView.models.values()) {
        try {
          flightState.fleetView.modelCollection.remove(m);
        } catch {
          /* gone */
        }
      }
    }
    flightState.fleetView.models.clear();
    if (_aircraftLights) {
      _aircraftLights.destroy();
      _aircraftLights = null;
    }
  }

  /** Destroy the standalone tracked-aircraft model and invalidate any in-flight load. */

  function _releaseTrackedModel() {
    flightState.tracking.modelGen++;
    flightState.tracking.modelLoading = false;
    if (flightState.tracking.model) {
      if (
        flightState.fleetView.modelCollection &&
        !flightState.fleetView.modelCollection.isDestroyed()
      ) {
        try {
          flightState.fleetView.modelCollection.remove(
            flightState.tracking.model,
          );
        } catch {
          /* gone */
        }
      }
      flightState.tracking.model = null;
    }
  }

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
  function _clearFleetClusters() {
    const coll = flightState.fleetView.clusterCollection;
    if (coll && coll.length) coll.removeAll();
    for (const icao24 of flightState.fleetView.clusterMembers.keys()) {
      const bb = flightState.fleetView.billboards.get(icao24);
      if (bb) bb.show = true;
    }
    flightState.fleetView.clusterMembers.clear();
    flightState.fleetView.lastClusterMs = 0;
  }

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
    const emaAlpha = rawTickDtMs > _emaTickDtMs ? 0.6 : 0.2;
    _emaTickDtMs = Math.min(
      200,
      Math.max(
        FLEET_DR_INTERVAL_MS,
        _emaTickDtMs * (1 - emaAlpha) + rawTickDtMs * emaAlpha,
      ),
    );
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
      cameraHeightM > 10000
        ? Math.min(1e6, (cameraHeightM * 1e-4) ** 2)
        : 1.0;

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
