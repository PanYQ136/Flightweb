/** Aircraft pose from reported kinematics.
 *
 * Sources in this project expose `velocity` (m/s), `verticalRate` (m/s),
 * `turnRateDps` (deg/s, already dead-banded and clamped by
 * estimateTurnRateDps), and `klass`. This module deliberately does NOT
 * differentiate track samples per render frame: ADS-B is ~1 Hz while
 * rendering is 60 Hz, so a one-frame track delta would manufacture a
 * 60x turn rate. Instead, `sampleHistoryAttitude` interpolates kinematics
 * across the delayed `[a, b]` fix bracket using local fix-to-fix turn rates.
 */

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const GRAVITY_MPS2 = 9.81;
/** Reject the transponder's 1-degree track quantisation as a turn. */
export const ATTITUDE_TURN_DEADBAND_DPS = 0.25;
/** First-order smoothing time constant, seconds (legacy smoothAttitude default). */
export const ATTITUDE_SMOOTH_TAU_S = 0.7;
/** Faster follow time constant when tracking interpolated time-series targets. */
export const ATTITUDE_FOLLOW_TAU_S = 0.35;
/** Rate limits (deg/s) so segment-boundary steps never snap the 3D airframe. */
export const ATTITUDE_MAX_PITCH_RATE_DPS = 6;
export const ATTITUDE_MAX_ROLL_RATE_DPS = 12;

const MIN_TURN_DT_SEC = 2;
const MAX_TURN_DT_SEC = 120;
const MIN_TURN_SPEED_MPS = 5;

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

function norm180(deg) {
  const n = ((deg % 360) + 360) % 360;
  return n > 180 ? n - 360 : n;
}

/** Local fix-pair turn rate at `index` (deg/s), with the same noise and
 *  low-speed guards as estimateTurnRateDps(). */
function fixTurnRateDps(history, index) {
  const n = history.length;
  if (n < 2) return 0;
  const loIdx = index > 0 ? index - 1 : 0;
  const hiIdx = index < n - 1 ? index + 1 : n - 1;
  if (loIdx === hiIdx) return 0;
  const a = history[loIdx];
  const b = history[hiIdx];
  if (
    !Number.isFinite(a?.epochMs) ||
    !Number.isFinite(b?.epochMs) ||
    !Number.isFinite(a?.track) ||
    !Number.isFinite(b?.track)
  ) {
    return 0;
  }
  const dtSec = (b.epochMs - a.epochMs) / 1000;
  if (dtSec < MIN_TURN_DT_SEC || dtSec > MAX_TURN_DT_SEC * (hiIdx - loIdx)) {
    return 0;
  }
  if (
    (Number.isFinite(a.velocity) && a.velocity < MIN_TURN_SPEED_MPS) ||
    (Number.isFinite(b.velocity) && b.velocity < MIN_TURN_SPEED_MPS)
  ) {
    return 0;
  }
  return clamp(norm180(b.track - a.track) / dtSec, -4, 4);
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
 * Time-series target pose at `renderEpochMs` from the delayed fix history.
 * Interpolates speed, vertical rate, and local fix-pair turn rate across the
 * bracketing `[a, b]` pair so roll-in, roll-out, climb, and descent animate
 * continuously between polls instead of holding a 30 s step constant.
 */
export function sampleHistoryAttitude(history, renderEpochMs, meta) {
  if (!meta || meta.onGround === true) return { ...ZERO_ATTITUDE };
  if (
    !Array.isArray(history) ||
    history.length < 2 ||
    !Number.isFinite(renderEpochMs)
  ) {
    return targetAttitude(meta);
  }
  for (let i = history.length - 1; i >= 1; i--) {
    const a = history[i - 1];
    const b = history[i];
    if (!Number.isFinite(a?.epochMs) || !Number.isFinite(b?.epochMs)) continue;
    if (a.epochMs <= renderEpochMs && renderEpochMs <= b.epochMs) {
      const spanMs = b.epochMs - a.epochMs;
      const t =
        spanMs > 0 ? clamp((renderEpochMs - a.epochMs) / spanMs, 0, 1) : 1;
      const vA = Number.isFinite(a.velocity)
        ? a.velocity
        : Number(meta.velocity);
      const vB = Number.isFinite(b.velocity) ? b.velocity : vA;
      const velocity =
        Number.isFinite(vA) && Number.isFinite(vB)
          ? vA + (vB - vA) * t
          : meta.velocity;
      const vrA = Number.isFinite(a.verticalRate)
        ? a.verticalRate
        : Number(meta.verticalRate);
      const vrB = Number.isFinite(b.verticalRate) ? b.verticalRate : vrA;
      const verticalRate =
        Number.isFinite(vrA) && Number.isFinite(vrB)
          ? vrA + (vrB - vrA) * t
          : meta.verticalRate;
      const wA = fixTurnRateDps(history, i - 1);
      const wB = fixTurnRateDps(history, i);
      const turnRateDps = wA + (wB - wA) * t;
      return targetAttitude({
        onGround: false,
        klass: meta.klass,
        aerobatic: meta.aerobatic,
        velocity,
        verticalRate,
        turnRateDps,
      });
    }
  }
  return targetAttitude(meta);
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

/**
 * Fast first-order follow + slew-rate limiter for time-series attitude targets.
 */
export function stepAttitude(
  previous,
  target,
  dtSec,
  {
    tauSec = ATTITUDE_FOLLOW_TAU_S,
    maxPitchRateDps = ATTITUDE_MAX_PITCH_RATE_DPS,
    maxRollRateDps = ATTITUDE_MAX_ROLL_RATE_DPS,
  } = {},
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
  const rawPitchStep = (toPitch - fromPitch) * alpha;
  const rawRollStep = (toRoll - fromRoll) * alpha;
  const maxPitchStep = maxPitchRateDps * dtSec;
  const maxRollStep = maxRollRateDps * dtSec;
  return {
    pitchDeg: fromPitch + clamp(rawPitchStep, -maxPitchStep, maxPitchStep),
    rollDeg: fromRoll + clamp(rawRollStep, -maxRollStep, maxRollStep),
  };
}
