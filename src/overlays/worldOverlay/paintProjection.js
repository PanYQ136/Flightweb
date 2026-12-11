/**
 * @module worldOverlay/paintProjection
 * @description Projection matrix, per-entry record and screen projection helpers.
 */

import * as Cesium from 'cesium';
import { state } from './state.js';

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

export function prepareProjection() {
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

export function getProjectionRecord(entry) {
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
