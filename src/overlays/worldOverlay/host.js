/**
 * @module worldOverlay/host
 * @description Host DOM/canvas wiring and frame invalidation for the shared
 * world-overlay renderer. Extracted mechanically from worldOverlay.js; all
 * mutable state lives in the shared state container.
 */

import { state } from './state.js';
import { presentActions } from './accessible.js';
import { ROOT_ID, CANVAS_ID } from '../worldOverlayPrimitives.js';

export function invalidateHost({ solve = true, layout = false } = {}) {
  if (solve) state._solveDirty = true;
  if (layout) state._occludersDirty = true;
  state._canvasNeedsClear = true;
  state._keyholeTuningDirty = true;
  state._paintRectCount = 0;
  state._hitRectCount = 0;
  state._paintRectByKey.clear();
  state._viewer?.scene?.requestRender?.();
}

export function ensureOverlayDom() {
  state._root = document.getElementById(ROOT_ID);
  if (!state._root) {
    state._root = document.createElement('div');
    state._root.id = ROOT_ID;
    state._root.setAttribute('aria-hidden', 'true');
    const parent = state._viewer.container?.parentElement || document.body;
    if (state._viewer.container?.nextSibling)
      parent.insertBefore(state._root, state._viewer.container.nextSibling);
    else parent.appendChild(state._root);
  }
  state._canvas =
    state._root.querySelector?.(`#${CANVAS_ID}`) ||
    document.getElementById(CANVAS_ID);
  if (!state._canvas) {
    state._canvas = document.createElement('canvas');
    state._canvas.id = CANVAS_ID;
    state._root.appendChild(state._canvas);
  }
  state._root.setAttribute('aria-hidden', 'true');
  state._canvas.setAttribute('aria-hidden', 'true');
  // Each host owns its action list; a click from an earlier host's list is
  // ignored.
  if (!state._actions)
    presentActions({ owner: {}, items: [], status: '', announced: 0 });
  state._ctx = state._canvas.getContext('2d', {
    alpha: true,
    desynchronized: true,
  });
}

export function sizeCanvasSurface(canvas, ctx, width, height, dpr) {
  if (!canvas) return false;
  const backingWidth = Math.round(width * dpr);
  const backingHeight = Math.round(height * dpr);
  const changed =
    canvas.width !== backingWidth || canvas.height !== backingHeight;
  if (changed) {
    canvas.width = backingWidth;
    canvas.height = backingHeight;
  }
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
  ctx?.setTransform?.(dpr, 0, 0, dpr, 0, 0);
  return changed;
}

/**
 * Size the backing store to the live CSS box and DPR. A dormant host never
 * calls this, so a zero-source overlay keeps a 0x0 canvas instead of a
 * full-viewport buffer; `drawWorldOverlay` sizes lazily on the first frame
 * that actually has paint work.
 */
export function ensureCanvasSize() {
  if (!state._canvas || !state._viewer?.canvas) return false;
  const width = Math.max(
    0,
    Math.round(Number(state._viewer.canvas.clientWidth) || 0),
  );
  const height = Math.max(
    0,
    Math.round(Number(state._viewer.canvas.clientHeight) || 0),
  );
  const dpr = Math.max(1, Number(globalThis.window?.devicePixelRatio) || 1);
  const changed =
    state._canvas.width !== Math.round(width * dpr) ||
    state._canvas.height !== Math.round(height * dpr) ||
    state._canvasWidth !== width ||
    state._canvasHeight !== height ||
    state._canvasDpr !== dpr;
  state._resizeDirty = false;
  if (!changed) return false;
  sizeCanvasSurface(state._canvas, state._ctx, width, height, dpr);
  state._canvasWidth = width;
  state._canvasHeight = height;
  state._viewport.width = width;
  state._viewport.height = height;
  state._canvasDpr = dpr;
  state._occludersDirty = true;
  state._solveDirty = true;
  state._canvasNeedsClear = true;
  state._keyholeTuningDirty = true;
  // Resizing a canvas clears its backing store by definition.
  return true;
}

export function clearCanvasSurface(canvas, ctx) {
  if (!ctx || !canvas || !(canvas.width > 0) || !(canvas.height > 0)) return;
  ctx.setTransform?.(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.setTransform?.(state._canvasDpr, 0, 0, state._canvasDpr, 0, 0);
}

/** Clear the host-owned canvas through the single frame path. */
export function clearCanvas() {
  clearCanvasSurface(state._canvas, state._ctx);
  state._canvasNeedsClear = false;
}
