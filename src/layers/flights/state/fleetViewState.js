/**
 * Owner for the civil-flight view side:
 * - billboard collection and per-aircraft billboard lookup;
 * - model collection, pending loads and generation guards;
 * - presentation caches (specs, livery misses, display course, trail history).
 *
 * This module holds data only. Cesium construction and rendering stay in the
 * rendering/lifecycle parts until the adapter is extracted.
 */
export function createFleetViewState() {
  return {
    /** @type {import('cesium').BillboardCollection|null} */
    billboardCollection: null,
    /** @type {Map<string, import('cesium').Billboard>} */
    billboards: new Map(),
    /** P1-1 远视角聚合：独立 collection + 被收编的 icao 集合（纯展示层）。 */
    /** @type {import('cesium').BillboardCollection|null} */
    clusterCollection: null,
    /** @type {Map<string, true>} */
    clusterMembers: new Map(),
    lastClusterMs: 0,
    /** @type {import('cesium').PrimitiveCollection|null} */
    modelCollection: null,
    /** @type {Map<string, import('cesium').Model>} */
    models: new Map(),
    /** @type {Set<string>} */
    modelPending: new Set(),
    /** @type {Map<string, string>} */
    modelPendingSpec: new Map(),
    /** @type {Map<string, number>} */
    modelGen: new Map(),
    modelEpoch: 0,
    models3dEnabled: true,
    models3dMode: 'proximity',
    /** R4 海拔触发 / R10 俯视第二触发的迟滞状态（每 preRender 更新）。 */
    view3d: false,
    view3dTopdown: false,
    lastModelCapWarnMs: 0,
    planeModelLoaded: false,
    /** @type {import('cesium').Model|null} */
    preloadModel: null,
    specCache: new Map(),
    liveryMisses: new Set(),
    /** R6：选中态已重试过的 404 涂装 URL（每 URL 一次）。 */
    selectedLiveryRetried: new Set(),
    /** @type {Map<string, { fails: number, backoffUntil: number }>} per-URL load backoff (G6) */
    modelFailures: new Map(),
    liveryProbeStarted: false,
    /** @type {WeakMap<object, number>} */
    billboardLimbScale: new WeakMap(),
    /** P1-1 当前生效的机队图标边长（px），按相机高度分档；null=尚未计算。 */
    iconPx: null,
    /** @type {Map<string, Array<{ time: import('cesium').JulianDate, position: import('cesium').Cartesian3 }>>} */
    positionHistory: new Map(),
    displayCourse: new Map(),
    cullPositions: new Map(),
    detectionObjects: new Map(),
  };
}
