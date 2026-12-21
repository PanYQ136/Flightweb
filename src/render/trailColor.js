// @ts-check
/**
 * @module trailColor
 * @description Altitude-based trail colour ramp (2026-12-13).
 *
 * Owner request: the tracked-aircraft tail should be coloured by flight
 * altitude, and the transition must be a smooth gradient — hard colour steps
 * along the path read as "broken". Implementation choice after the Cesium
 * bench (tools/trail-gradient-check.html):
 *
 *  - Entity polylines with `depthFailMaterial` are the only shape that keeps
 *    the owner-locked "never vanish below the photoreal mesh" rule, so the
 *    gradient is built by splitting one body into short ENTITY segments whose
 *    materials differ by only a few degrees of hue. Long segments were rejected:
 *    Entity materials are per-polyline constants, so interpolation has to come
 *    from segment density, not from a shader.
 *  - `Color.fromHsl` was rejected: on the bench its output reached the entity
 *    pipeline with a visible hue shift (orange rendered as yellow-green).
 *    Plain RGB anchors interpolated in sRGB space render exactly — verified
 *    against a DOM colour swatch screenshot.
 *  - `ImageMaterialProperty` along `st.s` was rejected: on the bench the
 *    texture sampled only the middle half of the band and repeated, so the
 *    gradient was neither full-range nor monotonic.
 *
 * Stops (metres / sRGB 0-255), tuned on the bench so low altitude stays warm
 * (readable against cold UI chrome), cruise sits near the project cyan
 * (#00d4ff ~ 8000 m) and the top fades to violet:
 */
import * as Cesium from 'cesium';

export const TRAIL_ALTITUDE_STOPS = [
  { altM: 0, rgb: [232, 124, 60] },
  { altM: 1500, rgb: [255, 186, 66] },
  { altM: 3500, rgb: [168, 220, 80] },
  { altM: 5500, rgb: [64, 214, 170] },
  { altM: 8000, rgb: [34, 201, 232] },
  { altM: 11000, rgb: [74, 140, 255] },
  { altM: 14000, rgb: [143, 107, 255] },
];

/**
 * Linear RGB interpolation between the altitude stops, clamped at both ends.
 * @param {number} altM - Altitude in metres (geodetic height is fine).
 * @param {number} [alpha=1] - Result alpha.
 * @returns {Cesium.Color}
 */
export function trailColorAt(altM, alpha = 1) {
  const stops = TRAIL_ALTITUDE_STOPS;
  const first = stops[0];
  const last = stops[stops.length - 1];
  const alt = Number.isFinite(altM)
    ? Math.max(first.altM, Math.min(last.altM, altM))
    : first.altM;
  let i = 0;
  while (i < stops.length - 2 && alt > stops[i + 1].altM) i += 1;
  const a = stops[i];
  const b = stops[i + 1];
  const span = b.altM - a.altM;
  const t = span > 0 ? (alt - a.altM) / span : 0;
  const r = (a.rgb[0] + (b.rgb[0] - a.rgb[0]) * t) / 255;
  const g = (a.rgb[1] + (b.rgb[1] - a.rgb[1]) * t) / 255;
  const bl = (a.rgb[2] + (b.rgb[2] - a.rgb[2]) * t) / 255;
  return new Cesium.Color(r, g, bl, alpha);
}
