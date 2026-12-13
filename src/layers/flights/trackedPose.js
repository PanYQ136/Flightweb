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
  };
}
