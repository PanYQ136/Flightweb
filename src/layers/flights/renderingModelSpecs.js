import * as Cesium from 'cesium';
import { cyberSonarBaseAlpha } from '../../cyberSonar.js';
import {
  basePaintModelSpec,
  civilAircraftModelSpec,
  nearModelSpec,
  selectedPaintModelSpec,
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
import {
  MIL_TINT,
  EMERGENCY_TINT,
  COCKPIT_CONTACT_SIZE_PX,
  COCKPIT_CIVILIAN_COLOR,
  fleetModelRegimeAllowed,
  modelCapForTier,
  modelReadyTimeoutMs,
  MODEL_ALL_ADD_M,
  MODEL_PROX_ADD_M,
  MODEL_ALL_KEEP_M,
  MODEL_PROX_KEEP_M,
  MODEL_HEADING_OFFSET_DEG,
  FLEET_DR_INTERVAL_MS,
  RENDER_DELAY_SEC,
  SELECTED_BASE_BLEND_AMOUNT,
} from './policy.js';
import {
  createAircraftLightSystem,
  landingLightsFor,
} from './aircraftLightRig.js';

/**
 * Model lights, specs, billboard presentation, model lifecycle and per-aircraft
 * handoff helpers. Extracted from rendering.js (P2-1); closures share flightState.
 */
export function createRenderingModelSpecs({
  flightState,
  parts,
  layer,
  isMilitaryIcao,
  tr3bIconKind,
}) {
  function _isMobileDevice() {
    if (globalThis.__GEV_GPU_MOBILE === true) return true;
    try {
      return Boolean(globalThis.matchMedia?.('(pointer: coarse)')?.matches);
    } catch {
      return false;
    }
  }

  function _currentModelReadyTimeoutMs() {
    const conn = globalThis.navigator?.connection;
    return modelReadyTimeoutMs({
      mobile: _isMobileDevice(),
      effectiveType: conn?.effectiveType || '',
      saveData: Boolean(conn?.saveData),
    });
  }

  /** 机载灯光系统（懒建）：一个 BillboardCollection 挂全机队光点。 */
  let _aircraftLights = null;
  /** 每 tick 复用的 retain 集合：同一批机模反复 new Set 只会给 GC 添垃圾。 */
  const _lightSeen = new Set();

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
    const seen = _lightSeen;
    seen.clear();
    for (const [icao, model] of flightState.fleetView.models) {
      // 追踪机在下面以 __tracked__ 单独挂灯；如果机队表里还留着同一架，
      // 会重复生成一整组灯点，灯组数量翻倍并互相叠影。
      if (icao === flightState.tracking.icao) continue;
      const meta = flightState.store.records.data.get(icao);
      sys.update(icao, model, {
        onGround: !!meta?.onGround,
        timeSeconds: t,
        familyHint: meta?.typeCode,
        // R19：进近（3000 m 以下）开着陆灯；频闪由灯组按 onGround 关闭。
        landingLights: landingLightsFor(meta),
      });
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
        familyHint: meta?.typeCode,
        landingLights: landingLightsFor(meta),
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
   * forever. The default is adaptive (15s desktop, 45s mobile/slow network) so
   * a slow phone shader/texture compile is not destroyed mid-load.
   */
  function _waitForModelReady(
    model,
    timeoutMs = _currentModelReadyTimeoutMs(),
  ) {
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
        : `${meta?.klass || ''}|${meta?.typeCode || ''}|${meta?.airlineIcao || ''}|${meta?.registration || meta?.callsign || ''}`)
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
    // Mobile: no fleet 3D models at all — only the tracked contact's separate
    // model driver may render. Desktop keeps the toggle + altitude ceiling.
    return fleetModelRegimeAllowed({
      mobile: _isMobileDevice(),
      models3dEnabled: flightState.fleetView.models3dEnabled,
      cameraHeightM:
        flightState._viewer?.camera?.positionCartographic?.height ?? Infinity,
    });
  }

  /** Active model cap — the eligibility pre-pass AND _ensureModel's admission checks must use the
   *  SAME value, else 'all' (MODEL_MAX_ALL) would mark planes eligible that _ensureModel then refuses
   *  at the lower MODEL_MAX, silently degrading 'all' to 'proximity'. */

  function _modelCap() {
    // 增强 D：GPU 分档上限 low=60 / medium=150 / high=350（?gpu= 覆盖后由 main 写入）；
    // 手机/触摸设备预算为 0：机队不做 3D，只保留跟随飞机的独立近景模型。
    return modelCapForTier(globalThis.__GEV_GPU_TIER, {
      mobile: _isMobileDevice(),
      mode: _effectiveModels3dMode(),
      cockpit: flightState._cockpitContactMode === true,
    });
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

  /** Feed the observed fleet tick gap into the shared interpolation window. */
  function updateTickDt(rawTickDtMs) {
    const emaAlpha = rawTickDtMs > _emaTickDtMs ? 0.6 : 0.2;
    _emaTickDtMs = Math.min(
      200,
      Math.max(
        FLEET_DR_INTERVAL_MS,
        _emaTickDtMs * (1 - emaAlpha) + rawTickDtMs * emaAlpha,
      ),
    );
  }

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
      // 接地不是瞬时复位：旧实现把 pitch/roll 直接写成 0，落地一帧内从
      // 8°/15° 跳到水平，视觉上像被拍平。用同一条限速线性斜坡回零，
      // 与空中姿态共用 stepAttitude，保证所有机模（旧 CSL 与 FSLTL）一致。
      const nowMs = globalThis.performance?.now?.() ?? Date.now();
      const dtSec = meta.attitudeInitialized
        ? Math.min(Math.max((nowMs - meta.attitudeUpdatedMs) / 1000, 0), 2)
        : 0;
      const pose = stepAttitude(
        {
          pitchDeg: meta.attitudePitchDeg,
          rollDeg: meta.attitudeRollDeg,
        },
        { pitchDeg: 0, rollDeg: 0 },
        dtSec,
      );
      meta.attitudePitchDeg = pose.pitchDeg;
      meta.attitudeRollDeg = pose.rollDeg;
      meta.attitudeInitialized = true;
      meta.attitudeUpdatedMs = nowMs;
      return pose;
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

  /** Destroy the standalone tracked-aircraft model and invalidate any in-flight load. */

  function _releaseTrackedModel() {
    flightState.tracking.modelGen++;
    flightState.tracking.modelLoading = false;
    flightState.tracking.specReloaded = false;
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

  function _cleanupModelGen(icao24) {
    if (
      !flightState.fleetView.modelPending.has(icao24) &&
      !flightState.fleetView.models.has(icao24)
    ) {
      flightState.fleetView.modelGen.delete(icao24);
      flightState.fleetView.modelPendingSpec.delete(icao24);
    }
  }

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

  return {
    _syncAircraftLights,
    trackedLightInfo,
    _isEmergency,
    _fleetBillboardColor,
    _cockpitContactColor,
    _fleetBillboardScale,
    _groundDepthDistance,
    _waitForModelReady,
    _disposeModel,
    _specCacheKey,
    _invalidateTrackedSpecCache,
    _modelSpec,
    _selectedRetryOnce,
    _demotedSpec,
    _normalBillboardScaleByDistance,
    _cockpitBillboardScaleByDistance,
    _iconKind,
    _applyFleetBillboardPresentation,
    _modelColor,
    _modelRegimeActive,
    _modelCap,
    _modelAddDistM,
    _modelKeepDistM,
    _effectiveModels3dMode,
    _modelSamples,
    _visibleModelSamples,
    _updateVisibleFleetModelsPerFrame,
    updateTickDt,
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
  };
}
