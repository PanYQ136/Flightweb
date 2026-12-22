import * as Cesium from 'cesium';

/**
 * Owner for one tracked-aircraft session: target identity, entity/model,
 * trail resources, pending restore and in-flight generation guards.
 *
 * It is deliberately separate from FleetViewState: fleet data is shared by
 * every billboard, while this object describes the single followed contact.
 */
export function createTrackingSession() {
  return {
    /** @type {string|null} */
    icao: null,
    /** @type {import('cesium').Entity|null} */
    entity: null,
    /** @type {(() => void)|null} */
    cameraFrameStop: null,
    /** @type {import('cesium').Model|null} */
    model: null,
    modelGen: 0,
    modelLoading: false,
    /** 本次跟踪是否已为“规格变化”重载过一次，防止来回抖动。 */
    specReloaded: false,
    /**
     * 姿态驱动器（aircraftPose.createPoseDriver），仅近景 FSLTL 机型挂载。
     * Cesium 官方 ModelNode 外部驱动：不播 glTF 内置动画，按 simvar 采样写 node.matrix。
     * @type {object|null}
     */
    poseDriver: null,
    /** 驱动器对应的 spec key，型号/涂装切换时作废 */
    poseSpecKey: null,
    /** 上一帧时间戳（ms），用于 dt 累加动画相位 */
    poseLastMs: 0,
    /**
     * 起落架归一化位置 0=收上 1=放下。按 7 s 满行程限速逼近目标，
     * 避免跨 900 m 门限时一帧瞬移（真实机型约 6–10 s）。
     * @type {number|null}
     */
    gearValue: null,
    /** @type {string|null} */
    modelFailIcao: null,
    modelFailCount: 0,
    modelRetryAtMs: 0,
    /** @type {(() => void)|null} */
    modelPreUpdateRemove: null,
    /** @type {(() => void)|null} */
    entityChangedRemove: null,
    /** @type {import('cesium').Cartesian3} */
    posHolder: new Cesium.Cartesian3(),
    /** @type {import('cesium').Cartesian3} */
    trailPos: new Cesium.Cartesian3(),
    /** @type {import('cesium').Cartesian3} */
    visualPos: new Cesium.Cartesian3(),
    courseMs: 0,
    lastRotation: 0,
    zoomLatchIcao: null,
    zoomLatched: false,
    intentGeneration: 0,
    /** @type {object|null} */
    pendingRestore: null,
    /** @type {import('cesium').PolylineCollection|object|null} */
    trail: null,
    /** @type {Array<import('../../../render/trailPath.js').TrailFix>} */
    trailFixes: [],
    /** Last fix the static body currently ends on (head anchor). */
    /** @type {import('../../../render/trailPath.js').TrailFix|null} */
    trailBodyEndFix: null,
    /** Feed time of trailBodyEndFix, used to avoid rebuilding every frame. */
    trailBodyEndTimeSec: null,
    /** A new fix/backfill landed and the body must be rebuilt. */
    trailBodyDirty: false,
    /**
     * Incremented after every synchronous body/end-fix update or reset.
     * Lets trailScrub invalidate its screen cache before copying scrubPath.
     */
    trailBodyVersion: 0,
    /** Cesium preRender unsubscribe for the body-clock check. */
    /** @type {(() => void)|null} */
    trailPreRenderRemove: null,
    trailFrameLastMs: 0,
    /** @type {import('cesium').Entity|null} */
    trailHeadEntity: null,
    trailHeadSeq: 0,
    trailBackfillToken: 0,
    /**
     * Rendered body path for the trail-scrub hit test. These arrays are
     * index-aligned; times/speeds are nearest-fix metadata, not re-sampled
     * geometry. Cleared with the trail.
     * @type {import('cesium').Cartesian3[]}
     */
    trailPathPositions: [],
    /** @type {number[]} */
    trailPathHeights: [],
    /** @type {Array<number|null>} */
    trailPathTimes: [],
    /** @type {Array<number|null>} */
    trailPathSpeeds: [],
    /**
     * 7-point trail scrub interaction state. Created lazily by trailScrub.js
     * so tracking.js can guard its normal click path without importing it.
     * @type {object|null}
     */
    scrub: null,
  };
}
