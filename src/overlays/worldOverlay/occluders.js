/**
 * @module worldOverlay/occluders
 * @description UI exclusion inventory for the shared world-overlay host:
 * which chrome rectangles placements must avoid, and the observers that
 * invalidate the cached inventory. Extracted mechanically from
 * worldOverlay.js.
 */

import { state } from './state.js';
import { invalidateHost } from './host.js';
import { overlayHasPaintWork } from './activity.js';
import {
  OCCLUDER_PADDING_PX,
  OCCLUDER_REFRESH_MS,
  WORLD_OVERLAY_OCCLUDER_SELECTORS,
} from '../worldOverlayPrimitives.js';

/**
 * Only chrome the user can actually see may exclude anything. A collapsed or
 * hidden panel must contribute nothing, including when the reason it is
 * invisible lives on an ANCESTOR — a child of a `display:none` container keeps
 * its own computed `display`, so the local style test alone cannot see it.
 * `checkVisibility` resolves the whole chain; the local test is the fallback.
 */
function elementIsVisible(element) {
  if (!element || element.hidden) return false;
  if (typeof element.checkVisibility === 'function') {
    return (
      element.checkVisibility({
        contentVisibilityAuto: true,
        // The spec renamed these; pass both spellings so the check keeps its
        // opacity/visibility coverage on either engine vintage. Unknown keys are
        // ignored, and every option defaults to false, so a missing alias would
        // silently weaken the test rather than throw.
        opacityProperty: true,
        visibilityProperty: true,
        checkOpacity: true,
        checkVisibilityCSS: true,
      }) !== false
    );
  }
  const style = globalThis.window?.getComputedStyle?.(element);
  if (!style) return true;
  return (
    style.display !== 'none' &&
    style.visibility !== 'hidden' &&
    Number(style.opacity) !== 0
  );
}

/**
 * Highest z-index the host paints at: the card canvas sits in `#world-overlay-root`
 * (z6) and the detection surface at z5. Chrome ABOVE this composites over host
 * paint; chrome at or below it is painted OVER by the host.
 */
const HOST_TOP_Z_INDEX = 6;

/**
 * Effective stacking level of an element relative to the page root.
 *
 * Paint order against the host is decided by the OUTERMOST positioned ancestor
 * carrying a z-index — that is the stacking context which actually competes with
 * `#world-overlay-root` — so the walk keeps overwriting as it climbs and returns
 * the last one found. An element with no positioned z-indexed ancestor stacks at
 * the root's own level, which is below the host.
 */
function elementStackLevel(element) {
  let level = 0;
  let node = element;
  while (node && node !== document.body) {
    const style = globalThis.window?.getComputedStyle?.(node);
    if (style && style.position !== 'static' && style.zIndex !== 'auto') {
      const numeric = Number(style.zIndex);
      if (Number.isFinite(numeric)) level = numeric;
    }
    node = node.parentElement;
  }
  return level;
}

/**
 * Does this chrome composite ABOVE the host?
 *
 * This is the justification for treating exclusion as a soft preference: chrome
 * that paints over the host hides an unplaceable card harmlessly. Chrome that
 * paints UNDER the host does not — a card kept there renders ON TOP of it, which
 * violates the absolute rule that labels never cover the UI. `#intel-hud` is z2,
 * i.e. below both host surfaces, so its corners and bars need a HARD veto.
 */
function occluderStacksAboveHost(element) {
  return elementStackLevel(element) > HOST_TOP_Z_INDEX;
}

/** Append one inflated, canvas-relative exclusion rectangle from the pool. */
function pushUiOcclusionRect(rect, canvasRect, hard = false) {
  const index = state._uiOcclusionRects.length;
  const out =
    state._uiOcclusionRectPool[index] ||
    (state._uiOcclusionRectPool[index] = {});
  // `hard` rects veto a placement outright; soft rects are only preferred against.
  out.hard = hard;
  out.x = rect.left - canvasRect.left - OCCLUDER_PADDING_PX;
  out.y = rect.top - canvasRect.top - OCCLUDER_PADDING_PX;
  out.w = rect.width + OCCLUDER_PADDING_PX * 2;
  out.h = rect.height + OCCLUDER_PADDING_PX * 2;
  state._uiOcclusionRects.push(out);
}

