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
  // 2026-12-11：新建 canvas 的默认 backing store 是 300×150。若宿主尚无
  // overlay 工作，这块未初始化的表面在 Chromium/Windows 上会先以不透明
  // 黑色合成到 WebGL 之上（左上角黑块，正好 300×150 CSS px）。先钉成
  // 0×0，等 drawWorldOverlay 第一次真正有绘制任务时再由 ensureCanvasSize
  // 扩到视口并 clear；这样休眠宿主不会留下任何可见像素。
  if (!state._canvas.style.width && !state._canvas.style.height) {
    state._canvas.width = 0;
    state._canvas.height = 0;
    state._canvas.style.width = '0px';
    state._canvas.style.height = '0px';
  }
  state._root.setAttribute('aria-hidden', 'true');
  state._canvas.setAttribute('aria-hidden', 'true');
  // Each host owns its action list; a click from an earlier host's list is
  // ignored.
  if (!state._actions)
    presentActions({ owner: {}, items: [], status: '', announced: 0 });
  // 不启用 desynchronized：低延迟 2D 表面在首帧 clear 前可能把未初始化
  // 缓冲直接合成成黑块，且本层的标签绘制不需要亚帧延迟。
  state._ctx = state._canvas.getContext('2d', {
    alpha: true,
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
