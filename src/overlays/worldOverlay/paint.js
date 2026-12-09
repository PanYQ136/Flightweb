/**
 * @module worldOverlay/paint
 * @description Projection, placement, solve, and paint frame pipeline for the
 * shared world-overlay host, plus the hit-test and diagnostics read surfaces.
 * Extracted mechanically from worldOverlay.js.
 */

import * as Cesium from 'cesium';
import {
  createCyberSonarSampler,
  isCyberContactSonarActive as isCyberSonarActive,
  CYBER_SONAR_RENDER_INTERVAL_MS,
} from '../../cyberSonar.js';
import {
  getKeyholeFadeTuning,
  getKeyholeGeometry,
  keyholeLabelAlphaFromGeometry,
} from '../../celestialRing.js';
import {
  altitudeFade,
  altitudeScale,
  distanceFade,
  distanceScale,
  measureOverlayEntry,
  paintOverlayEntry,
  placementVariants,
} from '../worldOverlayDraw.js';
import { state } from './state.js';
import { ensureCanvasSize, clearCanvas } from './host.js';
import {
  sourceActive,
  getOrCreateDomain,
  isProtected,
  paintLaneForOverlayEntry,
  rebuildDirtySourceCohorts,
} from './cohorts.js';
import {
  activeFadeCount,
  activeLeaderAnimationCount,
  overlayHasPaintWork,
} from './activity.js';
import { refreshUiOccluders } from './occluders.js';
import { syncAccessibleActions } from './accessible.js';
import {
  AMBIENT_CARD_COLLISION_CAPACITY,
  DEFAULT_MOVING_SOLVE_MS,
  WORLD_OVERLAY_PAINT_LANES,
  nowMs,
  entryKey,
  compareProtectedCandidates,
  comparePaintItems,
  sortPooledRange,
  zeroDemandEntry,
  pruneKeyedIndex,
} from '../worldOverlayPrimitives.js';

/**
 * Return true when a rectangle intersects any cached UI exclusion box.
 * `count` lets pooled buffers expose a live prefix without truncating.
 */
