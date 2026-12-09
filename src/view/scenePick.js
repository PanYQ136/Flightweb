/**
 * Classification of `scene.pick()` results for the shared pick-ownership
 * registry.
 *
 * G-4: the former pick-position validators (`isPickedWorldPosition`,
 * `pickGroundPosition`) had zero references anywhere in the repo and were
 * removed; `isSurfacePick` is the one export consumers still use.
 */

/**
 * Whether a `scene.pick()` result is the map itself: nothing, or 3D tile
 * content (which has no id).
 *
 * @param {object|null|undefined} picked
 * @returns {boolean}
 */
export function isSurfacePick(picked) {
  if (!picked) return true;
  if (picked.id !== undefined) return false;
  return (
    picked.content !== undefined || picked.primitive?.isCesium3DTileset === true
  );
}
