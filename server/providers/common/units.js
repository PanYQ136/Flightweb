/**
 * Server-only SI normalization helpers for provider adapters.
 *
 * Upstream aviation sources commonly report feet, feet-per-minute, knots and
 * km/h; the client contract keeps SI units only (meters, m/s, epoch seconds).
 * These conversions stay on the proxy so a payload cannot reach the frontend in
 * a legacy unit. Every helper returns `null` for missing or non-finite input.
 */

const FOOT_TO_METER = 0.3048;
const NAUTICAL_MILE_TO_METER = 1852;

/**
 * @param {number|null|undefined} feet
 * @returns {number|null}
 */
export function feetToMeters(feet) {
  if (feet == null || !Number.isFinite(feet)) return null;
  return feet * FOOT_TO_METER;
}

/**
 * @param {number|null|undefined} fpm vertical rate in feet per minute
 * @returns {number|null} vertical rate in meters per second
 */
export function fpmToMetersPerSecond(fpm) {
  if (fpm == null || !Number.isFinite(fpm)) return null;
  return (fpm * FOOT_TO_METER) / 60;
}

/**
 * @param {number|null|undefined} knots
 * @returns {number|null} meters per second
 */
export function knotsToMetersPerSecond(knots) {
  if (knots == null || !Number.isFinite(knots)) return null;
  return (knots * NAUTICAL_MILE_TO_METER) / 3600;
}

/**
 * @param {number|null|undefined} kmh kilometers per hour
 * @returns {number|null} meters per second
 */
export function kilometersPerHourToMetersPerSecond(kmh) {
  if (kmh == null || !Number.isFinite(kmh)) return null;
  return kmh / 3.6;
}