function overlayRectIntersectsAny(rect, exclusions, count = exclusions.length) {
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
function overlayRectIntersectsAnyHard(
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

function leastOverlappingPlacement(placements, exclusions, count) {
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

function prepareProjectionMatrix() {
  const camera = state._viewer.camera;
  const matrix = Cesium.Matrix4.multiply(
    camera.frustum.projectionMatrix,
    camera.viewMatrix,
    state._scratchViewProjection,
  );
  state._viewProjectionScalars.m0 = matrix[0];
  state._viewProjectionScalars.m1 = matrix[1];
  state._viewProjectionScalars.m3 = matrix[3];
  state._viewProjectionScalars.m4 = matrix[4];
  state._viewProjectionScalars.m5 = matrix[5];
  state._viewProjectionScalars.m7 = matrix[7];
  state._viewProjectionScalars.m8 = matrix[8];
  state._viewProjectionScalars.m9 = matrix[9];
  state._viewProjectionScalars.m11 = matrix[11];
  state._viewProjectionScalars.m12 = matrix[12];
  state._viewProjectionScalars.m13 = matrix[13];
  state._viewProjectionScalars.m15 = matrix[15];
  return state._viewProjectionScalars;
}

function prepareProjection() {
  const viewProjection = prepareProjectionMatrix();
  const camera = state._viewer.camera.positionWC;
  if (
    camera.x !== state._occluderCameraX ||
    camera.y !== state._occluderCameraY ||
    camera.z !== state._occluderCameraZ
  ) {
    state._occluder.cameraPosition = camera;
    state._occluderCameraX = camera.x;
    state._occluderCameraY = camera.y;
    state._occluderCameraZ = camera.z;
  }
  return viewProjection;
}

function getProjectionRecord(entry) {
  let record = state._records.get(entry._overlayKey);
  if (!record) {
    record = {
      key: entry._overlayKey,
      entry,
      position: new Cesium.Cartesian3(),
      screen: { x: 0, y: 0 },
      layout: entry._overlayLayout,
      placements: [],
      // C-4: `placementPool` is the stable full-capacity variant buffer that
      // `placementVariants` rewrites in place; `placements` is the compacted
      // live prefix the arbiter reads, with a null tail instead of a per-frame
      // length truncation. `placementCount` marks the valid segment, so the
      // backing stores are never shrunk and re-grown.
      placementPool: [],
      placementCount: 0,
      candidate: null,
      distanceAlpha: 1,
      paintScale: 1,
      leaderProgress: 1,
      contentAlpha: 1,
      altitudeAlpha: 1,
      sourceAlpha: 1,
      protectedPlacement: null,
      distanceOptions: {},
      altitudeOptions: {},
      placementInput: {},
      scaledPaintPlacement: { rect: {} },
    };
    record.candidate = {
      key: record.key,
      layerId: entry.source,
      sourceId: entry.id,
      priority: entry.priority,
      centerDistance: 0,
      keyholeAlpha: 1,
      placements: record.placements,
      screenX: 0,
      screenY: 0,
      frameStamp: 0,
      // Declared up front so the arbiter's per-solve scalar caches land in
      // stable double fields instead of transitioning the shape every frame.
      _anchorX: 0,
      _anchorY: 0,
      _record: record,
    };
    state._records.set(record.key, record);
  }
  record.entry = entry;
  record.layout = entry._overlayLayout;
  record.candidate.layerId = entry.source;
  record.candidate.sourceId = entry.id;
  record.candidate.priority = entry.priority;
  record.candidate.stateless = entry.stateless;
  record.distanceOptions.minDistance = entry.minDistance;
  record.distanceOptions.maxDistance = entry.maxDistance;
  record.distanceOptions.fadeStartRatio = entry.distanceFadeStartRatio;
  record.altitudeOptions.minAltitude = entry.minAltitude;
  record.altitudeOptions.fadeStart = entry.altitudeFadeStart;
  record.altitudeOptions.fadeEnd = entry.altitudeFadeEnd;
  return record;
}

function resetFrameDomains() {
  for (let d = 0; d < state._domainList.length; d++) {
    const domain = state._domainList[d];
    // `candidateMap` keeps its table across frames; membership is expressed by
    // `candidate.frameStamp`, and demand tallies are zeroed rather than cleared
    // because `Map#clear` reallocates the backing hash table every call. Stale
    // keys still have to go somewhere, so the index is pruned here — before the
    // frame republishes it — against the previous frame's live cohort.
    pruneKeyedIndex(domain.candidateMap, domain.candidateCount);
    domain.candidateCount = 0;
    domain.protectedCount = 0;
    domain.protectedRectCount = 0;
    domain.sepCount = 0;
    domain.demandBySource.forEach(zeroDemandEntry);
    domain.capacity = 0;
    domain.moving = false;
    domain.solveIntervalMs = Number.POSITIVE_INFINITY;
  }
}

// Evaluate optional scene presentation outside the shared projection hot path.
// Passing records (rather than intermediate doubles) also avoids boxing the
// ordinary moving-source workload at a non-inlined call boundary.
function applyPresentation(entry, source, record) {
  try {
    const scale = Number(
      typeof entry.presentationScale === 'function'
        ? entry.presentationScale()
        : entry.presentationScale,
    );
    record.paintScale *= Number.isFinite(scale) ? Math.max(0, scale) : 1;
    const alpha = Number(
      typeof entry.sourceAlpha === 'function'
        ? entry.sourceAlpha()
        : entry.sourceAlpha,
    );
    record.sourceAlpha =
      source.options.alpha *
      (Number.isFinite(alpha) ? Math.max(0, Math.min(1, alpha)) : 1);
    const leader = Number(
      typeof entry.leaderProgress === 'function'
        ? entry.leaderProgress()
        : entry.leaderProgress,
    );
    record.leaderProgress = Number.isFinite(leader)
      ? Math.max(0, Math.min(1, leader))
      : 1;
    const content = Number(
      typeof entry.contentAlpha === 'function'
        ? entry.contentAlpha()
        : entry.contentAlpha,
    );
    record.contentAlpha = Number.isFinite(content)
      ? Math.max(0, Math.min(1, content))
      : 1;
    return true;
  } catch {
    return false;
  }
}

function snapshotAndProject(entry, source, viewProjection, keyhole) {
  const record = getProjectionRecord(entry);
  let position;
  try {
    position =
      typeof entry.position === 'function' ? entry.position() : entry.position;
  } catch {
    return null;
  }
  if (
    !position ||
    !Number.isFinite(position.x) ||
    !Number.isFinite(position.y) ||
    !Number.isFinite(position.z)
  ) {
    return null;
  }
  record.position.x = position.x;
  record.position.y = position.y;
  record.position.z = position.z;

  const { x: px, y: py, z: pz } = record.position;
  const clipW =
    viewProjection.m3 * px +
    viewProjection.m7 * py +
    viewProjection.m11 * pz +
    viewProjection.m15;
  if (!(clipW > 0)) return null;
  const invW = 1 / clipW;
  record.screen.x =
    ((viewProjection.m0 * px +
      viewProjection.m4 * py +
      viewProjection.m8 * pz +
      viewProjection.m12) *
      invW *
      0.5 +
      0.5) *
    state._canvasWidth;
  record.screen.y =
    (0.5 -
      (viewProjection.m1 * px +
        viewProjection.m5 * py +
        viewProjection.m9 * pz +
        viewProjection.m13) *
        invW *
        0.5) *
    state._canvasHeight;
  if (
    entry.safeTopRatio > 0 &&
    !(entry.pinned && entry.pinnedBypassesSafeTop)
  ) {
    const safeTop = Math.min(
      entry.safeTopMaxPx,
      state._canvasHeight * entry.safeTopRatio,
    );
    if (record.screen.y < safeTop) return null;
  }
  if (
    !isOverlayPointVisible(
      entry,
      record.position,
      record.screen,
      state._viewport,
      state._occluder,
    )
  )
    return null;

  // Doubles crossing a non-inlined call boundary are boxed, so the two hot
  // scalar steps stay local: the range is computed inline, and the common
  // "no far limit" fade policy resolves without calling out at all. Both are
  // exact restatements of `Cartesian3.distance` / `distanceFade`.
  const cameraPosition = state._viewer.camera.positionWC;
  const rangeX = cameraPosition.x - record.position.x;
  const rangeY = cameraPosition.y - record.position.y;
  const rangeZ = cameraPosition.z - record.position.z;
  const distance = Math.sqrt(
    rangeX * rangeX + rangeY * rangeY + rangeZ * rangeZ,
  );
  record.distanceAlpha =
    entry.maxDistance === Number.POSITIVE_INFINITY
      ? distance >= entry.minDistance
        ? 1
        : 0
      : distanceFade(distance, record.distanceOptions);
  const cameraAltitude = state._viewer.camera.positionCartographic?.height;
  record.paintScale = entry.distanceScale
    ? distanceScale(distance, entry.distanceScale)
    : 1;
  // D-8: the piecewise camera-altitude curve has a single canonical
  // implementation (`altitudeScale` in worldOverlayDraw.js). `entry.altitudeScale`
  // is always normalized (finite, ordered stops), so the shared helper is
  // exactly equivalent to the copy that used to be inlined here. The call
  // passes one double plus the curve object — the same shape as the
  // `distanceScale` call above — not five loose doubles.
  if (entry.altitudeScale && Number.isFinite(cameraAltitude)) {
    record.paintScale *= altitudeScale(cameraAltitude, entry.altitudeScale);
  }
  record.altitudeAlpha =
    entry.altitudeFadeEnd === Number.POSITIVE_INFINITY
      ? Number.isFinite(cameraAltitude) && cameraAltitude < entry.minAltitude
        ? 0
        : 1
      : altitudeFade(cameraAltitude, record.altitudeOptions);
  record.leaderProgress = 1;
  record.contentAlpha = 1;
  if (
    entry.presentationScale !== 1 ||
    entry.leaderProgress !== 1 ||
    entry.contentAlpha !== 1 ||
    typeof entry.sourceAlpha === 'function'
  ) {
    if (!applyPresentation(entry, source, record)) return null;
  } else {
    record.sourceAlpha = source.options.alpha * entry.sourceAlpha;
  }
  if (
    record.distanceAlpha <= 0 ||
    record.paintScale <= 0 ||
    record.altitudeAlpha <= 0 ||
    record.sourceAlpha <= 0
  )
    return null;

  measureOverlayEntry(state._ctx, entry, record.layout);
  record.placementInput.anchorX = record.screen.x;
  record.placementInput.anchorY = record.screen.y;
  record.placementInput.width = record.layout.w * record.paintScale;
  record.placementInput.height = record.layout.h * record.paintScale;
  record.placementInput.viewportWidth = state._canvasWidth;
  record.placementInput.viewportHeight = state._canvasHeight;
  if (entry.anchorRadiusPx > 0) {
    const anchorScale = entry.anchorRadiusScale
      ? distanceScale(distance, entry.anchorRadiusScale)
      : 1;
    const anchorRadius = entry.anchorRadiusPx * anchorScale;
    record.placementInput.gap =
      anchorRadius +
      Math.max(entry.minAnchorGapPx, anchorRadius + entry.anchorGapPaddingPx);
    record.placementInput.leaderOffset = anchorRadius;
  } else {
    record.placementInput.gap = entry.gapPx;
    record.placementInput.leaderOffset = entry.leaderOffsetPx;
  }
  record.placementInput.preferred = entry.placement;
  record.placementInput.verticalOnly = entry.verticalOnly;
  record.placementInput.viewportMargin = entry.viewportMargin;
  placementVariants(record.placementInput, record.placementPool);
  // UI exclusion is a PREFERENCE for chrome that composites ABOVE the host, and
  // a HARD VETO for chrome that composites below it.
  //
  // The soft half exists because deleting an entry whose every variant collides
  // is what made cards hop between corners and then fade out near a panel, and
  // what left cockpit with nothing. Keeping the placement is safe only when the
  // chrome paints over the card anyway.
  //
  // That justification fails for chrome UNDER the host — `#intel-hud` is z2,
  // below both host surfaces — where a kept placement would render ON TOP of the
  // HUD text. Labels never cover the UI, so those rects keep the absolute veto.
  //
  // C-4: survivors are compacted into the exposed buffer and the tail is
  // null-marked instead of truncating `length`, so the pooled backing stores
  // survive every frame. The arbiter skips null slots through its existing
  // `rectIsFinite(placement?.rect)` guards, and `state.lastPlacement` keeps
  // referencing live pool objects, so fade fallbacks behave exactly as before.
  const pool = record.placementPool;
  const placements = record.placements;
  let softClear = 0;
  for (let i = 0; i < pool.length; i++) {
    const placement = pool[i];
    if (overlayRectIntersectsAny(placement.rect, state._uiOcclusionRects))
      continue;
    placements[softClear++] = placement;
  }
  if (softClear === 0) {
    // Nothing is clear of everything: fall back to placements that at least
    // clear the below-host chrome, and veto the entry if even that is impossible.
    let hardClear = 0;
    for (let i = 0; i < pool.length; i++) {
      const placement = pool[i];
      if (overlayRectIntersectsAnyHard(placement.rect, state._uiOcclusionRects))
        continue;
      placements[hardClear++] = placement;
    }
    softClear = hardClear;
  }
  for (let i = softClear; i < pool.length; i++) placements[i] = null;
  if (placements.length !== pool.length) placements.length = pool.length;
  record.placementCount = softClear;
  if (softClear === 0) return null;
  let centerDistance = Number.POSITIVE_INFINITY;
  let closestCenterX = 0;
  let closestCenterY = 0;
  for (let i = 0; i < record.placementCount; i++) {
    const placement = placements[i];
    // `Math.hypot` is variadic and allocates per call; screen-space offsets
    // never approach the overflow range it exists to guard.
    const dx = placement.centerX - keyhole.centerX;
    const dy = placement.centerY - keyhole.centerY;
    const distanceFromCenter = Math.sqrt(dx * dx + dy * dy);
    if (distanceFromCenter < centerDistance) {
      centerDistance = distanceFromCenter;
      closestCenterX = placement.centerX;
      closestCenterY = placement.centerY;
    }
  }
  // Shared keyhole alpha is radial and monotonic, so the closest surviving
  // placement is exactly the maximum-alpha placement. Evaluate the shared
  // helper once, then evaluate the final chosen rectangle again at paint.
  record.candidate.keyholeAlpha =
    entry.edgeFade === 'keyhole'
      ? centerDistance <= keyhole.radius
        ? 1
        : keyholeLabelAlphaFromGeometry(closestCenterX, closestCenterY, keyhole)
      : 1;
  record.candidate.centerDistance = centerDistance;
  // Anchor separation is authored in unscaled CSS px; the shipped pass scaled it
  // with the card, so a zoomed-out (smaller) card needs proportionally less room.
  record.candidate.minAnchorSeparationPx =
    entry.minAnchorSeparationPx > 0
      ? entry.minAnchorSeparationPx * record.paintScale
      : 0;
  record.candidate.screenX = record.screen.x;
  record.candidate.screenY = record.screen.y;
  return record;
}

/**
 * C-5: uniform-grid neighborhood index over a domain's accepted separation
 * anchors, one grid per source. The cell size is always at least
 * `max(queryRadius, largestAcceptedRadius)`, so every pair that could violate
 * `dist < max(r1, r2)` lives in the 3x3 cell neighborhood and the exact
 * per-pair test below stays byte-for-byte the shipped one. The grid is rebuilt
 * only when a larger radius arrives (rare: radii are paintScale-scaled and
 * homogeneous within a source), and cell records are frame-stamped so nothing
 * is cleared or reallocated per frame in steady state.
 */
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

function anchorSeparationClear(domain, sourceId, separation, x, y) {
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

function acceptSeparationAnchor(domain, sourceId, slot, separation) {
  const grid = separationGridFor(domain, sourceId);
  grid.indexList[grid.indexCount++] = slot;
  if (separation > grid.maxR) grid.maxR = separation;
  insertSeparationAnchor(grid, domain, slot);
}

/**
 * Project every active cohort into the pooled per-domain candidate buffers.
 * Nothing here allocates per painted entry in steady state: records, candidate
 * objects, placement objects, and the domain buffers are all reused, and live
 * membership is carried by `candidate.frameStamp` instead of a rebuilt map.
 */
function collectFrameCandidates(keyhole, viewProjection) {
  rebuildDirtySourceCohorts();
  resetFrameDomains();
  let candidateCount = 0;
  let projectedCount = 0;
  for (let s = 0; s < state._sourceList.length; s++) {
    const source = state._sourceList[s];
    if (!sourceActive(source)) continue;
    for (let c = 0; c < source.cohortCount; c++) {
      const domainId = source.cohortDomainIds[c];
      const cohort = source.cohortLists[c];
      const domain = getOrCreateDomain(domainId);
      domain.capacity =
        domainId === 'ambient-card'
          ? Math.min(
              AMBIENT_CARD_COLLISION_CAPACITY,
              domain.capacity + source.options.collisionCapacity,
            )
          : Math.max(domain.capacity, source.options.collisionCapacity);
      domain.moving ||= source.options.moving;
      domain.solveIntervalMs = Math.min(
        domain.solveIntervalMs,
        source.options.solveIntervalMs,
      );
      domain.demandBySource.set(
        source.id,
        source.demandByDomain.get(domainId) || 0,
      );
      domain.limitsBySource.set(source.id, source.options.maxVisible);
      candidateCount += cohort.length;
      for (let i = 0; i < cohort.length; i++) {
        const entry = cohort[i];
        // Source-owned stable slots are dereferenced on every frame, before
        // the numeric projection path. Ambient CCTV has no pre-frame chrome;
        // the shipped pinned-card exception remains immediate feedback.
        if (entry.requireImage && !entry.pinned) {
          const imageSlot = entry._overlayImageSlot;
          if (
            imageSlot
              ? !(imageSlot.stamp > 0) || !imageSlot.frame
              : !entry.image
          )
            continue;
        }
        const record = snapshotAndProject(
          entry,
          source,
          viewProjection,
          keyhole,
        );
        if (!record) continue;
        // Anchor separation runs HERE, not inside the arbiter. The shipped pass
        // filtered the candidate list and then drew it; rejecting inside the
        // arbiter's fill loop instead leaves the source's quota permanently
        // unfillable, so it rebuilds its spatial queue every solve and blows the
        // per-frame allocation budget. Filtering first keeps the quota honest.
        // Cohorts arrive in rank order (nearest/highest priority first), which is
        // the order the shipped greedy accept used.
        const separation = record.candidate.minAnchorSeparationPx;
        if (separation > 0 && !isProtected(record.entry)) {
          if (
            !anchorSeparationClear(
              domain,
              source.id,
              separation,
              record.candidate.screenX,
              record.candidate.screenY,
            )
          )
            continue;
          const slot = domain.sepCount++;
          domain.sepX[slot] = record.candidate.screenX;
          domain.sepY[slot] = record.candidate.screenY;
          domain.sepR[slot] = separation;
          domain.sepSource[slot] = source.id;
          acceptSeparationAnchor(domain, source.id, slot, separation);
        }
        projectedCount++;
        if (isProtected(record.entry)) {
          domain.protectedCandidates[domain.protectedCount++] =
            record.candidate;
        } else {
          record.candidate.frameStamp = state._frameStamp;
          domain.candidates[domain.candidateCount++] = record.candidate;
          domain.candidateMap.set(record.key, record.candidate);
        }
      }
    }
  }

  for (let d = 0; d < state._domainList.length; d++) {
    const domain = state._domainList[d];
    sortPooledRange(
      domain.protectedCandidates,
      domain.protectedCount,
      compareProtectedCandidates,
    );
    for (let p = 0; p < domain.protectedCount; p++) {
      const candidate = domain.protectedCandidates[p];
      let placement = null;
      for (let i = 0; i < candidate._record.placementCount; i++) {
        const candidatePlacement = candidate.placements[i];
        if (
          overlayRectIntersectsAny(
            candidatePlacement.rect,
            domain.protectedRects,
            domain.protectedRectCount,
          )
        )
          continue;
        placement = candidatePlacement;
        break;
      }
      placement ||= leastOverlappingPlacement(
        candidate.placements,
        domain.protectedRects,
        domain.protectedRectCount,
      );
      candidate._record.protectedPlacement = placement;
      if (placement)
        domain.protectedRects[domain.protectedRectCount++] = placement.rect;
    }
    for (let a = 0; a < domain.candidateCount; a++) {
      const candidate = domain.candidates[a];
      const placements = candidate.placements;
      let count = 0;
      for (let i = 0; i < candidate._record.placementCount; i++) {
        const placement = placements[i];
        if (
          overlayRectIntersectsAny(
            placement.rect,
            domain.protectedRects,
            domain.protectedRectCount,
          )
        )
          continue;
        placements[count++] = placement;
      }
      // C-4: null-mark the rejected tail instead of truncating the buffer.
      for (let i = count; i < placements.length; i++) placements[i] = null;
      candidate._record.placementCount = count;
      if (count === 0) candidate.frameStamp = 0;
    }
    let count = 0;
    for (let i = 0; i < domain.candidateCount; i++) {
      if (domain.candidates[i].frameStamp !== state._frameStamp) continue;
      domain.candidates[count++] = domain.candidates[i];
    }
    domain.candidateCount = count;
    domain.candidates.length = count;
    domain.protectedCandidates.length = domain.protectedCount;
    domain.protectedRects.length = domain.protectedRectCount;
    if (!Number.isFinite(domain.solveIntervalMs))
      domain.solveIntervalMs = DEFAULT_MOVING_SOLVE_MS;
  }
  let candidateIndexSize = 0;
  for (let d = 0; d < state._domainList.length; d++)
    candidateIndexSize += state._domainList[d].candidateMap.size;
  state._diagnostics.candidateIndexSize = candidateIndexSize;
  state._diagnostics.candidateCount = candidateCount;
  state._diagnostics.projectedCount = projectedCount;
}

function addPaintItem(record, placement, temporalAlpha, selected) {
  if (!record || !placement) return;
  const item =
    state._paintItemPool[state._paintCount] ||
    (state._paintItemPool[state._paintCount] = {});
  item.record = record;
  item.placement = placement;
  item.temporalAlpha = temporalAlpha;
  item.selected = selected;
  item.lane = paintLaneForOverlayEntry(record.entry);
  item.zIndex = record.entry.zIndex;
  item.key = record.key;
  state._paintQueue[state._paintCount++] = item;
}

function sourceCanPaint(sourceId) {
  const source = state._sources.get(sourceId);
  return !!source && sourceActive(source);
}

function solveDomains(timestamp) {
  state._paintCount = 0;
  let solveMs = 0;
  let selectedCount = 0;
  let fadingCount = 0;
  let solveRevision = 0;
  for (let d = 0; d < state._domainList.length; d++) {
    const domain = state._domainList[d];
    const movingSolveDue =
      domain.moving && timestamp - domain.lastSolveAt >= domain.solveIntervalMs;
    if (state._solveDirty || movingSolveDue) {
      const started = nowMs();
      domain.arbiter.solve(domain.candidates, {
        capacity: Math.min(domain.capacity, domain.candidates.length),
        demandByLayer: domain.demandBySource,
        limitsByLayer: domain.limitsBySource,
        now: timestamp,
        // The host publishes its own pooled counters below, so duplicating a
        // per-layer diagnostic object in the arbiter adds no observable data.
        collectDiagnostics: false,
      });
      solveMs += nowMs() - started;
      domain.lastSolveAt = timestamp;
    }
    for (let p = 0; p < domain.protectedCount; p++) {
      const record = domain.protectedCandidates[p]._record;
      addPaintItem(
        record,
        record.protectedPlacement,
        record.entry.temporalAlpha,
        true,
      );
      selectedCount++;
    }
    const rendered = domain.arbiter.renderEntries(
      domain.candidateMap,
      timestamp,
      domain.renderEntries,
      domain.limitsBySource,
    );
    for (let r = 0; r < rendered.length; r++) {
      const renderedEntry = rendered[r];
      const candidate = renderedEntry.candidate;
      const record = candidate?._record;
      if (!record || !sourceCanPaint(record.entry.source)) continue;
      if (renderedEntry.selected && candidate.frameStamp !== state._frameStamp)
        continue;
      // No second UI veto here. The placement already went through the
      // exclusion preference at projection; re-testing it meant that a panel
      // expanding over a settled card evicted the card outright — it popped
      // out and then had to fade back in — instead of simply sliding beneath
      // the chrome that composites above this host anyway.
      addPaintItem(
        record,
        renderedEntry.placement,
        renderedEntry.temporalAlpha * record.entry.temporalAlpha,
        renderedEntry.selected,
      );
      if (renderedEntry.selected) selectedCount++;
      else fadingCount++;
    }
    solveRevision += domain.arbiter.solveRevision;
  }
  state._paintQueue.length = state._paintCount;
  state._solveDirty = false;
  state._diagnostics.solveMs = solveMs;
  state._diagnostics.selectedCount = selectedCount;
  state._diagnostics.fadingCount = fadingCount;
  state._diagnostics.solveRevision = solveRevision;
}

function publishPaintRect(item) {
  const { record, placement } = item;
  const rect =
    state._paintRectPool[state._paintRectCount] ||
    (state._paintRectPool[state._paintRectCount] = {});
  state._paintRectCount++;
  rect.anchorX = placement.anchorX;
  rect.anchorY = placement.anchorY;
  rect.x = placement.rect.x;
  rect.y = placement.rect.y;
  rect.w = placement.rect.w;
  rect.h = placement.rect.h;
  rect.sourceId = record.entry.source;
  rect.entryId = record.entry.id;
  rect.entry = record.entry;
  rect.key = record.key;
  rect.stamp = state._frameStamp;
  state._paintRectByKey.set(record.key, rect);
  if (record.entry.interactive) state._hitRects[state._hitRectCount++] = rect;
}

function paintEntryItem(item, keyhole, sonar) {
  const { record, placement } = item;
  const entry = record.entry;
  let keyholeAlpha = 1;
  if (entry.edgeFade === 'keyhole') {
    const keyholeX = placement.centerX - keyhole.centerX;
    const keyholeY = placement.centerY - keyhole.centerY;
    keyholeAlpha =
      keyholeX * keyholeX + keyholeY * keyholeY <=
      keyhole.radius * keyhole.radius
        ? 1
        : keyholeLabelAlphaFromGeometry(
            placement.centerX,
            placement.centerY,
            keyhole,
          );
  }
  // All five channels are normalized at their source. Keep the multiply on
  // the hot paint path so its intermediate doubles remain unboxed.
  const finalAlpha =
    record.sourceAlpha *
    item.temporalAlpha *
    record.distanceAlpha *
    record.altitudeAlpha *
    keyholeAlpha *
    (sonar ? sonar.label(sonar.at(placement.anchorX, placement.anchorY)) : 1);
  if (finalAlpha <= 0.001) return;
  if (record.paintScale === 1) {
    paintOverlayEntry(
      state._ctx,
      entry,
      placement,
      finalAlpha,
      record.leaderProgress,
      record.contentAlpha,
    );
  } else {
    const scaled = localizeScaledPlacement(
      placement,
      record.paintScale,
      record.scaledPaintPlacement,
    );
    state._ctx.save();
    state._ctx.translate(placement.rect.x, placement.rect.y);
    state._ctx.scale(record.paintScale, record.paintScale);
    paintOverlayEntry(
      state._ctx,
      entry,
      scaled,
      finalAlpha,
      record.leaderProgress,
      record.contentAlpha,
    );
    state._ctx.restore();
  }
  publishPaintRect(item);
  if (state._paintedBySource[entry.source] === undefined) {
    state._paintedBySource[entry.source] = 0;
    state._paintedSourceKeys.push(entry.source);
  }
  state._paintedBySource[entry.source]++;
}

function paintFrame(keyhole) {
  const started = nowMs();
  const sonar = isCyberSonarActive()
    ? createCyberSonarSampler(state._canvasWidth, state._canvasHeight, started)
    : null;
  clearCanvas();
  state._paintRectCount = 0;
  state._hitRectCount = 0;
  sortPooledRange(state._paintQueue, state._paintCount, comparePaintItems);
  // The shared canvas is not clipped either. Cards already avoid solid chrome
  // by placement, and every occluder composites above this host in the DOM, so
  // the clip could only ever carve voids out of legitimate world content.
  state._ctx.save();
  let itemIndex = 0;
  for (let lane = 0; lane < WORLD_OVERLAY_PAINT_LANES.length; lane++) {
    while (
      itemIndex < state._paintCount &&
      state._paintQueue[itemIndex].lane === lane
    ) {
      paintEntryItem(state._paintQueue[itemIndex], keyhole, sonar);
      itemIndex++;
    }
  }
  state._ctx.restore();
  state._diagnostics.paintedCount = state._paintRectCount;
  state._diagnostics.hitRectCount = state._hitRectCount;
  state._diagnostics.paintItemPoolSize = state._paintItemPool.length;
  state._diagnostics.paintRectPoolSize = state._paintRectPool.length;
  state._diagnostics.paintMs = nowMs() - started;
  syncAccessibleActions();
  state._canvasNeedsClear = state._paintRectCount > 0;
}

function localizeScaledPlacement(placement, scale, out) {
  const x = placement.rect.x;
  const y = placement.rect.y;
  out.corner = placement.corner;
  out.rect.x = 0;
  out.rect.y = 0;
  out.rect.w = placement.rect.w / scale;
  out.rect.h = placement.rect.h / scale;
  out.centerX = (placement.centerX - x) / scale;
  out.centerY = (placement.centerY - y) / scale;
  out.anchorX = (placement.anchorX - x) / scale;
  out.anchorY = (placement.anchorY - y) / scale;
  out.leadFromX = (placement.leadFromX - x) / scale;
  out.leadFromY = (placement.leadFromY - y) / scale;
  out.paintScale = scale;
  out.leaderOffset = placement.leaderOffset;
  if (out.leaderOffset !== 0) out.leaderOffset /= scale;
  out.leadToX = (placement.leadToX - x) / scale;
  out.leadToY = (placement.leadToY - y) / scale;
  return out;
}

function resetFrameDiagnostics() {
  state._diagnostics.candidateCount = 0;
  state._diagnostics.projectedCount = 0;
  state._diagnostics.selectedCount = 0;
  state._diagnostics.fadingCount = 0;
  state._diagnostics.paintedCount = 0;
  state._diagnostics.hitRectCount = 0;
  state._diagnostics.projectionMs = 0;
  state._diagnostics.solveMs = 0;
  state._diagnostics.paintMs = 0;
  for (let i = 0; i < state._paintedSourceKeys.length; i++) {
    state._paintedBySource[state._paintedSourceKeys[i]] = 0;
  }
}

export function drawWorldOverlay() {
  if (state._sonarRenderTimer !== null) {
    clearTimeout(state._sonarRenderTimer);
    state._sonarRenderTimer = null;
  }
  if (state._destroyed || !state._viewer || !state._canvas || !state._ctx)
    return;
  const timestamp = nowMs();
  if (!overlayHasPaintWork(timestamp)) {
    resetFrameDiagnostics();
    state._solveDirty = false;
    if (state._canvasNeedsClear) clearCanvas();
    if (state._accessibilitySignature) {
      state._hitRectCount = 0;
      syncAccessibleActions();
    }
    return;
  }
  if (state._resizeDirty) ensureCanvasSize();
  if (state._canvasWidth <= 0 || state._canvasHeight <= 0) return;
  state._frameStamp++;
  refreshUiOccluders(
    timestamp,
    state._occludersUpdatedAt === Number.NEGATIVE_INFINITY,
  );
  resetFrameDiagnostics();
  const projectionStarted = nowMs();
  // C-10: the shared tuning snapshot is cached and only re-read when a host
  // mutation, resize, or lifecycle transition invalidated it — no per-frame
  // object allocation on the steady-state path.
  if (!state._keyholeFadeTuning || state._keyholeTuningDirty) {
    state._keyholeFadeTuning = Object.freeze(getKeyholeFadeTuning());
    state._keyholeTuningDirty = false;
  }
  const fadeTuning = state._keyholeFadeTuning;
  if (
    !state._keyhole ||
    state._keyholeWidth !== state._canvasWidth ||
    state._keyholeHeight !== state._canvasHeight ||
    state._keyholeFadeRatio !== fadeTuning.fadeRatio ||
    state._keyholeOutsideOpacity !== fadeTuning.outsideOpacity
  ) {
    state._keyhole = getKeyholeGeometry(
      state._canvasWidth,
      state._canvasHeight,
    );
    state._keyholeWidth = state._canvasWidth;
    state._keyholeHeight = state._canvasHeight;
    state._keyholeFadeRatio = fadeTuning.fadeRatio;
    state._keyholeOutsideOpacity = fadeTuning.outsideOpacity;
  }
  const keyhole = state._keyhole;
  const viewProjection = prepareProjection();
  collectFrameCandidates(keyhole, viewProjection);
  state._diagnostics.projectionMs = nowMs() - projectionStarted;
  solveDomains(timestamp);
  paintFrame(keyhole);
  // Labels-only layers need a bounded sweep refresh even with detection off.
  // Empty/hidden hosts and teardown never retain scanner render demand.
  if (state._paintRectCount > 0 && isCyberSonarActive()) {
    state._sonarRenderTimer = setTimeout(() => {
      state._sonarRenderTimer = null;
      if (!state._destroyed && isCyberSonarActive())
        state._viewer?.scene?.requestRender?.();
    }, CYBER_SONAR_RENDER_INTERVAL_MS);
  }
  const animationsRemaining =
    activeFadeCount(timestamp) + activeLeaderAnimationCount(timestamp);
  if (animationsRemaining > 0) state._viewer.scene.requestRender?.();
}

/**
 * True when a candidate survives the explicit horizon/viewport policies.
 * The horizon test prefers `entry.cullPosition` when the source supplied one
 * (see normalizeOverlayEntry) so a sub-ellipsoid render anchor is not
 * false-hidden near the limb; everything else still uses the render position.
 */
export function isOverlayPointVisible(
  entry,
  position,
  screen,
  viewport,
  occluder,
) {
  if (
    !position ||
    !Number.isFinite(position.x) ||
    !Number.isFinite(position.y) ||
    !Number.isFinite(position.z)
  ) {
    return false;
  }
  if (
    entry?.horizonCull !== false &&
    occluder?.isPointVisible &&
    !occluder.isPointVisible(entry?.cullPosition || position)
  ) {
    return false;
  }
  const x = screen?.x;
  const y = screen?.y;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  const padding = Math.max(0, Number(entry?.viewportPadding) || 0);
  return (
    x >= -padding &&
    x <= viewport.width + padding &&
    y >= -padding &&
    y <= viewport.height + padding
  );
}

/**
 * Return the most recently published painted box (valid until next frame).
 * @param {string} sourceId
 * @param {string} entryId
 * @returns {(object & {sourceId:string,entryId:string})|null}
 */
export function getOverlayPaintRect(sourceId, entryId) {
  if (state._destroyed) return null;
  const key = entryKey(String(sourceId), String(entryId));
  const rect = state._paintRectByKey.get(key);
  // Pooled rectangles outlive their key, so identity and the publishing frame
  // are both re-checked instead of clearing the index every frame.
  return rect && rect.key === key && rect.stamp === state._frameStamp
    ? rect
    : null;
}

/**
 * Resolve the topmost interactive world-overlay entry at CSS-pixel coords.
 * @param {number} x
 * @param {number} y
 * @param {{sourceId?:string,collisionGroup?:string,filter?:Function}} [options]
 * @returns {{sourceId:string,entryId:string,entry:object,rect:object}|null}
 */
export function hitTestWorldOverlay(x, y, options = {}) {
  if (state._destroyed || !Number.isFinite(x) || !Number.isFinite(y))
    return null;
  for (let i = state._hitRectCount - 1; i >= 0; i--) {
    const hit = state._hitRects[i];
    if (options.sourceId && hit.sourceId !== options.sourceId) continue;
    if (
      options.collisionGroup &&
      hit.entry.collisionGroup !== options.collisionGroup
    )
      continue;
    if (typeof options.filter === 'function' && !options.filter(hit.entry))
      continue;
    if (x < hit.x || x > hit.x + hit.w || y < hit.y || y > hit.y + hit.h)
      continue;
    return {
      sourceId: hit.sourceId,
      entryId: hit.entryId,
      entry: hit.entry,
      rect: hit,
    };
  }
  return null;
}

/** @returns {object} Copy of the stable diagnostic facade shape. */
export function getWorldOverlayDiagnostics() {
  const paintedBySource = {};
  for (let i = 0; i < state._paintedSourceKeys.length; i++) {
    const sourceId = state._paintedSourceKeys[i];
    const count = state._paintedBySource[sourceId];
    if (count > 0) paintedBySource[sourceId] = count;
  }
  return {
    ...state._diagnostics,
    entriesBySource: { ...state._diagnostics.entriesBySource },
    paintedBySource,
  };
}
