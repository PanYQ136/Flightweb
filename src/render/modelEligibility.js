// @ts-check
/**
 * Shared 3D-model eligibility for the aircraft layers.
 *
 * Eligibility is by DISTANCE (the mode's add/keep band) with ON-SCREEN
 * PRIORITY under the cap, in four visible-first passes so the slots are spent
 * on what the operator can see:
 *  1. KEEP on-screen contacts that already have a model (hysteresis for
 *     visible planes);
 *  2. ADD on-screen new contacts inside the add radius, nearest first;
 *  3. KEEP off-screen contacts that already have a model;
 *  4. ADD off-screen new contacts inside the add radius with leftover slots.
 * KEEP is split by frustum so an off-screen retained model can never starve
 * an on-screen contact that wants one.
 *
 * Portable: no Cesium, DOM or layer state.
 */

// C-13: the four admission passes are module-level constants. They used to be
// allocated as fresh closures on every selectModelEligible call (every fleet
// tick); the predicates are pure, so one shared set is equivalent.
const ADMIT_ON_SCREEN_MODELED = (onScreen, modeled) => onScreen && modeled;
const ADMIT_ON_SCREEN_IN_ADD = (onScreen, _modeled, inAdd) => onScreen && inAdd;
const ADMIT_OFF_SCREEN_MODELED = (onScreen, modeled) => !onScreen && modeled;
const ADMIT_OFF_SCREEN_IN_ADD = (onScreen, _modeled, inAdd) =>
  !onScreen && inAdd;
const ADMISSION_PASSES = Object.freeze([
  ADMIT_ON_SCREEN_MODELED,
  ADMIT_ON_SCREEN_IN_ADD,
  ADMIT_OFF_SCREEN_MODELED,
  ADMIT_OFF_SCREEN_IN_ADD,
]);

/**
 * @param {Array<[string, number, boolean]>} candidates `[id, distanceSq,
 *   onScreen]` for every contact inside the KEEP radius, sorted nearest first.
 * @param {object} options
 * @param {number} options.cap Maximum number of eligible contacts.
 * @param {number} options.addDistSq Squared ADD radius (m²).
 * @param {(id: string) => boolean} options.isModeled Whether the contact
 *   already has a model (live, not merely pending).
 * @returns {Set<string>} Contacts that may hold a model this tick.
 */
export function selectModelEligible(candidates, { cap, addDistSq, isModeled }) {
  const eligible = new Set();
  for (const admit of ADMISSION_PASSES) {
    for (const [id, distanceSq, onScreen] of candidates) {
      if (eligible.size >= cap) return eligible;
      if (eligible.has(id)) continue;
      if (admit(onScreen, isModeled(id), distanceSq <= addDistSq))
        eligible.add(id);
    }
  }
  return eligible;
}
