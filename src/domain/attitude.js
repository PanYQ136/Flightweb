/** Aircraft pose from reported kinematics.
 *
 * Sources in this project expose `velocity` (m/s), `verticalRate` (m/s),
 * `turnRateDps` (deg/s, already dead-banded and clamped by
 * estimateTurnRateDps), and `klass`. This module deliberately does NOT
 * differentiate track samples per render frame: ADS-B is ~1 Hz while
 * rendering is 60 Hz, so a one-frame track delta would manufacture a
 * 60x turn rate. `turnRateDps` is the slow, multi-fix estimate.
 */

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const GRAVITY_MPS2 = 9.81;
/** Reject the transponder's 1-degree track quantisation as a turn. */
export const ATTITUDE_TURN_DEADBAND_DPS = 0.4;
/** First-order smoothing time constant, seconds. */
export const ATTITUDE_SMOOTH_TAU_S = 0.7;

const LIMITS = Object.freeze({
  airliner: { pitchDeg: 8, rollDeg: 15 },
  widebody: { pitchDeg: 8, rollDeg: 15 },
  quadjet: { pitchDeg: 8, rollDeg: 15 },
  turboprop: { pitchDeg: 10, rollDeg: 25 },
  light: { pitchDeg: 12, rollDeg: 30 },
  bizjet: { pitchDeg: 10, rollDeg: 25 },
  fastjet: { pitchDeg: 10, rollDeg: 28 },
  helicopter: { pitchDeg: 8, rollDeg: 20 },
  uav: { pitchDeg: 8, rollDeg: 20 },
  glider: { pitchDeg: 12, rollDeg: 30 },
  // Demo-only maneuvering probes: these routes are scripted aerobatics, so
  // the airliner caps above would flatten a spiral climb or a split-S into a
  // shallow turn. Real contacts never carry this class.
  aerobatic: { pitchDeg: 28, rollDeg: 50 },
});
const DEFAULT_LIMITS = Object.freeze({ pitchDeg: 12, rollDeg: 30 });
const ZERO_ATTITUDE = Object.freeze({ pitchDeg: 0, rollDeg: 0 });

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/** Per-class visual caps. A 747 should not look like an aerobatic glider. */
export function attitudeLimits(klass) {
  return LIMITS[klass] || DEFAULT_LIMITS;
}

/**
 * Target pose from one metadata snapshot.
 *
 * Pitch: flight-path angle from vertical rate and ground speed.
 * Roll: coordinated-turn bank, tan(bank) = v * turnRate / g.
 *
 * Returns zero on ground or without a usable speed. Caps are visual, not
 * flight-dynamics values; they keep low-speed `atan2` spikes out of the
 * scene while preserving the climb/descent cue.
 */
export function targetAttitude(meta) {
  if (!meta || meta.onGround === true) return { ...ZERO_ATTITUDE };

  const speedMps = Number(meta.velocity);
  if (!Number.isFinite(speedMps) || speedMps <= 0) {
    return { ...ZERO_ATTITUDE };
  }

  const limits = attitudeLimits(
    meta.aerobatic === true ? 'aerobatic' : meta.klass,
  );
  const verticalRateMps = Number(meta.verticalRate);
  const pitchDeg = Number.isFinite(verticalRateMps)
    ? Math.atan2(verticalRateMps, Math.max(speedMps, 1)) * RAD_TO_DEG
    : 0;

  const turnRateDps = Number(meta.turnRateDps);
  const turn =
    Number.isFinite(turnRateDps) &&
    Math.abs(turnRateDps) >= ATTITUDE_TURN_DEADBAND_DPS
      ? turnRateDps
      : 0;
  const rollDeg =
    turn === 0
      ? 0
      : Math.atan((speedMps * turn * DEG_TO_RAD) / GRAVITY_MPS2) * RAD_TO_DEG;

  return {
    pitchDeg: clamp(pitchDeg, -limits.pitchDeg, limits.pitchDeg),
    rollDeg: clamp(rollDeg, -limits.rollDeg, limits.rollDeg),
  };
}

/**
 * First-order interpolation toward `target`. `dtSec` is render time, but the
 * input target itself only changes at data rate; this is pose smoothing,
 * not turn-rate derivation. A zero/unknown dt snaps to the target so a
 * first frame or a long-hidden model never animates from a stale pose.
 */
export function smoothAttitude(
  previous,
  target,
  dtSec,
  tauSec = ATTITUDE_SMOOTH_TAU_S,
) {
  const fromPitch = Number(previous?.pitchDeg);
  const fromRoll = Number(previous?.rollDeg);
  const toPitch = Number(target?.pitchDeg) || 0;
  const toRoll = Number(target?.rollDeg) || 0;
  if (
    !Number.isFinite(fromPitch) ||
    !Number.isFinite(fromRoll) ||
    !Number.isFinite(dtSec) ||
    dtSec <= 0
  ) {
    return { pitchDeg: toPitch, rollDeg: toRoll };
  }
  const alpha = 1 - Math.exp(-dtSec / Math.max(tauSec, 0.01));
  return {
    pitchDeg: fromPitch + (toPitch - fromPitch) * alpha,
    rollDeg: fromRoll + (toRoll - fromRoll) * alpha,
  };
}
