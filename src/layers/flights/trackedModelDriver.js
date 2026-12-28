/**
 * Per-frame tracked-aircraft model driver.
 *
 * Extracted from rendering.js so the 430-line load/pose/scale lifecycle has one
 * owner. The factory receives the rendering layer's spec and transform helpers;
 * it does not import rendering.js (no cycle).
 */
import * as Cesium from 'cesium';
import {
  blockNearTier,
  nearPosesUrl,
  liveryPosesUrl,
  liftPoseGroupsFor,
  nearGearHideNodes,
  nearSpinnerPreferSlowKinds,
} from './assets/nearAssets.js';
import {
  createPoseDriver,
  createBuiltinAnimDriver,
  loadPoseMap,
} from './aircraftPose.js';
import { createFlapDriver } from './aircraftFlaps.js';
import {
  HINGE_FLAP_FAMILIES,
  loadNearFlapHinges,
  nearFlapHingeMeta,
} from './assets/nearFlapHinges.js';
import {
  basePaintShaderFor,
  liveryTextureShaderFor,
} from './assets/liveryShader.js';
import { familyFromModelUrl } from './aircraftLightRig.js';
import {
  trackedPoseFromRecord,
  gearTargetFor,
  flapsTargetFor,
} from './trackedPose.js';
import { modelHeadingOffsetDeg } from './policy.js';
import { SELECTED_BASE_BLEND_AMOUNT, TRACKED_MODEL_MIN_PX } from './policy.js';
import {
  AIRCRAFT_ENVIRONMENT_MAP_OPTIONS,
  AIRCRAFT_FILL_SHADER,
} from '../../render/aircraftModelLighting.js';
import { trackedModelDisplayScale } from '../../view/trackedCamera.js';

// 已完成 B2 铰链改造并通过网页验收的家族：翼面绕真实铰链转，可解除冻结。
// 2026-12-21 R25：a388 加入。A388 涂装走 createBuiltinAnimDriver（glTF 内置
// 动画 libxplanemp/controls/flap_ratio / slat_ratio），此前不在集合里导致
// skipLiftDevices=true 襟翼通道被整组跳过；加入后由内置动画通道驱动升力面。
// su95 的 baked 涂装是独立 GLB（节点集与底模不同），未重烘前继续冻结；
// a20n 的铰链表只覆盖 3 个面板组，45% 襟翼会露出后缘黑缝，暂时冻结。
const LIFT_HINGE_READY = new Set([
  'a306',
  'a30b',
  'a319',
  'a320',
  'a321',
  'a332',
  'a333',
  'a343',
  'a346',
  'b733',
  'b734',
  'b737',
  'b738',
  'b739',
  'b744',
  'b748',
  'b763',
  'b772',
  'a388',
  'bcs1',
  'bcs3',
  'dh8c',
  'dh8d',
  'su95',
  'sf34',
  'b78x',
  'e190',
  'e290',
  // 派生型别（货运/子型）各自用官方 GLB 的 rest + 本型 poses，
  // 既保留自身几何，也解除升力面冻结。
  'a306f',
  'a30bf',
  'a321f',
  'at75f',
  'b734f',
  'b737f',
  'b763f',
  'b77l',
  'b77wf',
  'sf34f',
  'a21n',
  'b77w',
  'b77lf',
  'b748f',
  'b744f',
  'b733f',
  'b738f',
  'a332f',
  'a333f',
]);

// 官方底模自带完整 glTF 动画集合的机型。实测 B78X/E190 的官方 GLB 没有
// 可播放的 ModelAnimationCollection（animationCount=0），继续走外挂 pose 表；
// 这里保留空集合给后续确认有内置动画的机型使用。
const BUILTIN_ANIM_READY = new Set([]);

// 内置动画通道必须保留、但升力面百分比钉在 0 的家族。
// 当前无家族需要冻结：A388 自 R25 起在 LIFT_HINGE_READY 内，内置动画的
// flap_ratio / slat_ratio 通道参与驱动（已在网页运行态验收）。
const BUILTIN_FREEZE_LIFT = new Set();

