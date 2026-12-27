/**
 * Query methods — tracking/model/debug surface. Part of queriesMethods split
 * (R27); shared deps come from createQueryMethods().
 */
import * as Cesium from 'cesium';
import { FOCUS_EVIDENCE_DEV, FLEET_DR_INTERVAL_MS } from './policy.js';
import { countModelNodes } from './cesiumModelNodes.js';

export function createQueryTrackingMethods({
  flightState,
  parts,
  applyTrackedCameraFrame,
  setFocusDeemphasisParams,
  getFocusDeemphasisParams,
  setFocusEvidenceNowMs,
  advanceFocusEvidenceNowMs,
  setAircraftRecessionParams,
  getAircraftRecessionParams,
  _normalizeTrackedIcao,
  _describeFlight,
  _toCleanText,
}) {
  const trackById = (icao24, { origin = 'programmatic' } = {}) => {
    if (!icao24) return false;
    let id = String(icao24).trim();
    if (!flightState.fleetView.billboards.has(id)) id = id.toLowerCase();
    if (!flightState.fleetView.billboards.has(id)) return false;
    if (parts.tracking._isExplicitTrackingOrigin(origin))
      parts.tracking._cancelPendingTrackingRestore();
    flightState.tracking.gearOverride = null;
    if (flightState.tracking.icao === id)
      return parts.tracking._publishTrackedSelection(id, origin);
    parts.tracking._trackFlight(id, { origin });
    return true;
  };

  const clearTrackedGear = () => {
    flightState.tracking.gearOverride = null;
    return true;
  };

  return {
    trackById,
    clearTrackedGear,
    /** 跟随航迹抓取交互诊断（`?verify=1` 的运行态验收用，纯读）。 */
    trailScrubStats() {
      const t = flightState.tracking || {};
      const fixes = Array.isArray(t.trailFixes) ? t.trailFixes : [];
      const points = Array.isArray(t.trailPathPositions)
        ? t.trailPathPositions
        : [];
      const scrub = t.scrub || null;
      // R26：控制器把运行态放在 `scrub.state` 里，api 上只有 active 是 getter。
      // 早期这里直接读 `scrub.grab / animating / dragging / entryRangeM`，全部
      // 是 undefined，导致运行态验收看到的 grab 恒为 null；现统一从 state 读。
      const state = scrub?.state || null;
      const viewer = flightState._viewer;
      const screenSamples =
        viewer && points.length > 1
          ? [0.25, 0.5, 0.75, 0.9, 0.98].map((fraction) => {
              const index = Math.min(
                points.length - 1,
                Math.max(0, Math.round((points.length - 1) * fraction)),
              );
              const screen = viewer.scene.cartesianToCanvasCoordinates(
                points[index],
                new Cesium.Cartesian2(),
              );
              return screen
                ? {
                    fraction,
                    index,
                    x: Math.round(screen.x),
                    y: Math.round(screen.y),
                  }
                : { fraction, index, x: null, y: null };
            })
          : [];
      return {
        icao: t.icao || null,
        fixes: fixes.length,
        pathPoints: points.length,
        firstFixSec: fixes[0]?.timeSec ?? null,
        lastFixSec: fixes[fixes.length - 1]?.timeSec ?? null,
        spanSec:
          fixes.length > 0
            ? Math.round(fixes[fixes.length - 1].timeSec - fixes[0].timeSec)
            : 0,
        active: scrub?.active === true,
        animating: state?.animating === true,
        dragging: state?.dragging === true,
        exiting: state?.exiting === true,
        source: state?.source ?? null,
        screenSamples,
        grab: state?.grab
          ? {
              timeSec: state.grab.timeSec ?? null,
              heightM: state.grab.heightM ?? null,
              speedMps: state.grab.speedMps ?? null,
              pathIndex: state.grab.index ?? null,
              pathT: state.grab.t ?? null,
              // Screen position of the grab marker, in the same CSS pixels the
              // pointer events use. Verify-only readout; null when off-camera.
              screen:
                viewer && state.grab.world
                  ? (() => {
                      const point = viewer.scene.cartesianToCanvasCoordinates(
                        state.grab.world,
                        new Cesium.Cartesian2(),
                      );
                      return point ? { x: point.x, y: point.y } : null;
                    })()
                  : null,
              ...(() => {
                if (!viewer || !state.grab.world) return {};
                const transform = Cesium.Transforms.eastNorthUpToFixedFrame(
                  state.grab.world,
                  Cesium.Ellipsoid.WGS84,
                  new Cesium.Matrix4(),
                );
                const offset = Cesium.Matrix4.multiplyByPoint(
                  Cesium.Matrix4.inverse(transform, new Cesium.Matrix4()),
                  viewer.camera.positionWC,
                  new Cesium.Cartesian3(),
                );
                return {
                  cameraRangeM:
                    Math.round(Cesium.Cartesian3.magnitude(offset) * 10) / 10,
                  cameraPitchDeg:
                    Math.round(
                      Cesium.Math.toDegrees(
                        Math.atan2(offset.z, Math.hypot(offset.x, offset.y)),
                      ) * 100,
                    ) / 100,
                };
              })(),
            }
          : null,
        entryRangeM: Number.isFinite(state?.entryRangeM)
          ? state.entryRangeM
          : null,
        entryPitchDeg: Number.isFinite(state?.entryPitchDeg)
          ? state.entryPitchDeg
          : null,
        orbit: state?.orbit
          ? {
              azimuthDeg:
                Math.round(
                  Cesium.Math.toDegrees(state.orbit.azimuthRad) * 100,
                ) / 100,
              elevationDeg:
                Math.round(
                  Cesium.Math.toDegrees(state.orbit.elevationRad) * 100,
                ) / 100,
              rangeM: Math.round(state.orbit.rangeM * 10) / 10,
            }
          : null,
      };
    },

    /** 跟随态模型诊断（`?verify=1` 的应用内逐型实飞验收用，纯读）。 */
    trackedModelStats() {
      const t = flightState.tracking || {};
      const m = t.model;
      const pose = t.poseDriver;
      const hinge = t.flapDriver;
      return {
        icao: t.icao || null,
        loading: !!t.modelLoading,
        hasModel: !!m,
        ready: !!m?.ready,
        modelUrl: m?._gevTrackingUrl || null,
        family: m?._gevFamily || null,
        nearFamily: m?._gevNearFamily || null,
        poseUrl: m?._gevPoseUrl || null,
        poseError: m?._gevPoseError || null,
        specKey: m?._gevSpecKey || null,
        activeAnimations: m?.activeAnimations?.length ?? 0,
        sceneNodes: countModelNodes(m),
        poseNodes: pose?.nodeCount ?? 0,
        poseAnims: pose?.animNames?.length ?? 0,
        spinnerCount: pose?.spinnerCount ?? 0,
        spinnerStats: pose?.spinnerStats ?? null,
        spinnerNames: pose?.spinnerNames ?? [],
        spinnerDropped: pose?.spinnerDropped ?? [],
        gearHiddenCount: pose?.gearHiddenCount ?? 0,
        flapNodes: pose?.flapChannels?.reduce((s, a) => s + a.nodes, 0) ?? 0,
        slatNodes: pose?.slatChannels?.reduce((s, a) => s + a.nodes, 0) ?? 0,
        slatBound: pose?.slatBound ?? 0,
        slatPartsBound: pose?.slatPartsBound ?? 0,
        flapBound: pose?.flapBound ?? 0,
        flapDropped: pose?.flapDropped?.slice(0, 12) ?? [],
        flapDroppedCount: pose?.flapDropped?.length ?? 0,
        poseDroppedCount: pose?.poseDropped?.length ?? 0,
        poseDropped: pose?.poseDropped?.slice(0, 24) ?? [],
        conflictDroppedCount: pose?.conflictDropped?.length ?? 0,
        spoilerChannels: pose?.spoilerChannels ?? [],
        flapChannelNames: [
          ...(pose?.flapChannels || []).map((a) => a.name),
          ...(pose?.slatChannels || []).map((a) => a.name),
        ],
        poseGearChannels: pose?.gearChannels ?? [],
        gearValue: Number.isFinite(t.gearValue) ? t.gearValue : null,
        flapsValue: Number.isFinite(t.flapsValue) ? t.flapsValue : null,
        gearOverride:
          t.gearOverride === null || t.gearOverride === undefined
            ? null
            : Number(t.gearOverride),
        flapsOverride:
          t.flapsOverride === null || t.flapsOverride === undefined
            ? null
            : Number(t.flapsOverride),
        hingePanels: hinge?.panelCount ?? 0,
        hingeDiagnostics: t.hingeDiagnostics ?? hinge?.diagnostics ?? null,
        renderError: m?._renderError || null,
      };
    },

    /** Resolve a shared Follow target only against the latest accepted refresh.
     *  Callers may pass `null`/`undefined` instead of an options object (share links
     *  without a refresh token do this); treat it as "no signal, default origin". */
    async resolveTrackingRestoreTarget(icao24, options = {}) {
      const { signal = null, origin = 'share-restore' } = options || {};
      if (signal?.aborted)
        return {
          status: 'cancelled',
          reason: String(signal.reason || 'aborted'),
        };
      const id = _normalizeTrackedIcao(icao24);
      if (!id) return { status: 'missing', reason: 'invalid-target' };
      const outcome = flightState.store.feed._lastTrackingRefreshOutcome;
      if (outcome.status !== 'accepted') {
        return {
          status: 'source-unavailable',
          reason: 'OpenSky snapshot unavailable',
          refreshEpoch: outcome.epoch,
          source: outcome.source,
          coverage: outcome.coverage,
        };
      }
      if (!outcome.ids.has(id)) {
        return {
          status: 'missing',
          reason: 'target-absent-from-snapshot',
          refreshEpoch: outcome.epoch,
          source: outcome.source,
          coverage: outcome.coverage,
        };
      }
      if (signal?.aborted)
        return {
          status: 'cancelled',
          reason: String(signal.reason || 'aborted'),
        };
      const followed = trackById(id, { origin });
      return followed
        ? {
            status: 'found',
            refreshEpoch: outcome.epoch,
            source: outcome.source,
            coverage: outcome.coverage,
          }
        : {
            status: 'source-unavailable',
            reason: 'target-not-renderable',
            refreshEpoch: outcome.epoch,
          };
    },

    /**
     * 验收用近景跟拍：把当前跟随帧切到指定 ENU 半径（不改变选中态）。
     * upFactor < 0 时从机腹下方看，专门验收襟翼/起落架下表面；
     * 默认 0.55 仍是原俯视机位。
     */
    zoomTrackedModel(rangeM = 60, upFactor = 0.55) {
      const entity = flightState.tracking.entity;
      if (!entity || !flightState._viewer) return false;
      const range = Math.max(8, Number(rangeM) || 60);
      const up = Math.max(-0.95, Math.min(1.6, Number(upFactor) || 0.55));
      const offset = new Cesium.Cartesian3(
        -range * 0.9,
        -range * 0.9,
        range * up,
      );
      flightState.tracking.cameraFrameStop?.();
      flightState._viewer.trackedEntity = entity;
      flightState.tracking.cameraFrameStop =
        applyTrackedCameraFrame(flightState._viewer, entity, offset) || null;
      return true;
    },

    /** 验收用：锁定襟翼百分比（null 恢复按飞行状态自动），返回面板数。 */
    setTrackedFlaps(percent) {
      const override =
        percent === null || percent === undefined
          ? null
          : Math.min(1, Math.max(0, Number(percent) || 0));
      flightState.tracking.flapsOverride = override;
      const p = override ?? 0;
      const hinge = flightState.tracking.flapDriver;
      if (hinge) {
        hinge.setPercent(p);
        return hinge.panelCount;
      }
      const pose = flightState.tracking.poseDriver;
      if (pose?.setLiftPercent) {
        pose.setLiftPercent(p);
        const ch = [...(pose.flapChannels || []), ...(pose.slatChannels || [])];
        return ch.reduce((s, a) => s + a.nodes, 0);
      }
      return 0;
    },

    /** 验收用：锁定起落架收放值（0 收起 / 1 放下），传 null 恢复自动。 */
    setTrackedGear(value) {
      if (value === null || value === undefined) return clearTrackedGear();
      const v = Math.min(1, Math.max(0, Number(value)));
      if (!Number.isFinite(v)) return false;
      flightState.tracking.gearOverride = v;
      flightState.tracking.gearValue = v;
      const pose = flightState.tracking.poseDriver;
      pose?.setState?.({
        gear: v,
        flaps: flightState.tracking.flapsValue ?? 0,
        onGround: flightState.tracking.grounded === true,
        altAglM: flightState.tracking.altitudeAglM ?? 0,
        steer: 0,
        doors: 0,
      });
      return true;
    },

    /** 验收用：起落架节点在模型根空间的实际位置（判定收放极性与偏转）。 */
    trackedGearNodePositions() {
      return flightState.tracking.poseDriver?.gearNodePositions?.() || [];
    },

    /** 验收用：当前铰链面板的节点矩阵快照。 */
    trackedHingeSnapshot() {
      return (
        flightState.tracking.flapDriver?.snapshot?.() ||
        flightState.tracking.poseDriver?.liftSnapshot?.() ||
        []
      );
    },

    /** Reapply the canonical follow frame without recreating the selected flight. */
    refocusTrackedById(icao24, { origin = 'programmatic' } = {}) {
      if (
        !icao24 ||
        flightState._cockpitContactMode ||
        !flightState._viewer ||
        !flightState.tracking.entity
      )
        return false;
      let id = String(icao24).trim();
      if (!flightState.fleetView.billboards.has(id)) id = id.toLowerCase();
      if (
        id !== flightState.tracking.icao ||
        !flightState._viewer.entities?.contains?.(
          flightState.tracking.entity,
        ) ||
        flightState._viewer.trackedEntity !== flightState.tracking.entity
      )
        return false;
      flightState.tracking.cameraFrameStop?.();
      flightState._viewer.camera.cancelFlight();
      flightState._viewer.trackedEntity = flightState.tracking.entity;
      flightState.tracking.cameraFrameStop =
        applyTrackedCameraFrame(
          flightState._viewer,
          flightState.tracking.entity,
          flightState.tracking.entity.viewFrom,
        ) || null;
      parts.tracking._publishTrackedSelection(id, origin);
      return true;
    },

    /**
     * Stop tracking the currently followed aircraft (no-op if none).
     * @returns {boolean} Always true.
     */
    stopTracking({ origin = 'programmatic' } = {}) {
      parts.tracking._cancelPendingTrackingRestore();
      parts.tracking._clearTracking(false, { origin });
      return true;
    },

    cancelPendingTrackingRestore() {
      parts.tracking._cancelPendingTrackingRestore();
    },

    /**
     * Describe the currently tracked aircraft at its dead-reckoned position.
     * @returns {{icao24: string, callsign: string|null, latitude: number, longitude: number, altitudeM: number, velocityMps: number|null, track: number|null, verticalRateMps: number|null}|null}
     *   Tracked aircraft info, or null when nothing is tracked.
     */
    getTrackedInfo() {
      if (!flightState.tracking.icao) return null;
      const described = _describeFlight(flightState.tracking.icao);
      if (!described) return null;
      const { position, ...rest } = described;
      return rest;
    },

    /**
     * Return the current aircraft as a Context subject without changing
     * tracking or camera ownership.
     * @returns {{layerId: string, id: string, label: string, position: Cesium.Cartesian3}|null}
     *   Detached subject descriptor, or null when no aircraft is tracked.
     */
    getTrackedSubject() {
      if (!flightState.tracking.icao) return null;
      const described = _describeFlight(flightState.tracking.icao);
      if (!described?.position) return null;
      return {
        layerId: 'flights',
        id: described.icao24,
        // Same label chain as getNearby/getDetectableObjects: a callsign-less
        // contact reads as its registration, never as the raw ICAO hex.
        label:
          described.callsign ||
          _toCleanText(described.registration) ||
          described.icao24,
        position: Cesium.Cartesian3.clone(described.position),
      };
    },

    ...(FOCUS_EVIDENCE_DEV
      ? {
          __focusEvidence: Object.freeze({
            setAircraft: parts.evidence._setFocusEvidenceAircraft,
            moveAircraft: parts.evidence._moveFocusEvidenceAircraft,
            snapshot: parts.evidence._focusEvidenceSnapshot,
            setTuning({ focus = {}, horizon = {} } = {}) {
              return {
                focus: setFocusDeemphasisParams(focus),
                horizon: setAircraftRecessionParams(horizon),
              };
            },
            getTuning() {
              return {
                focus: { ...getFocusDeemphasisParams() },
                horizon: { ...getAircraftRecessionParams() },
              };
            },
            takeFrameClock(startMs = 1_000_000_000) {
              if (!flightState._viewer || !Number.isFinite(startMs))
                return { ok: false, nowMs: null };
              flightState._viewer.useDefaultRenderLoop = false;
              setFocusEvidenceNowMs(startMs);
              flightState._lastFleetTickMs = startMs - FLEET_DR_INTERVAL_MS;
              // Cross a browser task boundary, then close Cesium's pending-loop
              // latch. Any already-queued callback still observes the false gate,
              // while manual evidence renders can begin without waiting on VSYNC.
              return new Promise((resolve) =>
                setTimeout(() => {
                  if (flightState._viewer?._cesiumWidget)
                    flightState._viewer._cesiumWidget._renderLoopRunning = false;
                  resolve({ ok: true, nowMs: startMs });
                }, 0),
              );
            },
            advanceFrameClock(deltaMs = FLEET_DR_INTERVAL_MS) {
              return advanceFocusEvidenceNowMs(deltaMs);
            },
            releaseFrameClock() {
              setFocusEvidenceNowMs(null);
              if (flightState._viewer)
                flightState._viewer.useDefaultRenderLoop = true;
            },
          }),
        }
      : {}),

    /** R5：选中详情卡数据 seam（_describeFlight 全字段，含 coast/squawk/route）。 */
    getTrackedDetail() {
      if (!flightState.tracking.icao) return null;
      return _describeFlight(flightState.tracking.icao);
    },

    /**
     * R3 verification surface: the STANDALONE tracked model (fleet inventory
     * releases the fleet slot on track handoff, so the tracked plane's asset
     * decision is only observable here).
     */
    getTrackedModelInfo() {
      const icao24 = flightState.tracking.icao;
      if (!icao24) return null;
      const record = flightState.store.records.data.get(icao24);
      const spec = record ? parts.rendering._modelSpec(record, icao24) : null;
      const m = flightState.tracking.model;
      const ent = flightState.tracking.entity;
      const alpha =
        ent?.billboard?.color?.getValue?.(
          flightState._viewer?.clock?.currentTime,
        )?.alpha ?? 0;
      return {
        icao24,
        modelKey: spec?.modelKey ?? null,
        url: m?.url || spec?.url || null,
        loadedUrl: m?._gevTrackingUrl ?? null,
        baseUrl: spec?.baseUrl ?? null,
        liveryTex: spec?.liveryTex ?? null,
        liveryMode: spec?.liveryMode ?? null,
        shaderAttached: Boolean(m?.customShader),
        liveried: Boolean(spec?.livery),
        liveryGuess: Boolean(spec?.liveryGuess),
        selectedBase: Boolean(spec?.selectedBase),
        exact: Boolean(spec?.exact),
        approximate: Boolean(spec?.approximate),
        noUv: Boolean(spec?.noUv),
        ready: typeof m?.ready === 'boolean' ? m.ready : null,
        visible: m ? m.show !== false : false,
        // Tracked pose seam: the renderer writes these on the record each
        // frame, so a runtime check can distinguish "banked" from "not yet
        // rendered" without reading Cesium internals.
        turnRateDps: Number.isFinite(record?.turnRateDps)
          ? record.turnRateDps
          : null,
        pitchDeg: Number.isFinite(record?.attitudePitchDeg)
          ? record.attitudePitchDeg
          : null,
        rollDeg: Number.isFinite(record?.attitudeRollDeg)
          ? record.attitudeRollDeg
          : null,
        // 追踪实体 billboard 是模型加载期/失败期的兜底视觉（无 UV/404 三级降级）。
        iconVisible: Boolean(ent && ent.show !== false && alpha > 0.01),
        tracked: true,
      };
    },

    /** 只读诊断：追踪模型的最终矩阵/原点，用于核对灯光锚点是否同系。 */
    getTrackedModelMatrix() {
      const m = flightState.tracking.model;
      if (!m || !m.modelMatrix) return null;
      const t = Cesium.Matrix4.getTranslation(
        m.modelMatrix,
        new Cesium.Cartesian3(),
      );
      return {
        url: m.url || null,
        scale: Number(m.scale) || 1,
        translation: { x: t.x, y: t.y, z: t.z },
        matrix: Array.from(m.modelMatrix),
      };
    },

    /** 只读诊断：追踪飞机当前灯组世界坐标 + 模型矩阵原点，用于核对贴合。 */
    getTrackedLightInfo() {
      const info = parts.rendering.trackedLightInfo();
      const m = flightState.tracking.model;
      const t = m?.modelMatrix
        ? Cesium.Matrix4.getTranslation(m.modelMatrix, new Cesium.Cartesian3())
        : null;
      return info
        ? {
            ...info,
            translation: t ? { x: t.x, y: t.y, z: t.z } : null,
          }
        : null;
    },
  };
}
