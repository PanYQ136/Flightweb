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
} from './assets/nearAssets.js';
import { createPoseDriver, loadPoseMap } from './aircraftPose.js';
import {
  basePaintShaderFor,
  liveryTextureShaderFor,
} from './assets/liveryShader.js';
import { familyFromModelUrl } from './aircraftLightRig.js';
import { modelHeadingOffsetDeg } from './policy.js';
import { SELECTED_BASE_BLEND_AMOUNT, TRACKED_MODEL_MIN_PX } from './policy.js';
import { AIRCRAFT_ENVIRONMENT_MAP_OPTIONS } from '../../render/aircraftModelLighting.js';
import { trackedModelDisplayScale } from '../../view/trackedCamera.js';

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
      // 近景涂装（tier==='near' 且已挂涂装）：顶点色自带真实配色，必须原色直出，
      // 否则会被远景那套 CYAN/MIX 染色盖成蓝青色（实机演示实测）。
      const trackedNearLivery =
        trackedSpec.tier === 'near' && Boolean(trackedSpec.livery);
      Cesium.Model.fromGltfAsync({
        url: resolveAsset(trackedSpec.url),
        asynchronous: false,
        environmentMapOptions: AIRCRAFT_ENVIRONMENT_MAP_OPTIONS,
        minimumPixelSize: TRACKED_MODEL_MIN_PX,
        scale: trackedSpec.scale,
        color:
          flightState._irBoost || trackedSpec.selectedBase || trackedNearLivery
            ? Cesium.Color.WHITE
            : Cesium.Color.CYAN,
        colorBlendMode: Cesium.ColorBlendMode.MIX,
        // The tracked aircraft uses the same dominant light tint as the fleet;
        // IR boost removes the remaining diffuse hint with flat UNLIT white.
        // R6/C2：selectedBase（示意也不可得）→ WHITE 低染色白模兜底，
        // 永不回到 CYAN@0.94 的抽象蓝模。
        colorBlendAmount: flightState._irBoost
          ? 1.0
          : trackedNearLivery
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
            : undefined,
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
          // 姿态外部驱动（Cesium 官方 ModelNode API）：近景机型加载 poses 烘焙表，
          // 建驱动器后按航班状态写节点矩阵。不播 glTF 内置动画（转换时已剥离）。
          // 无 poses 表 = 该机型静置，不影响渲染，不熔断。
          if (trackedSpec.tier === 'near' && trackedSpec.nearFamily) {
            // A388 baked 涂装的节点命名与底模不同，优先用涂装自己的姿态表；
            // 其余机型仍用族级 poses。
            const poseUrl =
              trackedSpec.nearFamily === 'a388'
                ? liveryPosesUrl(trackedSpec.url) ||
                  nearPosesUrl(trackedSpec.nearFamily)
                : nearPosesUrl(trackedSpec.nearFamily);
            if (poseUrl && flightState.tracking.poseSpecKey !== trackedKey) {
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
                    },
                  );
                  flightState.tracking.poseLastMs = 0;
                  // 初始姿态按当前记录判定，避免巡航机加载后先全放起落架再收起的一帧跳变。
                  const rec0 = flightState.store.records.data.get(
                    flightState.tracking.icao,
                  );
                  const alt0 = currentPos
                    ? Math.max(
                        0,
                        Cesium.Cartographic.fromCartesian(currentPos).height ||
                          0,
                      )
                    : 0;
                  const ground0 = rec0?.meta?.onGround === true || alt0 < 60;
                  const gear0 = ground0 || alt0 < 900 ? 1 : 0;
                  flightState.tracking.gearValue = gear0;
                  flightState.tracking.poseDriver.setState({
                    gear: gear0,
                    flaps: 0,
                    onGround: ground0,
                    altAglM: alt0,
                    steer: 0,
                    doors: 0,
                  });
                })
                .catch(() => {
                  /* 无姿态表或解析失败：保持静置 */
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
        const groundSpeedMs =
          Number(rec?.groundSpeedKt ?? rec?.gsKt ?? rec?.speedKt ?? 0) *
          0.514444;
        // on_ground 是权威地面态：高海拔机场（丹佛 1655 m）椭球高永远 >900，
        // 只看高度会在地面也保持收轮，必须并入记录里的 on_ground。
        const grounded = rec?.meta?.onGround === true || altM < 60;
        // 起落架目标 0/1，按 7 s 满行程限速插值（真实机型 6–10 s）；
        // 900 m 以下放轮、以上收轮，跨门限不再是单帧瞬移。
        const gearTarget = grounded || altM < 900 ? 1 : 0;
        let gearNow = flightState.tracking.gearValue;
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
        poseDriver.setState({
          gear: gearNow,
          flaps: grounded ? 0.6 : altM < 1500 ? 0.3 : 0,
          onGround: grounded,
          altAglM: altM,
          steer,
          spoiler: spoilerNow,
          reverser: reverserNow,
          doors: doorsNow,
        });
        // ADS-B 不广播 N1（发动机转速比），只能近似：地面怠速 0.25，滑跑随
        // 地速抬到 0.8（起飞推力）；空中用气压垂直速率当推力代理（爬升抬、
        // 下降收），巡航约 0.72。不是官方数据，仅用于风扇/螺旋桨视觉转速。
        const vrMps = Number(rec?.meta?.verticalRate ?? 0);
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
      flightState.tracking.model.scale = trackedModelDisplayScale(spec.scale);
      flightState.tracking.model.show = true;
    }
    _syncAircraftLights();
  }

  return { update: _updateTrackedModel };
}
