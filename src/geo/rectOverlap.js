// @ts-check
/**
 * Shared axis-aligned rectangle intersection test with an EXPLICIT padding.
 *
 * The arbiter used to carry two copies of this formula (the `overlaps` helper
 * and an inline scalar version in the anchor-relaxation loop) with the padding
 * baked in as a literal. Both now call this one helper; the padding value (4 px
 * in the arbiter) is passed by each call site and is unchanged.
 *
 * Scalar arguments keep the hot anchor-relaxation loop allocation-free: it
 * reads rectangle edges out of pooled typed arrays and must not materialize
 * rectangle objects per comparison.
 *
 * Semantics (identical to the former copies): strict inequalities, padding
 * added to the far edge of each rectangle. Non-finite/undefined edges compare
 * false, so a missing rectangle never overlaps — also unchanged.
 *
 * @param {number} ax Left of rectangle A.
 * @param {number} ay Top of rectangle A.
 * @param {number} aw Width of rectangle A.
 * @param {number} ah Height of rectangle A.
 * @param {number} bx Left of rectangle B.
 * @param {number} by Top of rectangle B.
 * @param {number} bw Width of rectangle B.
 * @param {number} bh Height of rectangle B.
 * @param {number} padding Gap (px) still counted as overlapping.
 * @returns {boolean}
 */
export function rectsOverlap(ax, ay, aw, ah, bx, by, bw, bh, padding) {
  return (
    ax < bx + bw + padding &&
    ax + aw + padding > bx &&
    ay < by + bh + padding &&
    ay + ah + padding > by
  );
}