export function createTrackedModelDriver({
  flightState,
  parts,
  resolveAsset,
  deps,
}) {
  const {
    modelSpec: _modelSpec,
    specKeyFor: _specKeyFor,
    waitForModelReady: _waitForModelReady,
    disposeModel: _disposeModel,
    modelDisplayPosition: _modelDisplayPosition,
    attitudeFor: _attitudeFor,
    modelMatrix: _modelMatrix,
    syncAircraftLights: _syncAircraftLights,
    invalidateTrackedSpecCache: _invalidateTrackedSpecCache,
  } = deps;

  function _updateTrackedModel() {
    const active =
      flightState.tracking.icao &&
      parts.tracking._trackedModelRegimeActive() &&
      flightState.fleetView.modelCollection &&
      !flightState.fleetView.modelCollection.isDestroyed();
    if (!active) {
      if (flightState.tracking.model) flightState.tracking.model.show = false;
      return;
    }
    // Ask the frame-cached source directly. If the entity callback already ran,
    // this is a no-op; if model loading completed between phases, it establishes
    // this frame's single sample before the model renders. Camera, detection, and
    // readout consumers then reuse that exact cached position.
    const pos =
      parts.motion._trackedDisplayPosition(flightState.tracking.icao) ||
      flightState.fleetView.billboards.get(flightState.tracking.icao)?.position;
    if (!pos) {
      if (flightState.tracking.model) flightState.tracking.model.show = false;
      return;
    }
    if (
      !flightState.tracking.model &&
      !flightState.tracking.modelLoading &&
      parts.tracking._trackedModelLoadAllowed()
    ) {
      flightState.tracking.modelLoading = true;
      const gen = flightState.tracking.modelGen;
      const trackedMeta = flightState.store.records.data.get(
        flightState.tracking.icao,
      );
      const trackedSpec = _modelSpec(trackedMeta, flightState.tracking.icao);
      const trackedKey = _specKeyFor(trackedMeta, flightState.tracking.icao);
      const trackedIrBoost = flightState._irBoost;
      // 任何真涂装（近景 baked/shader 或远景 CSL 整机）都自带真实配色，
      // 必须原色直出：CYAN/MIX 会把白机身染成蓝青色（用户实测“涂装像没了”）。
      const trackedPainted = Boolean(trackedSpec.livery);
      Cesium.Model.fromGltfAsync({
        url: resolveAsset(trackedSpec.url),
        asynchronous: false,
        shadows: Cesium.ShadowMode.ENABLED,
        environmentMapOptions: AIRCRAFT_ENVIRONMENT_MAP_OPTIONS,
        minimumPixelSize: TRACKED_MODEL_MIN_PX,
        scale: trackedSpec.scale,
        color:
          flightState._irBoost || trackedSpec.selectedBase || trackedPainted
            ? Cesium.Color.WHITE
            : Cesium.Color.CYAN,
        colorBlendMode: Cesium.ColorBlendMode.MIX,
        // The tracked aircraft uses the same dominant light tint as the fleet;
        // IR boost removes the remaining diffuse hint with flat UNLIT white.
        // R6/C2：selectedBase（示意也不可得）→ WHITE 低染色白模兜底，
        // 永不回到 CYAN@0.94 的抽象蓝模。
        colorBlendAmount: flightState._irBoost
          ? 1.0
          : trackedPainted
            ? 0.0
            : trackedSpec.selectedBase
              ? SELECTED_BASE_BLEND_AMOUNT
              : trackedSpec.blendAmount,
        // FSLTL 真涂装：GLB 已剥离 COLOR_0、UV 已按 MSFS 图集翻转，
        // 创建时挂 sampler2D 采样 FSLTL-Liveries 贴图；
        // ready 后再设是静默 no-op（state.js:239）。
        // 无贴图（航司未收录）→ 纯白底漆 shader；有贴图才走 sampler2D。
        customShader: flightState._irBoost
          ? flightState._IR_UNLIT_SHADER
          : trackedSpec.liveryMode === 'shader'
            ? trackedSpec.liveryTex
              ? liveryTextureShaderFor(trackedSpec.liveryTex)
              : basePaintShaderFor()
            : AIRCRAFT_FILL_SHADER,
        // Pick id (H1): without it, clicking the very plane being tracked read as
        // EMPTY SPACE (scene.pick → primitive with no id) → an unintended
        // deselect. With the icao, the click handler recognizes it as ours.
        id: flightState.tracking.icao,
      })
        .then(async (m) => {
          // Untracked / re-tracked / torn down during the load → drop it.
          if (
            gen !== flightState.tracking.modelGen ||
            !flightState.fleetView.modelCollection ||
            flightState.fleetView.modelCollection.isDestroyed()
          ) {
            _disposeModel(m, flightState.fleetView.modelCollection);
            return;
          }
          const collection = flightState.fleetView.modelCollection;
          // Assign the pick identity before attaching: Cesium only advances
          // resources once the primitive is in an updateable collection.
          m.id = flightState.tracking.icao;
          m._gevSpecKey = trackedKey;
          m._gevFamily = familyFromModelUrl(trackedSpec.url);
          m._gevNearFamily = trackedSpec.nearFamily || null;
          m._gevTrackingUrl = trackedSpec.url;
          m._gevHeadingOffsetDeg = modelHeadingOffsetDeg(
            trackedSpec.tier,
            trackedSpec.url,
          );
          m.show = false;
          collection.add(m);
          // The factory can resolve before textures are render-ready. Do not
          // admit a half-loaded primitive; a timeout flows into the livery
          // demotion / tracked retry path below.
          try {
            await _waitForModelReady(m);
          } catch (err) {
            _disposeModel(m, collection);
            throw err;
          }
          // Re-check the lifecycle after the async readiness wait: the tracked
          // contact may have changed while the primitive was in the collection.
          if (
            gen !== flightState.tracking.modelGen ||
            flightState.fleetView.modelCollection !== collection ||
            collection.isDestroyed()
          ) {
            _disposeModel(m, collection);
            return;
          }
          // Class reclassified OR boost flipped mid-load (no release ran —
          // _trackedModel was still null): drop the stale asset; driver reloads.
          if (
            _specKeyFor(
              flightState.store.records.data.get(flightState.tracking.icao),
              flightState.tracking.icao,
            ) !== trackedKey ||
            flightState._irBoost !== trackedIrBoost
          ) {
            _disposeModel(m, collection);
            flightState.tracking.modelLoading = false;
            return;
          }
          // Seed the world transform before the primitive becomes visible. A model
          // can become ready+shown between render phases; leaving Cesium's identity
          // default here produces a one-frame jump to the Earth's center.
          const currentPos =
            parts.motion._trackedDisplayCached() ||
            flightState.fleetView.billboards.get(flightState.tracking.icao)
              ?.position;
          if (currentPos) {
            const displayPos = _modelDisplayPosition(
              flightState.tracking.icao,
              currentPos,
              flightState._scratchGroundPos,
            );
            if (displayPos) {
              const attitude = _attitudeFor(flightState.tracking.icao);
              _modelMatrix(
                displayPos,
                parts.motion._trackedDisplayCourse(),
                m.modelMatrix,
                attitude.pitchDeg,
                attitude.rollDeg,
                m._gevHeadingOffsetDeg,
              );
              m._gevLightPosition = Cesium.Cartesian3.clone(
                displayPos,
                m._gevLightPosition ?? new Cesium.Cartesian3(),
              );
            }
          }
          flightState.tracking.model = m;
          flightState.tracking.modelLoading = false;
          // 新模型 = 新 sceneGraph，旧驱动绑定的节点/动画集合已随旧模型销毁；
          // 必须重建，否则同 spec 重新跟随时会沿用失效 driver（姿态不再更新）。
          if (
            flightState.tracking.poseModel &&
            flightState.tracking.poseModel !== m
          ) {
            flightState.tracking.poseDriver = null;
            flightState.tracking.poseSpecKey = null;
          }
          flightState.tracking.poseModel = m;
          const nearFamily = String(trackedSpec.nearFamily || '').toLowerCase();
          const hingeFlapFamily = HINGE_FLAP_FAMILIES.has(nearFamily);
          // 新一代驱动：B2 铰链件把翼面父节点原点搬到铰链线，由 flapDriver 直接
          // 绕本地 X 轴转动；同一个 GLB 的 pose 表不再绑襟翼/缝翼，避免双重驱动。
          flightState.tracking.flapDriver = null;
          flightState.tracking.hingeDiagnostics = null;
          // 姿态外部驱动（Cesium 官方 ModelNode API）：近景机型加载 poses 烘焙表，
          // 建驱动器后按航班状态写节点矩阵。不播 glTF 内置动画（转换时已剥离）。
          // 无 poses 表 = 该机型静置，不影响渲染，不熔断。
          if (trackedSpec.tier === 'near' && trackedSpec.nearFamily) {
            // 涂装 GLB（/liveries/ 下的 baked 涂装）优先用涂装专用姿态表：
            // A388 为逐涂装同名 .poses.json，B789 为面向 official 节点名重映射的
            // b789-livery.poses.json；无专用表（如 SU95）再回落族级 poses 表，
            // 不能盲目拼一个不存在的 .poses.json 命中 404 后静置。
            // 底模（*-wide.glb 等）仍走族级 poses 表。
            const isLiveryGlb = /\/liveries\//i.test(trackedSpec.url || '');
            const poseUrl =
              (isLiveryGlb
                ? liveryPosesUrl(trackedSpec.url, trackedSpec.nearFamily)
                : null) || nearPosesUrl(trackedSpec.nearFamily);
            m._gevPoseUrl = poseUrl || null;
            const initPose = (driver) => {
              flightState.tracking.poseLastMs = 0;
              // 初始姿态按当前记录判定，避免巡航机加载后先全放起落架再收起的一帧跳变。
              const rec0 = flightState.store.records.data.get(
                flightState.tracking.icao,
              );
              const alt0 = currentPos
                ? Math.max(
                    0,
                    Cesium.Cartographic.fromCartesian(currentPos).height || 0,
                  )
                : 0;
              const ground0 = trackedPoseFromRecord(rec0, alt0).grounded;
              const gear0 = gearTargetFor({
                grounded: ground0,
                altitudeM: alt0,
                verticalRateMps: rec0?.verticalRate,
                groundSpeedMs: rec0?.velocity,
                currentGear: 0,
              });
              flightState.tracking.gearValue = gear0;
              driver.setState({
                gear: gear0,
                flaps: 0,
                onGround: ground0,
                altAglM: alt0,
                steer: 0,
                doors: 0,
              });
            };
            // A388 涂装 GLB 自带 glTF 动画，但节点矩阵驱动会打坏 Cesium 包围球
            // （updateFrustums 抛 Invalid array length）；改用官方动画集合驱动。
            const isA388Livery =
              trackedSpec.nearFamily === 'a388' &&
              /\/liveries\//i.test(trackedSpec.url || '');
            const useBuiltinAnim =
              isA388Livery ||
              BUILTIN_ANIM_READY.has(
                String(trackedSpec.nearFamily || '').toLowerCase(),
              );
            if (useBuiltinAnim) {
              const freezeLift = BUILTIN_FREEZE_LIFT.has(
                String(trackedSpec.nearFamily || '').toLowerCase(),
              );
              const builtin = createBuiltinAnimDriver(m, {
                family: trackedSpec.nearFamily,
                freezeLiftPercent: freezeLift,
                skipLiftDevices:
                  !freezeLift &&
                  !LIFT_HINGE_READY.has(
                    String(trackedSpec.nearFamily || '').toLowerCase(),
                  ),
              });
              if (builtin.animationCount > 0) {
                flightState.tracking.poseSpecKey = trackedKey;
                flightState.tracking.poseDriver = builtin;
                initPose(builtin);
              } else {
                // 涂装/底模无内置动画：保持 rest，不能再退回节点矩阵驱动（会打坏包围球）。
                flightState.tracking.poseSpecKey = trackedKey;
                flightState.tracking.poseDriver = null;
              }
            }
            if (
              !useBuiltinAnim &&
              !flightState.tracking.poseDriver &&
              poseUrl &&
              flightState.tracking.poseSpecKey !== trackedKey
            ) {
              flightState.tracking.poseSpecKey = trackedKey;
              flightState.tracking.poseDriver = null;
              loadPoseMap(poseUrl)
                .then((poseMap) => {
                  if (flightState.tracking.model !== m) return;
                  flightState.tracking.poseDriver = createPoseDriver(
                    m,
                    poseMap,
                    {
                      // 族名透传给驱动器：转向通道黑名单按族判断（见 aircraftPose.js
                      // STEER_FAMILY_BLOCKLIST），不能靠节点名反推。
                      family: trackedSpec.nearFamily,
                      // 官方 GLB 的通用动画名 → 襟翼/缝翼语义（A321F 的
                      // SIM_ON_GROUND_05 等）；通道内已有真实铰链 pivot。
                      liftGroups: liftPoseGroupsFor(trackedSpec.nearFamily),
                      // B2 铰链族交给 flapDriver，pose 只跳过襟翼避免双重驱动；
                      // 其余升力面（缝翼）仍由 pose 驱动，不能再整组冻结。
                      // 非铰链族不再默认冻结：buildRetargetMap 同名锁定 +
                      // rest/转轴门禁已能保证成品节点安全。
                      skipFlaps: hingeFlapFamily,
                      skipLiftDevices: false,
                      // DHC6：无起落架动画通道 → 收轮态隐藏轮腿；螺桨真实几何
                      // 在 PropSlow 通道，需优先保留 slow 轨道。
                      gearHideNodes: nearGearHideNodes(trackedSpec.nearFamily),
                      spinnerPreferSlowKinds: nearSpinnerPreferSlowKinds(
                        trackedSpec.nearFamily,
                      ),
                    },
                  );
                  m._gevPoseCount = flightState.tracking.poseDriver.nodeCount;
                  initPose(flightState.tracking.poseDriver);
                })
                .catch((err) => {
                  m._gevPoseError = String(err?.message || err);
                  /* 无姿态表或解析失败：保持静置 */
                });
            }
            if (hingeFlapFamily) {
              loadNearFlapHinges()
                .then((all) => {
                  if (flightState.tracking.model !== m) return;
                  const meta = nearFlapHingeMeta(nearFamily, all);
                  if (!meta?.panels?.length) return;
                  const hingeDriver = createFlapDriver(m, meta);
                  flightState.tracking.hingeDiagnostics =
                    hingeDriver.diagnostics;
                  if (!hingeDriver.panelCount) return;
                  flightState.tracking.flapDriver = hingeDriver;
                  hingeDriver.setPercent(0);
                })
                .catch(() => {
                  /* 无铰链表：襟翼保持收上，不影响机体 */
                });
            }
          }
          // A good load retires this selection's failure budget — a contact that
          // recovers after a transient blip is not one attempt from giving up.
          flightState.tracking.modelFailIcao = null;
          flightState.tracking.modelFailCount = 0;
          flightState.tracking.modelRetryAtMs = 0;
          flightState.fleetView.planeModelLoaded = true; // GLB cached — the tracked billboard can fade out once the model is up
        })
        .catch((err) => {
          if (gen !== flightState.tracking.modelGen) return; // superseded load — not this selection's failure
          flightState.tracking.modelLoading = false;
          if (trackedSpec.tier === 'near') {
            // 近景失败即熔断：作废选中规格缓存 + 该家族本次会话拉黑，下一拍回远景。
            blockNearTier(trackedSpec.nearFamily || 'b789');
            _invalidateTrackedSpecCache();
            flightState.tracking.modelFailIcao = null;
            flightState.tracking.modelFailCount = 0;
            flightState.tracking.modelRetryAtMs = 0;
            return;
          }
          if (trackedSpec.livery && trackedSpec.baseUrl) {
            // Livery art ships as a local-only asset (licensed, not in git), so a
            // fresh clone can legitimately miss it. Demote this (family, airline)
            // to base paint and let the next frame reload — missing paint is not
            // a reason to leave the contact stuck on its 2D billboard.
            flightState.fleetView.liveryMisses.add(trackedSpec.url);
            return;
          }
          parts.tracking._noteTrackedModelLoadFailure(trackedSpec.url, err);
        });
      return; // billboard carries the visual until the model is ready
    }
    if (flightState.tracking.model) {
      // Keep the transform current while GPU resources are still loading. Cesium
      // can flip ready during scene update after this callback; waiting for ready
      // here would let that first rendered frame use a stale load-start matrix.
      const displayPos = _modelDisplayPosition(
        flightState.tracking.icao,
        pos,
        flightState._scratchGroundPos,
      );
      if (!displayPos) {
        flightState.tracking.model.show = false; // no ground evidence → the billboard carries it
        return;
      }
      const attitude = _attitudeFor(flightState.tracking.icao);
      _modelMatrix(
        displayPos,
        parts.motion._trackedDisplayCourse(),
        flightState.tracking.model.modelMatrix,
        attitude.pitchDeg,
        attitude.rollDeg,
        flightState.tracking.model._gevHeadingOffsetDeg,
      );
      flightState.tracking.model._gevLightPosition = Cesium.Cartesian3.clone(
        displayPos,
        flightState.tracking.model._gevLightPosition ?? new Cesium.Cartesian3(),
      );
      if (!flightState.tracking.model.ready) return;
      // —— 姿态驱动（外部 ModelNode，逐帧）——
      // 状态从显示位置高度 + 记录地速推断：起落架/襟翼按离地高度，风扇与轮胎按地速。
      // altAglM 用椭球高近似（无地形采样，起飞/降落段足够；官方无"必须地形"约束）。
      const poseDriver = flightState.tracking.poseDriver;
      if (poseDriver) {
        const nowMs = performance.now();
        const dtSec = flightState.tracking.poseLastMs
          ? Math.min(0.1, (nowMs - flightState.tracking.poseLastMs) / 1000)
          : 0;
        flightState.tracking.poseLastMs = nowMs;
        const rec = flightState.store.records.data.get(
          flightState.tracking.icao,
        );
        const altM = Math.max(
          0,
          Cesium.Cartographic.fromCartesian(displayPos).height || 0,
        );
        // on_ground 是权威地面态：高海拔机场（丹佛 1655 m）椭球高永远 >900，
        // 只看高度会在地面也保持收轮，必须并入记录里的 on_ground。
        const poseRecord = trackedPoseFromRecord(rec, altM);
        const { grounded, groundSpeedMs } = poseRecord;
        flightState.tracking.grounded = grounded;
        flightState.tracking.altitudeAglM = altM;
        // 起落架目标 0/1，按 7 s 满行程限速插值（真实机型 6–10 s）；
        // 900 m 以下放轮、以上收轮，跨门限不再是单帧瞬移。
        let gearTarget = gearTargetFor({
          grounded,
          altitudeM: altM,
          verticalRateMps: poseRecord.verticalRateMps,
          groundSpeedMs,
          currentGear: flightState.tracking.gearValue,
        });
        let gearNow = flightState.tracking.gearValue;
        if (
          flightState.tracking.gearOverride !== null &&
          flightState.tracking.gearOverride !== undefined
        ) {
          gearTarget = Math.min(
            1,
            Math.max(0, Number(flightState.tracking.gearOverride)),
          );
        }
        if (!Number.isFinite(gearNow)) gearNow = gearTarget;
        const gearStep = dtSec > 0 ? dtSec / 7 : 0;
        gearNow =
          gearNow < gearTarget
            ? Math.min(gearTarget, gearNow + gearStep)
            : Math.max(gearTarget, gearNow - gearStep);
        flightState.tracking.gearValue = gearNow;
        // 前轮转向：displayCourse 已是限速平滑后的显示航向，差分得转向率。
        // 只在慢速滑行（<15 m/s）给舵；空中与高速滑跑回中立，避免把航线转弯
        // 当成前轮打舵。3°/s 视为满舵，覆盖真实滑行转弯量级。
        let steer = 0;
        const courseDeg = flightState.fleetView.displayCourse.get(
          flightState.tracking.icao,
        );
        if (
          grounded &&
          groundSpeedMs < 15 &&
          dtSec > 0.02 &&
          Number.isFinite(courseDeg)
        ) {
          const prevCourse = flightState.tracking.steerPrevCourse;
          if (Number.isFinite(prevCourse)) {
            const dDeg = ((courseDeg - prevCourse + 540) % 360) - 180;
            const rate = dDeg / dtSec;
            steer = Math.max(-1, Math.min(1, rate / 3));
          }
          flightState.tracking.steerPrevCourse = courseDeg;
        } else if (Number.isFinite(courseDeg)) {
          flightState.tracking.steerPrevCourse = courseDeg;
        } else {
          flightState.tracking.steerPrevCourse = undefined;
        }
        // 扰流板/反推二态：只在"接地 + 减速"时展开。
        // 接地瞬间记时；12 s 内或减速度 >0.3 m/s² 视为着陆滑跑（扰流板），
        // 25 s 内且仍有地速视为反推工作段。起飞滑跑时地速在涨、decel<0，不会误触。
        const prevGs = flightState.tracking.poseLastGroundMs;
        const decelMs2 =
          Number.isFinite(prevGs) && dtSec > 0.02
            ? (prevGs - groundSpeedMs) / dtSec
            : 0;
        flightState.tracking.poseLastGroundMs = groundSpeedMs;
        if (grounded && flightState.tracking.wasGrounded === false) {
          flightState.tracking.touchdownAtMs = nowMs;
        }
        flightState.tracking.wasGrounded = grounded;
        const tdSec = flightState.tracking.touchdownAtMs
          ? (nowMs - flightState.tracking.touchdownAtMs) / 1000
          : Infinity;
        const spoilerTarget =
          grounded && groundSpeedMs > 3 && (decelMs2 > 0.3 || tdSec < 12)
            ? 1
            : 0;
        const reverserTarget =
          grounded && tdSec < 25 && groundSpeedMs > 10 ? 1 : 0;
        const ramp = (cur, tgt, rate) => {
          const step = dtSec * rate;
          return cur < tgt
            ? Math.min(tgt, cur + step)
            : Math.max(tgt, cur - step);
        };
        const spoilerNow = ramp(
          flightState.tracking.spoilerValue || 0,
          spoilerTarget,
          1.6,
        );
        const reverserNow = ramp(
          flightState.tracking.reverserValue || 0,
          reverserTarget,
          1.2,
        );
        flightState.tracking.spoilerValue = spoilerNow;
        flightState.tracking.reverserValue = reverserNow;
        // 舱门/货舱门：仅停机（地速 < 1 m/s）打开，滑行/起飞前自动关闭。
        const doorTarget = grounded && groundSpeedMs < 1 ? 1 : 0;
        const doorsNow = ramp(
          flightState.tracking.doorsValue ?? 0,
          doorTarget,
          0.8,
        );
        flightState.tracking.doorsValue = doorsNow;
        const flapsNow =
          flightState.tracking.flapsOverride ??
          flapsTargetFor({ grounded, altitudeM: altM });
        flightState.tracking.flapsValue = flapsNow;
        poseDriver.setState({
          gear: gearNow,
          flaps: flapsNow,
          onGround: grounded,
          altAglM: altM,
          steer,
          spoiler: spoilerNow,
          reverser: reverserNow,
          doors: doorsNow,
        });
        // B2 铰链族：pose 只负责起落架/扰流板/风扇等，襟翼与缝翼由面板驱动。
        if (flightState.tracking.flapDriver) {
          flightState.tracking.flapDriver.setPercent(flapsNow);
        }
        // ADS-B 不广播 N1（发动机转速比），只能近似：地面怠速 0.25，滑跑随
        // 地速抬到 0.8（起飞推力）；空中用气压垂直速率当推力代理（爬升抬、
        // 下降收），巡航约 0.72。不是官方数据，仅用于风扇/螺旋桨视觉转速。
        const vrMps = poseRecord.verticalRateMps;
        const n1Air = Number.isFinite(vrMps)
          ? Math.max(0.45, Math.min(0.98, 0.72 + vrMps * 0.012))
          : 0.8;
        const n1Ground = 0.25 + Math.min(1, groundSpeedMs / 80) * 0.55;
        poseDriver.update(dtSec, {
          n1: grounded ? n1Ground : n1Air,
          groundSpeedMs: grounded ? groundSpeedMs : 0,
        });
      }
      const spec = _modelSpec(
        flightState.store.records.data.get(flightState.tracking.icao),
        flightState.tracking.icao,
      );
      // 规格漂移自愈：涂装探测/记录补全可能让 spec 从底漆切到真涂装（或反过来），
      // 而模型只在创建时读一次 URL。这里发现已加载 URL 与当前 spec 不一致就重载一次，
      // 否则会出现“数据说涂装是 AAL，画面还是白色 FSLTL 底模”的假象。
      const loadedUrl = flightState.tracking.model._gevTrackingUrl;
      if (
        loadedUrl &&
        spec?.url &&
        loadedUrl !== spec.url &&
        !flightState.tracking.specReloaded
      ) {
        flightState.tracking.specReloaded = true;
        _disposeModel(
          flightState.tracking.model,
          flightState.fleetView.modelCollection,
        );
        flightState.tracking.model = null;
        flightState.tracking.modelGen += 1;
        flightState.tracking.modelLoading = false;
        return;
      }
      flightState.tracking.model.scale = trackedModelDisplayScale(spec.scale);
      flightState.tracking.model.show = true;
    }
    _syncAircraftLights();
  }

  return { update: _updateTrackedModel };
}
