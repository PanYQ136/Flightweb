/**
 * R9 视角控件的几何约束（纯函数，无 Cesium 依赖，可单测）。
 *
 * 从椭球高 h 看地球，地平线方向只偏离天底 asin(R / (R + h))。Cesium 的
 * camera.pitch 从**水平面**量：−90° = 正对天底，0 = 看向地平线。所以视线
 * 中心离天底的角距 = 90° − |pitch|，它必须小于地平线弧，视线才会落在地球上。
 * 固定的 −45° 俯角在高空必然"看向星空"：12,000 km（本工程初始机位）上地球
 * 只占天底两侧约 20.3°，−45° 的视线中心落在地球外面，整屏只剩星空，且按钮
 * 随后卡在 follow（未选中飞机）无法回到俯视。
 */

const WGS84_EQUATORIAL_RADIUS_M = 6378137;

/** 目标斜视角：低空的标准值（相对水平面 −45°，即离天底 45°）。 */
export const OBLIQUE_PITCH_RAD = -Math.PI / 4;

/**
 * 取地平线弧的一部分（60%）：视线中心稳定落在地球内（不擦着地平线），
 * 同时保证一定先碰到地面而不是飞出地球。
 */
const HORIZON_FRACTION = 0.6;

/**
 * 给定相机椭球高时"视线中心仍在地球上"的斜视俯仰角。
 * 约 225 km 以下与标准 −45° 相同；越高越接近天底，全球视角约 −77.8°。
 * @param {number} heightM 相机椭球高（米）。
 * @returns {number} 俯仰角（弧度，−π/2 = 天底，0 = 地平线）。
 */
export function safeObliquePitch(heightM) {
  const h = Number.isFinite(heightM) && heightM > 0 ? heightM : 0;
  const horizon = Math.asin(
    Math.min(1, WGS84_EQUATORIAL_RADIUS_M / (WGS84_EQUATORIAL_RADIUS_M + h)),
  );
  const fromNadir = Math.min(
    Math.abs(OBLIQUE_PITCH_RAD),
    horizon * HORIZON_FRACTION,
  );
  return -Math.PI / 2 + fromNadir;
}
