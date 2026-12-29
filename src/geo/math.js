// @ts-check
/**
 * Shared scalar math helpers for the view/render/geo trees.
 *
 * Single source for the clamp and angle-normalization helpers that used to be
 * re-declared privately across the tree. Semantics are the plain Math.min/
 * Math.max form those copies used (no NaN normalization: a NaN input
 * propagates, exactly as before).
 */

/** Clamp `value` into [min, max]. NaN propagates, matching the former copies. */
export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/** Clamp `value` into [0, 1]. NaN propagates, matching the former copies. */
export function clamp01(value) {
  return Math.min(1, Math.max(0, value));
}

/** Normalize an angle in degrees to [0, 360). */
export function norm360(deg) {
  return ((deg % 360) + 360) % 360;
}

/** Normalize an angle in degrees to (−180, 180]. */
export function norm180(deg) {
  const n = norm360(deg);
  return n > 180 ? n - 360 : n;
}

/** Shortest-arc angle lerp in degrees: from → to by t (t=0 → from, t=1 → to). */
export function lerpAngleDeg(fromDeg, toDeg, t) {
  return norm360(fromDeg + norm180(toDeg - fromDeg) * t);
}
