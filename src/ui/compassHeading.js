/**
 * 地图指南针角度模型（纯函数，无 DOM 依赖）。
 *
 * Cesium 相机 `heading` 以弧度计：0 = 正北，正方向朝东（俯视地图时顺时针）。
 * 表盘要让红色北针始终指向世界北方，因此表盘旋转量取 `-heading`。
 */

const FULL_TURN_DEG = 360;

/** 把相机 heading（弧度）归一化为 [0, 360) 度，保留 0.1° 分辨率。 */
export function normalizeCompassHeading(headingRad) {
  const rad = Number(headingRad);
  if (!Number.isFinite(rad)) return 0;
  const raw = ((rad * 180) / Math.PI) % FULL_TURN_DEG;
  const positive = raw < 0 ? raw + FULL_TURN_DEG : raw;
  const rounded = Math.round(positive * 10) / 10;
  return rounded === 0 || rounded >= FULL_TURN_DEG ? 0 : rounded;
}

/** 指南针表盘的 CSS 旋转角度（顺时针为正）：相机朝东 90° 时北针转至左侧。 */
export function compassDialRotationDeg(headingDeg) {
  const value = Number(headingDeg);
  if (!Number.isFinite(value)) return 0;
  const normalized = ((value % FULL_TURN_DEG) + FULL_TURN_DEG) % FULL_TURN_DEG;
  const rounded = Math.round(normalized * 10) / 10;
  return rounded === 0 || rounded >= FULL_TURN_DEG ? 0 : -rounded;
}

/** 工具栏读数：三位数朝向角，如 0° → “000°”、90° → “090°”。 */
export function formatCompassHeading(headingDeg) {
  const value = Number(headingDeg);
  const normalized = Number.isFinite(value)
    ? ((Math.round(value) % FULL_TURN_DEG) + FULL_TURN_DEG) % FULL_TURN_DEG
    : 0;
  return `${String(normalized).padStart(3, '0')}°`;
}
