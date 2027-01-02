/**
 * 3D 姿态仪表 —— 纯函数层（不依赖 three / Cesium）。
 *
 * 数据诚实口径：
 *  - reported：只有数据源显式提供 pitch/roll 时才允许（实时 ADS-B 不提供，
 *    实验室里仅作为「注入姿态（测试）」演示）；
 *  - track：实时默认模式，只显示航向带、升降率、轨迹角与估算坡度，不显示
 *    实测俯仰/坡度，绝不用推重比/爬升率伪造俯仰角。
 */

export const FPM_PER_MPS = 196.850394;
export const DEFAULT_FOV_DEG = 35;
export const GRAVITY_MPS2 = 9.80665;
export const MAX_VS_FPM = 6000;

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const finite = (v) => typeof v === 'number' && Number.isFinite(v);
const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

export function normalizeHeading(deg) {
  if (!finite(deg)) return 0;
  return ((deg % 360) + 360) % 360;
}

export function headingDeltaDeg(fromDeg, toDeg) {
  return ((toDeg - fromDeg + 540) % 360) - 180;
}

/** 帧率无关角度平滑：x += delta * (1 − e^(−dt/τ))。 */
export function smoothAngleDeg(prevDeg, targetDeg, dtSec, tauSec = 0.12) {
  if (!finite(prevDeg)) return normalizeHeading(targetDeg);
  if (!finite(targetDeg)) return normalizeHeading(prevDeg);
  const dt = finite(dtSec) ? Math.max(0, dtSec) : 0;
  const tau = finite(tauSec) && tauSec > 0 ? tauSec : 0.12;
  const alpha = 1 - Math.exp(-dt / tau);
  return normalizeHeading(
    prevDeg + headingDeltaDeg(prevDeg, targetDeg) * alpha,
  );
}

/** 每米对应的像素数 f = H / (2·tan(fov/2))。 */
export function focalPx(heightPx, fovDeg = DEFAULT_FOV_DEG) {
  if (!finite(heightPx) || heightPx <= 0) return 0;
  const fov = finite(fovDeg) && fovDeg > 0 ? fovDeg : DEFAULT_FOV_DEG;
  return heightPx / (2 * Math.tan((fov * DEG2RAD) / 2));
}

/** 地平线屏幕 Y（屏幕 y 向下，俯仰 θ>0 抬头时地平线下移）。 */
export function horizonScreenY(heightPx, pitchDeg, fovDeg = DEFAULT_FOV_DEG) {
  const pitch = finite(pitchDeg) ? pitchDeg : 0;
  return heightPx / 2 + focalPx(heightPx, fovDeg) * Math.tan(pitch * DEG2RAD);
}

/** 俯仰梯 p 的屏幕 Y：中心线 y = H/2 − f·tan(p − θ)。 */
export function pitchLadderScreenY(
  heightPx,
  ladderDeg,
  pitchDeg,
  fovDeg = DEFAULT_FOV_DEG,
) {
  const p = finite(ladderDeg) ? ladderDeg : 0;
  const pitch = finite(pitchDeg) ? pitchDeg : 0;
  return (
    heightPx / 2 - focalPx(heightPx, fovDeg) * Math.tan((p - pitch) * DEG2RAD)
  );
}

/** 航向带某刻度在宽度 W 中的像素 X（中心为当前航向）。 */
export function headingTickX(
  widthPx,
  tickHeadingDeg,
  currentHeadingDeg,
  pxPerDeg = 4,
) {
  if (!finite(widthPx)) return 0;
  const delta = headingDeltaDeg(currentHeadingDeg, tickHeadingDeg);
  return widthPx / 2 + delta * pxPerDeg;
}

/**
 * 生成当前航向附近的航向带刻度（含跨 350°→10° 连续展开）。
 * @returns {{heading:number, deltaDeg:number, xPct:number, major:boolean, label:string}[]}
 */
export function headingTapeTicks(
  currentHeadingDeg,
  { spanDeg = 70, stepDeg = 5 } = {},
) {
  const heading = normalizeHeading(currentHeadingDeg);
  const span = finite(spanDeg) && spanDeg > 0 ? spanDeg : 70;
  const step = finite(stepDeg) && stepDeg > 0 ? stepDeg : 5;
  const start = Math.floor((heading - span / 2) / step) * step;
  const ticks = [];
  for (let k = 0; k < Math.ceil(span / step) + 3; k += 1) {
    const raw = start + k * step;
    const tickHeading = normalizeHeading(raw);
    const delta = headingDeltaDeg(heading, tickHeading);
    if (Math.abs(delta) > span / 2 + 1e-6) continue;
    const rounded = Math.round(tickHeading);
    ticks.push({
      heading: tickHeading,
      deltaDeg: delta,
      xPct: 50 + (delta / span) * 100,
      major: Math.round(tickHeading) % 30 === 0,
      label: `${String(rounded).padStart(3, '0')}°`,
    });
  }
  ticks.sort((a, b) => a.deltaDeg - b.deltaDeg);
  return ticks;
}

