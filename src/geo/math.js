// @ts-check
/**
 * Shared scalar math helpers for the view/render/geo trees.
 *
 * Single source for the clamp family that used to be re-declared privately in
 * focusDeemphasis, aircraftRecession and the overlay/sonar modules. Semantics
 * are the plain Math.min/Math.max form those copies used (no NaN normalization:
 * a NaN input propagates, exactly as before).
 */

/** Clamp `value` into [min, max]. NaN propagates, matching the former copies. */
export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/** Clamp `value` into [0, 1]. NaN propagates, matching the former copies. */
export function clamp01(value) {
  return Math.min(1, Math.max(0, value));
}
