/**
 * 从 FlightRecords.data 的单条记录推导 tracked 机模姿态输入。
 *
 * records.data.get(icao24) 返回的是 meta 对象本身，不是 { meta } 包装；
 * 地速字段是 `velocity`（m/s），垂直速率字段是 `verticalRate`。
 * 这里集中做字段适配与非有限值归一，避免姿态驱动层重复猜字段。
 */
export function trackedPoseFromRecord(rec, altM) {
  const altitude = Number.isFinite(altM) ? altM : 0;
  const groundSpeed = Number(rec?.velocity);
  const verticalRate = Number(rec?.verticalRate);
  return {
    grounded: rec?.onGround === true || altitude < 60,
    groundSpeedMs: Number.isFinite(groundSpeed) ? Math.max(0, groundSpeed) : 0,
    verticalRateMps: Number.isFinite(verticalRate) ? verticalRate : 0,
    altitudeM: altitude,
  };
}

/**
 * 起落架收放目标，带迟滞。
 *
 * 旧实现把门限写成固定 900 m，且每一帧重新判定：917 m 的进近展示机会
 * 一直收着轮，落地前最后一刻才放下；门限附近抖动还会让 gear 目标来回
 * 翻转。这里统一用进近构型门限：
 *   - 地面、60 m 以下、或明显下降且低于 2,500 m → 放轮；
 *   - 1,600 m 以下低速 → 放轮（与襟翼 1,500 m 档位衔接）；
 *   - 已放下时，2,200 m 以上才收，避免门限抖动；
 *   - 已收起时，1,600 m 以下才放。
 * 真实航班数据没有起落架状态，以上只是视觉合理的进近判定。
 */
export function gearTargetFor({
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
  // 明显下降（低于 -180 m/min）且已进入终端区，按进近放轮。
  if (vertical < -3 && altitude < 2500 && speed < 420) return 1;
  if (gear === 1) return altitude > 2200 ? 0 : 1;
  return altitude < 1600 ? 1 : 0;
}

/** 低空襟翼档位：地面 60%，1,500 m 以下 30%，其余收上。 */
export function flapsTargetFor({ grounded = false, altitudeM = 0 } = {}) {
  if (grounded) return 0.6;
  const altitude = Number.isFinite(altitudeM) ? Math.max(0, altitudeM) : 0;
  return altitude < 1500 ? 0.3 : 0;
}