export function verticalSpeedFpm(vsMps) {
  return finite(vsMps) ? vsMps * FPM_PER_MPS : 0;
}

/** 垂直速率指针角度 ∈ [−60°, +60°]，对应 ±6000 fpm。 */
export function verticalSpeedAngleDeg(vsMps, maxFpm = MAX_VS_FPM) {
  const fpm = verticalSpeedFpm(vsMps);
  const limit = finite(maxFpm) && maxFpm > 0 ? maxFpm : MAX_VS_FPM;
  return clamp(fpm / limit, -1, 1) * 60;
}

/** 轨迹角 γ = atan(vs / max(gs, 1))。 */
export function flightPathAngleDeg(vsMps, gsMps) {
  if (!finite(vsMps) || !finite(gsMps)) return 0;
  return Math.atan2(vsMps, Math.max(gsMps, 1)) * RAD2DEG;
}

/** 转弯估算坡度 φ = atan(gs·ω / g)，ω 为转弯率（°/s）。 */
export function estimatedBankDeg(gsMps, turnRateDegPerSec) {
  if (!finite(gsMps) || !finite(turnRateDegPerSec)) return 0;
  const omega = turnRateDegPerSec * DEG2RAD;
  return Math.atan((gsMps * omega) / GRAVITY_MPS2) * RAD2DEG;
}

/**
 * 汇总姿态输入。track 模式绝不返回实测 pitch/roll 字段（pitchDeg=null），
 * 只给出估算坡度与轨迹角。
 */
export function computeAttitude(input = {}) {
  const mode = input.mode === 'reported' ? 'reported' : 'track';
  const headingDeg = normalizeHeading(Number(input.headingDeg));
  const vsMps = finite(Number(input.vsMps)) ? Number(input.vsMps) : 0;
  const gsMps = finite(Number(input.gsMps))
    ? Math.max(0, Number(input.gsMps))
    : 0;
  const base = {
    mode,
    headingDeg,
    vsMps,
    vsFpm: verticalSpeedFpm(vsMps),
    gsMps,
    fpaDeg: flightPathAngleDeg(vsMps, gsMps),
    altitudeM: finite(Number(input.altitudeM)) ? Number(input.altitudeM) : null,
  };
  if (mode === 'reported') {
    const pitchDeg = finite(Number(input.pitchDeg))
      ? clamp(Number(input.pitchDeg), -30, 30)
      : 0;
    const bankDeg = finite(Number(input.bankDeg))
      ? clamp(Number(input.bankDeg), -60, 60)
      : 0;
    return {
      ...base,
      reported: true,
      badge: '上报姿态（测试注入）',
      showHorizon: true,
      pitchDeg,
      bankDeg,
      pitchDegEstimated: false,
      bankDegEstimated: false,
      estimatedBankDeg: null,
    };
  }
  const turnRateDegPerSec = finite(Number(input.turnRateDegPerSec))
    ? Number(input.turnRateDegPerSec)
    : 0;
  const bank = estimatedBankDeg(gsMps, turnRateDegPerSec);
  return {
    ...base,
    reported: false,
    badge: '轨迹模式 · 估算',
    showHorizon: false,
    pitchDeg: null,
    bankDeg: bank,
    pitchDegEstimated: true,
    bankDegEstimated: true,
    estimatedBankDeg: bank,
    turnRateDegPerSec,
  };
}

/** 固定相机投影（供 3D 舞台与复核脚本核对几何）。 */
export function attitudeProjection({
  heightPx,
  pitchDeg = 0,
  bankDeg = 0,
  fovDeg = DEFAULT_FOV_DEG,
}) {
  const pitch = finite(pitchDeg) ? pitchDeg : 0;
  const bank = finite(bankDeg) ? bankDeg : 0;
  return {
    focalPx: focalPx(heightPx, fovDeg),
    horizonY: horizonScreenY(heightPx, pitch, fovDeg),
    horizonSlopeDeg: bank,
    ladder10Y: pitchLadderScreenY(heightPx, 10, pitch, fovDeg),
    ladderMinus10Y: pitchLadderScreenY(heightPx, -10, pitch, fovDeg),
    ladder5Y: pitchLadderScreenY(heightPx, 5, pitch, fovDeg),
  };
}
