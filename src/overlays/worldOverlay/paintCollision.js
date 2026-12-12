/**
 * @module worldOverlay/paintCollision
 * @description Rect overlap helpers and the per-source anchor separation grid.
 */

import { state } from './state.js';

export function overlayRectIntersectsAny(
  rect,
  exclusions,
  count = exclusions.length,
) {
  for (let i = 0; i < count; i++) {
    const other = exclusions[i];
    if (
      rect.x < other.x + other.w &&
      rect.x + rect.w > other.x &&
      rect.y < other.y + other.h &&
      rect.y + rect.h > other.y
    )
      return true;
  }
  return false;
}

/**
 * Like `overlayRectIntersectsAny`, but only against exclusions that composite
 * BELOW the host — the ones a placement may never overlap at any cost.
 */
export function overlayRectIntersectsAnyHard(
  rect,
  exclusions,
  count = exclusions.length,
) {
  for (let i = 0; i < count; i++) {
    const other = exclusions[i];
    if (!other.hard) continue;
    if (
      rect.x < other.x + other.w &&
      rect.x + rect.w > other.x &&
      rect.y < other.y + other.h &&
      rect.y + rect.h > other.y
    )
      return true;
  }
  return false;
}

export function leastOverlappingPlacement(placements, exclusions, count) {
  let best = null;
  let bestArea = Number.POSITIVE_INFINITY;
  for (let i = 0; i < placements.length; i++) {
    const placement = placements[i];
    const rect = placement?.rect;
    if (!rect) continue;
    let overlapArea = 0;
    for (let j = 0; j < count; j++) {
      const other = exclusions[j];
      const overlapW =
        Math.min(rect.x + rect.w, other.x + other.w) -
        Math.max(rect.x, other.x);
      const overlapH =
        Math.min(rect.y + rect.h, other.y + other.h) -
        Math.max(rect.y, other.y);
      if (overlapW > 0 && overlapH > 0) overlapArea += overlapW * overlapH;
    }
    if (overlapArea < bestArea) {
      best = placement;
      bestArea = overlapArea;
    }
  }
  return best;
}

const SEP_CELL_OFFSET = 524288;
const SEP_CELL_STRIDE = 1048576;

function separationGridFor(domain, sourceId) {
  let grid = domain.sepGrids.get(sourceId);
  if (!grid) {
    grid = {
      stamp: 0,
      cellSize: 0,
      maxR: 0,
      indexList: [],
      indexCount: 0,
      cells: new Map(),
      degraded: false,
    };
    domain.sepGrids.set(sourceId, grid);
  }
  if (grid.stamp !== state._frameStamp) {
    if (grid.cells.size > grid.indexCount * 8 + 64) grid.cells.clear();
    grid.stamp = state._frameStamp;
    grid.indexCount = 0;
    grid.maxR = 0;
    grid.cellSize = 0;
    grid.degraded = false;
  }
  return grid;
}

function separationCellKey(cx, cy) {
  return (cx + SEP_CELL_OFFSET) * SEP_CELL_STRIDE + (cy + SEP_CELL_OFFSET);
}

function separationCellInRange(cx, cy) {
  return Math.abs(cx) < SEP_CELL_OFFSET && Math.abs(cy) < SEP_CELL_OFFSET;
}

function insertSeparationAnchor(grid, domain, slot) {
  const cx = Math.floor(domain.sepX[slot] / grid.cellSize);
  const cy = Math.floor(domain.sepY[slot] / grid.cellSize);
  if (!separationCellInRange(cx, cy)) {
    grid.degraded = true;
    return;
  }
  const key = separationCellKey(cx, cy);
  let cell = grid.cells.get(key);
  if (!cell) {
    cell = { stamp: 0, count: 0, indices: [] };
    grid.cells.set(key, cell);
  }
  if (cell.stamp !== state._frameStamp) {
    cell.stamp = state._frameStamp;
    cell.count = 0;
  }
  cell.indices[cell.count++] = slot;
}

function separationLinearClear(grid, domain, separation, x, y) {
  for (let i = 0; i < grid.indexCount; i++) {
    const k = grid.indexList[i];
    const dx = x - domain.sepX[k];
    const dy = y - domain.sepY[k];
    const required = separation > domain.sepR[k] ? separation : domain.sepR[k];
    if (dx * dx + dy * dy < required * required) return false;
  }
  return true;
}

export function anchorSeparationClear(domain, sourceId, separation, x, y) {
  const grid = separationGridFor(domain, sourceId);
  const needed = separation > grid.maxR ? separation : grid.maxR;
  if (needed > grid.cellSize) {
    grid.cellSize = Math.max(needed, 1);
    grid.cells.clear();
    for (let i = 0; i < grid.indexCount; i++)
      insertSeparationAnchor(grid, domain, grid.indexList[i]);
  }
  if (grid.degraded)
    return separationLinearClear(grid, domain, separation, x, y);
  const cx = Math.floor(x / grid.cellSize);
  const cy = Math.floor(y / grid.cellSize);
  if (!separationCellInRange(cx, cy)) {
    grid.degraded = true;
    return separationLinearClear(grid, domain, separation, x, y);
  }
  for (let gx = cx - 1; gx <= cx + 1; gx++) {
    for (let gy = cy - 1; gy <= cy + 1; gy++) {
      const cell = grid.cells.get(separationCellKey(gx, gy));
      if (!cell || cell.stamp !== state._frameStamp) continue;
      for (let j = 0; j < cell.count; j++) {
        const k = cell.indices[j];
        const dx = x - domain.sepX[k];
        const dy = y - domain.sepY[k];
        const required =
          separation > domain.sepR[k] ? separation : domain.sepR[k];
        if (dx * dx + dy * dy < required * required) return false;
      }
    }
  }
  return true;
}

export function acceptSeparationAnchor(domain, sourceId, slot, separation) {
  const grid = separationGridFor(domain, sourceId);
  grid.indexList[grid.indexCount++] = slot;
  if (separation > grid.maxR) grid.maxR = separation;
  insertSeparationAnchor(grid, domain, slot);
}
