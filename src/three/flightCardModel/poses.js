/**
 * 详情卡 3D 机模 —— 飞行阶段 → 姿态通道分组与目标值（纯函数）。
 *
 * FSLTL poses 表里的通道按语义命名（l_gear / c_gear / custom_anim_*_FLAPS_* /
 * SLATS / LEADING_EDGE_FLAPS …），这里沿用
 * src/layers/flights/aircraftPoseCore.js 的分组口径：
 *   - gear：名含 gear 且不含 steer（前轮转向不随收放走）；
 *   - flaps：名含 flap 且排除 leading edge（那是缝翼）；
 *   - slats：名含 slat 或 leading edge，默认跟襟翼同步。
 * 目标值公式与 src/layers/flights/trackedPose.js 的 gearTargetFor / flapsTargetFor
 * 逐行一致（那边位于 layers 层，不把它拖进 three 懒加载模块；两组单测有对照断言）。
 */

/** 是否起落架收放通道（排除前轮转向）。 */
export function isGearPoseChannel(name) {
  return typeof name === 'string' && /gear/i.test(name) && !/steer/i.test(name);
}

/** 是否襟翼通道（排除前缘缝翼 LEADING_EDGE_FLAPS）。 */
export function isFlapPoseChannel(name) {
  if (typeof name !== 'string' || !/flap/i.test(name)) return false;
  return !/leading[\s_-]?edge/i.test(name);
}

/** 是否缝翼通道（SLATS 或 LEADING_EDGE_FLAPS）。 */
export function isSlatPoseChannel(name) {
  if (typeof name !== 'string') return false;
  return /slat/i.test(name) || /leading[\s_-]?edge/i.test(name);
}

/**
 * 把 poses 表的 anim 名按语义分组（保持输入顺序）。
 *
 * @param {string[]} animNames
 * @returns {{gear: string[], flaps: string[], slats: string[]}}
 */
export function classifyPoseAnims(animNames) {
  const out = { gear: [], flaps: [], slats: [] };
  if (!Array.isArray(animNames)) return out;
  for (const name of animNames) {
    if (typeof name !== 'string' || !name) continue;
    if (isGearPoseChannel(name)) out.gear.push(name);
    else if (isFlapPoseChannel(name)) out.flaps.push(name);
    else if (isSlatPoseChannel(name)) out.slats.push(name);
  }
  return out;
}

/**
 * 起落架收放目标（带迟滞），与 trackedPose.gearTargetFor 同口径：
 *   - 地面、60 m 以下、或明显下降且低于 2,500 m → 放轮；
 *   - 已放下时 2,200 m 以上才收；已收起时 1,600 m 以下才放。
 */
export function gearPoseTarget({
  grounded = false,
  altitudeM = 0,
  verticalRateMps = 0,
  groundSpeedMs = 0,
  currentGear = 0,
} = {}) {
  const altitude = Number.isFinite(altitudeM) ? Math.max(0, altitudeM) : 0;
  const vertical = Number.isFinite(verticalRateMps) ? verticalRateMps : 0;
  const speed = Number.isFinite(groundSpeedMs) ? Math.max(0, groundSpeedMs) : 0;
  const gear = Number(currentGear) > 0.5 ? 1 : 0;
  if (grounded || altitude < 60) return 1;
  if (vertical < -3 && altitude < 2500 && speed < 420) return 1;
  if (gear === 1) return altitude > 2200 ? 0 : 1;
  return altitude < 1600 ? 1 : 0;
}

/** 襟翼档位：地面 60%，1,500 m 以下 30%，其余收上（与 trackedPose.flapsTargetFor 同口径）。 */
export function flapsPoseTarget({ grounded = false, altitudeM = 0 } = {}) {
  if (grounded) return 0.6;
  const altitude = Number.isFinite(altitudeM) ? Math.max(0, altitudeM) : 0;
  return altitude < 1500 ? 0.3 : 0;
}

/**
 * 详情卡 presentation model → 姿态目标。
 *
 * @param {{onGround?: boolean, altitudeM?: number|null, verticalRateMps?: number|null, speedKt?: number|null}|null} detail
 * @param {{currentGear?: number}} [options]
 * @returns {{grounded: boolean, altitudeM: number, gear: number, flaps: number}}
 */
export function flightPoseTargets(detail, { currentGear = 0 } = {}) {
  const altitudeM = Number.isFinite(detail?.altitudeM)
    ? Math.max(0, detail.altitudeM)
    : 0;
  const grounded = detail?.onGround === true || altitudeM < 60;
  const verticalRateMps = Number.isFinite(detail?.verticalRateMps)
    ? detail.verticalRateMps
    : 0;
  const speedKt = Number(detail?.speedKt);
  const groundSpeedMs = Number.isFinite(speedKt)
    ? Math.max(0, speedKt * 0.514444)
    : 0;
  const gear = gearPoseTarget({
    grounded,
    altitudeM,
    verticalRateMps,
    groundSpeedMs,
    currentGear,
  });
  const flaps = flapsPoseTarget({ grounded, altitudeM });
  return { grounded, altitudeM, gear, flaps };
}
