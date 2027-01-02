/**
 * 详情卡 3D 机模 —— 相机适配与数值口径（纯函数；不依赖 three / Cesium）。
 *
 * 口径与《FlightWeb × three.js 落地手册》一致：
 *   - 场景 1 单位 = 1 米，模型包围球半径 r；
 *   - 相机竖直 FOV，适配距离 d = margin · r / sin(min(vFov, hFov) / 2)，
 *     其中 hFov = 2·atan(tan(vFov/2) · aspect)；
 *   - 显示比例只认 spec.scale（与 src/view/trackedCamera.js 的
 *     trackedModelDisplayScale 同口径），禁止按像素放大/缩小模型。
 */

export const DEFAULT_FOV_DEG = 35;
export const DEFAULT_FIT_MARGIN = 1.15;
export const DPR_CAP_DEFAULT = 2;
export const DPR_CAP_LOW_END = 1.5;
export const LOW_END_MEMORY_GB = 4;
export const LOW_END_CORES = 4;

const DEG2RAD = Math.PI / 180;

const finitePositive = (value) => Number.isFinite(value) && value > 0;

const positiveOr = (value, fallback) =>
  finitePositive(value) ? value : fallback;

/**
 * 水平视场角（度）：hFov = 2·atan(tan(vFov/2) · aspect)。
 *
 * @param {number} [fovDeg=35] 竖直 FOV（度）。
 * @param {number} [aspect=1] 视口宽高比（w / h）。
 * @returns {number} 水平 FOV（度）。
 */
export function horizontalFovDeg(fovDeg = DEFAULT_FOV_DEG, aspect = 1) {
  const fov = positiveOr(fovDeg, DEFAULT_FOV_DEG);
  const asp = positiveOr(aspect, 1);
  return (2 * Math.atan(Math.tan((fov * DEG2RAD) / 2) * asp)) / DEG2RAD;
}

/**
 * 包围球适配距离（米）。
 *
 * @param {number} radiusM 包围球半径（米）。
 * @param {number} [fovDeg=35] 竖直 FOV（度）。
 * @param {number} [aspect=1] 视口宽高比。
 * @param {number} [margin=1.15] 留边系数。
 * @returns {number} 相机到包围球心的距离；非法半径返回 0。
 */
export function fitDistance(
  radiusM,
  fovDeg = DEFAULT_FOV_DEG,
  aspect = 1,
  margin = DEFAULT_FIT_MARGIN,
) {
  if (!finitePositive(radiusM)) return 0;
  const fov = positiveOr(fovDeg, DEFAULT_FOV_DEG);
  const asp = positiveOr(aspect, 1);
  const m = positiveOr(margin, DEFAULT_FIT_MARGIN);
  const limitingFov = Math.min(fov, horizontalFovDeg(fov, asp));
  const sinHalf = Math.sin((limitingFov * DEG2RAD) / 2);
  if (!(sinHalf > 0)) return 0;
  return (m * radiusM) / sinHalf;
}

/**
 * 相机适配全套：距离 + 近/远裁剪面。
 *
 * near = max(0.01, d/100)，far = d·10（与手册 §2.6 一致）。
 *
 * @param {{radiusM?: number, fovDeg?: number, aspect?: number, margin?: number}} [options]
 * @returns {{fovDeg: number, aspect: number, distance: number, near: number, far: number}}
 */
export function fitView({
  radiusM,
  fovDeg = DEFAULT_FOV_DEG,
  aspect = 1,
  margin = DEFAULT_FIT_MARGIN,
} = {}) {
  const fov = positiveOr(fovDeg, DEFAULT_FOV_DEG);
  const asp = positiveOr(aspect, 1);
  const distance = fitDistance(radiusM, fov, asp, margin);
  const near = distance > 0 ? Math.max(0.01, distance / 100) : 0.1;
  const far = distance > 0 ? distance * 10 : 1000;
  return { fovDeg: fov, aspect: asp, distance, near, far };
}

/**
 * 距离 d 处每米占多少 CSS 像素（竖直方向）：H / (2·d·tan(fov/2))。
 *
 * @param {number} viewportHeightPx 视口高度（CSS px）。
 * @param {number} distanceM 相机到目标的距离（米）。
 * @param {number} [fovDeg=35] 竖直 FOV（度）。
 * @returns {number}
 */
export function pixelsPerMeter(
  viewportHeightPx,
  distanceM,
  fovDeg = DEFAULT_FOV_DEG,
) {
  if (!finitePositive(viewportHeightPx) || !finitePositive(distanceM)) return 0;
  const fov = positiveOr(fovDeg, DEFAULT_FOV_DEG);
  return viewportHeightPx / (2 * distanceM * Math.tan((fov * DEG2RAD) / 2));
}

/**
 * 设备 DPR 上限：deviceMemory ≤ 4GB 或 hardwareConcurrency ≤ 4 核 → 1.5，否则 2。
 *
 * @param {{deviceMemory?: number, hardwareConcurrency?: number}} [env]
 * @returns {number}
 */
export function dprCapFor({ deviceMemory, hardwareConcurrency } = {}) {
  const lowMemory =
    Number.isFinite(deviceMemory) && deviceMemory <= LOW_END_MEMORY_GB;
  const lowCores =
    Number.isFinite(hardwareConcurrency) &&
    hardwareConcurrency <= LOW_END_CORES;
  return lowMemory || lowCores ? DPR_CAP_LOW_END : DPR_CAP_DEFAULT;
}

/**
 * 实际使用的像素比 = min(devicePixelRatio, cap)，非法值回退 1。
 *
 * @param {number} devicePixelRatio
 * @param {number} [cap=2]
 * @returns {number}
 */
export function pickPixelRatio(devicePixelRatio, cap = DPR_CAP_DEFAULT) {
  const dpr = finitePositive(devicePixelRatio) ? devicePixelRatio : 1;
  const limit = finitePositive(cap) ? cap : DPR_CAP_DEFAULT;
  return Math.min(dpr, limit);
}

/**
 * 跟随机 / 详情卡共用的显示比例口径（与 trackedModelDisplayScale 相同）：
 * 有限正数原样返回，否则回退 1。
 *
 * @param {number} baseScale
 * @returns {number}
 */
export function resolveDisplayScale(baseScale) {
  return finitePositive(baseScale) ? baseScale : 1;
}

/**
 * 三轴包围盒尺寸（米）与 spec 真实尺寸的最大相对误差。
 * 资产约定：机头 −X → x=length；y=height；z=span。
 *
 * @param {{x?: number, y?: number, z?: number}|null} size 包围盒三轴尺寸。
 * @param {{lengthM?: number, spanM?: number, heightM?: number}|null} spec
 * @returns {{length: number|null, height: number|null, span: number|null, max: number|null}}
 */
export function scaleErrorRatio(size, spec) {
  const pairs = [
    ['length', 'x', 'lengthM'],
    ['height', 'y', 'heightM'],
    ['span', 'z', 'spanM'],
  ];
  const out = { length: null, height: null, span: null, max: null };
  let worst = 0;
  let any = false;
  for (const [label, axis, specKey] of pairs) {
    const actual = Number(size?.[axis]);
    const expected = Number(spec?.[specKey]);
    if (!(finitePositive(actual) && finitePositive(expected))) continue;
    const ratio = Math.abs(actual - expected) / expected;
    out[label] = ratio;
    any = true;
    if (ratio > worst) worst = ratio;
  }
  if (any) out.max = worst;
  return out;
}