export function refreshUiOccluders(timestamp, force = false) {
  if (!state._canvas || !state._occludersDirty) return false;
  const elapsed = timestamp - state._occludersUpdatedAt;
  const forced = force || state._occludersForceRefresh;
  if (!forced && elapsed < OCCLUDER_REFRESH_MS) {
    if (
      state._occluderRefreshTimer == null &&
      typeof setTimeout === 'function'
    ) {
      state._occluderRefreshTimer = setTimeout(
        () => {
          state._occluderRefreshTimer = null;
          state._viewer?.scene?.requestRender?.();
        },
        Math.max(0, OCCLUDER_REFRESH_MS - elapsed),
      );
    }
    return false;
  }
  state._occludersUpdatedAt = timestamp;
  state._occludersDirty = false;
  state._occludersForceRefresh = false;
  state._uiOcclusionRects.length = 0;
  const canvasRect = state._canvas.getBoundingClientRect?.() || {
    left: 0,
    top: 0,
  };
  const seen = new Set();
  for (const selector of WORLD_OVERLAY_OCCLUDER_SELECTORS) {
    const matches =
      document.querySelectorAll?.(selector) ||
      [document.querySelector?.(selector)].filter(Boolean);
    for (const element of matches) {
      if (seen.has(element) || !elementIsVisible(element)) continue;
      seen.add(element);
      if (
        state._resizeObserver &&
        !state._observedOccluderElements.has(element)
      ) {
        state._resizeObserver.observe(element);
        state._mutationObserver?.observe?.(
          element,
          OCCLUDER_ATTRIBUTE_OBSERVATION,
        );
        state._observedOccluderElements.add(element);
      }
      const rect = element.getBoundingClientRect?.();
      if (!rect || rect.width <= 0 || rect.height <= 0) continue;
      pushUiOcclusionRect(rect, canvasRect, !occluderStacksAboveHost(element));
    }
  }
  // Each element keeps its OWN rectangle. The inventory used to be reduced to
  // transitive bounding UNIONS of overlapping rects, which is only a
  // requirement for even-odd canvas holes (overlapping holes toggle pixels back
  // on) — and the host no longer punches holes in anything. As placement
  // geometry the unions were actively wrong: a chain of pairwise-overlapping
  // panels collapsed into one enormous rectangle that swept unrelated world
  // space, jumped in size whenever a panel expanded, and in cockpit coalesced
  // to 94-98 % of the viewport. Per-rect exclusions hug the real chrome.
  state._solveDirty = true;
  return true;
}

export function markLayoutDirty() {
  state._resizeDirty = true;
  state._occludersDirty = true;
  state._occludersForceRefresh = true;
  if (!overlayHasPaintWork()) return;
  invalidateHost({ solve: true, layout: true });
}

export function markOccludersDirty() {
  state._occludersDirty = true;
  state._occludersForceRefresh = true;
  if (!overlayHasPaintWork()) return;
  invalidateHost({ solve: true });
}

/**
 * Occluder-element attribute observation is deliberately NOT `subtree`: the
 * inventory only reads each occluder's own border box and visibility, and a
 * descendant cannot change either without the element's ResizeObserver seeing
 * it. Subtree scope added nothing — but it delivered every ticking descendant
 * (the REC-dot blink, chip internals) as an invalidation, which held a parked
 * camera at ~12 requestRender/s for every live overlay source.
 */
const OCCLUDER_ATTRIBUTE_OBSERVATION = Object.freeze({
  attributes: true,
  attributeFilter: Object.freeze(['class', 'style', 'hidden']),
});

/**
 * True when a node either IS inventory chrome or CONTAINS some. Judged against
 * live nodes at record-delivery time, so "append, then set id" within one task
 * is still seen; removals judge the detached subtree, which selector APIs
 * still traverse.
 */
function nodeIsOrContainsOccluderChrome(node) {
  if (!node || typeof node.matches !== 'function') return false; // text/comment nodes
  for (const selector of WORLD_OVERLAY_OCCLUDER_SELECTORS) {
    if (node.matches(selector)) return true;
    if (
      typeof node.querySelector === 'function' &&
      node.querySelector(selector)
    )
      return true;
  }
  return false;
}

function childListTouchesChrome(nodes) {
  if (!nodes) return false;
  for (let i = 0; i < nodes.length; i++) {
    if (nodeIsOrContainsOccluderChrome(nodes[i])) return true;
  }
  return false;
}

/**
 * Shared MutationObserver callback for both observation scopes. Body-level
 * childList records are DISCOVERY only — they matter solely when the churn
 * adds or removes inventory chrome, so a ticking clock's text swaps and other
 * non-chrome element churn are dropped here. Attribute records can only
 * originate from an occluder element itself (element-scoped observation), so
 * they always invalidate. A batch the runtime failed to deliver falls back to
 * the conservative pre-filter behavior.
 */
function handleChromeMutations(records) {
  if (!overlayHasPaintWork()) {
    // Dormant host: keep the pre-filter flag semantics without paying selector
    // checks — the first frame with real paint work force-refreshes anyway.
    state._occludersDirty = true;
    state._occludersForceRefresh = true;
    return;
  }
  if (!records || typeof records.length !== 'number') {
    markOccludersDirty();
    return;
  }
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (!record) continue;
    if (
      record.type !== 'childList' ||
      childListTouchesChrome(record.addedNodes) ||
      childListTouchesChrome(record.removedNodes)
    ) {
      markOccludersDirty();
      return;
    }
  }
}

export function installUiOccluderObservers() {
  state._windowResizeHandler = markLayoutDirty;
  globalThis.window?.addEventListener?.('resize', state._windowResizeHandler);
  if (typeof MutationObserver === 'function' && document.body) {
    state._mutationObserver = new MutationObserver(handleChromeMutations);
    // Body observation is childList discovery only, filtered in the callback;
    // attribute churn is observed per occluder element, without subtree.
    state._mutationObserver.observe(document.body, {
      subtree: true,
      childList: true,
    });
  }
  if (typeof ResizeObserver === 'function') {
    state._resizeObserver = new ResizeObserver(markLayoutDirty);
    if (state._root) {
      state._resizeObserver.observe(state._root);
      state._observedOccluderElements.add(state._root);
    }
    for (const selector of WORLD_OVERLAY_OCCLUDER_SELECTORS) {
      const matches = document.querySelectorAll?.(selector) || [];
      for (const element of matches) {
        if (state._observedOccluderElements.has(element)) continue;
        state._resizeObserver.observe(element);
        state._mutationObserver?.observe?.(
          element,
          OCCLUDER_ATTRIBUTE_OBSERVATION,
        );
        state._observedOccluderElements.add(element);
      }
    }
  }
}
