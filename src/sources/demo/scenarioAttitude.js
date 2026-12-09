/**
 * 极端场景航路的姿态解算。
 *
 * 场景航路是稀疏 waypoint 折线：航迹角在拐点处阶跃，若用极小的进度窗口
 * 前后取样，窗口往往整段落在一段直线里，转弯率恒为 0，模型只剩俯仰。
 * 这里用固定“时间窗”（默认 8 s）取前后航迹，窗口跨过拐点时才产生滚转；
 * 这是一个演示视觉解算，不参与实时航班的 ADS-B 姿态链路。
 */
import { scenarioSample, scenarioTrackAt } from './extremeScenarios.js';

const RAD_TO_DEG = 180 / Math.PI;
const DEG_TO_RAD = Math.PI / 180;
const GRAVITY_MPS2 = 9.81;
const KTS_TO_MPS = 0.514444;
const FPM_TO_MPS = 0.00508;

/** 前后各取一半，合计 16 s 的航迹窗。 */
export const SCENARIO_TURN_WINDOW_SEC = 16;
export const SCENARIO_MAX_PITCH_DEG = 18;
export const SCENARIO_MAX_ROLL_DEG = 35;

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function normalizeDeg(value) {
  return ((value % 360) + 360) % 360;
}

function angleDiffDeg(a, b) {
  let diff = normalizeDeg(a - b);
  if (diff > 180) diff -= 360;
  return diff;
}

/**
 * @param {object} route - scenario route from `EXTREME_ROUTES`.
 * @param {number} progress - normalized 0..1 route progress.
 * @returns {{sample: object, track: number, pitchDeg: number, rollDeg: number,
 *   turnRateDps: number}|null}
 */
export function scenarioAttitude(route, progress) {
  const t = clamp(Number.isFinite(progress) ? progress : 0, 0, 1);
  const sample = scenarioSample(route, t);
  if (!sample) return null;

  const durationSec =
    Number.isFinite(route.durationSec) && route.durationSec > 0
      ? route.durationSec
      : 120;
  const halfWindowSec = Math.min(SCENARIO_TURN_WINDOW_SEC / 2, durationSec / 4);
  const eps = halfWindowSec / durationSec;
  const t0 = clamp(t - eps, 0, 1);
  const t1 = clamp(t + eps, 0, 1);
  const dtSec = Math.max(0.001, (t1 - t0) * durationSec);
  const track0 = scenarioTrackAt(route, t0);
  const track1 = scenarioTrackAt(route, t1);
  const turnRateDps = angleDiffDeg(track1, track0) / dtSec;

  const speedMps = Math.max(0, (Number(sample.speedKts) || 0) * KTS_TO_MPS);
  const verticalMps = (Number(sample.rateFpm) || 0) * FPM_TO_MPS;
  const onGround = !(Number(sample.altFt) > 0) || speedMps <= 0.5;

  const pitchDeg = onGround
    ? 0
    : clamp(
        Math.atan2(verticalMps, Math.max(speedMps, 1)) * RAD_TO_DEG,
        -SCENARIO_MAX_PITCH_DEG,
        SCENARIO_MAX_PITCH_DEG,
      );
  const rollDeg = onGround
    ? 0
    : clamp(
        Math.atan((speedMps * turnRateDps * DEG_TO_RAD) / GRAVITY_MPS2) *
          RAD_TO_DEG,
        -SCENARIO_MAX_ROLL_DEG,
        SCENARIO_MAX_ROLL_DEG,
      );

  return {
    sample,
    track: scenarioTrackAt(route, t),
    pitchDeg,
    rollDeg,
    turnRateDps,
  };
}
