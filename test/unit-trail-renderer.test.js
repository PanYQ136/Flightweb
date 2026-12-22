/**
 * Trail renderer material reuse tests: unchanged segment colours must keep
 * the same material instances without re-triggering Cesium property setters.
 *
 * Run:
 * node --test-concurrency=1 --import ./test/helpers/register-json-hooks.mjs --test test/unit-trail-renderer.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as Cesium from 'cesium';
import { createTrail } from '../src/render/trailRenderer.js';

function makeFakeViewer() {
  const added = [];
  return {
    added,
    isDestroyed: () => false,
    entities: {
      add(options) {
        let material = options.polyline.material;
        let depthFailMaterial = options.polyline.depthFailMaterial;
        const stats = {
          materialSets: 0,
          depthFailMaterialSets: 0,
        };
        const polyline = {
          positions: options.polyline.positions,
          width: options.polyline.width,
          arcType: options.polyline.arcType,
        };
        Object.defineProperties(polyline, {
          material: {
            enumerable: true,
            get: () => material,
            set: (value) => {
              stats.materialSets += 1;
              material = value;
            },
          },
          depthFailMaterial: {
            enumerable: true,
            get: () => depthFailMaterial,
            set: (value) => {
              stats.depthFailMaterialSets += 1;
              depthFailMaterial = value;
            },
          },
        });
        const entity = {
          id: options.id,
          show: options.show !== false,
          polyline,
          stats,
        };
        added.push(entity);
        return entity;
      },
      remove() {},
    },
  };
}

function path(count, lonStep = 0.05) {
  const positions = [];
  for (let i = 0; i < count; i += 1) {
    positions.push(Cesium.Cartesian3.fromDegrees(120 + i * lonStep, 30, 10000));
  }
  return positions;
}

test('trail renderer: unchanged grade reuses materials without setter writes', () => {
  const viewer = makeFakeViewer();
  const trail = createTrail(viewer, {
    color: '#00d4ff',
    altitudeColor: true,
  });
  const positions = path(5);
  const heightsA = [1000, 2000, 3000, 4000, 5000];
  trail.setPositions(positions, heightsA);
  const firstMaterials = viewer.added.map((e) => e.polyline.material);
  const firstSets = viewer.added.map((e) => e.stats.materialSets);

  trail.setPositions(positions, heightsA);

  assert.ok(viewer.added.length >= 2);
  assert.ok(
    firstMaterials.every((m) => m instanceof Cesium.ColorMaterialProperty),
  );
  assert.deepEqual(
    viewer.added.map((e) => e.polyline.material),
    firstMaterials,
    'same heights keep the exact same material references',
  );
  assert.deepEqual(
    viewer.added.map((e) => e.stats.materialSets),
    firstSets,
    'same heights do not re-trigger material setters',
  );
});

test('trail renderer: changed grade swaps material and later reuses cached entry', () => {
  const viewer = makeFakeViewer();
  const trail = createTrail(viewer, {
    color: '#00d4ff',
    altitudeColor: true,
  });
  const positions = path(5);
  const heightsA = [1000, 2000, 3000, 4000, 5000];
  const heightsB = [11000, 11500, 12000, 12500, 13000];

  trail.setPositions(positions, heightsA);
  const materialA = viewer.added.map((e) => e.polyline.material);
  const setsAfterA = viewer.added.map((e) => e.stats.materialSets);

  trail.setPositions(positions, heightsB);
  const materialB = viewer.added.map((e) => e.polyline.material);
  assert.ok(
    materialB.some((m, index) => m !== materialA[index]),
    'different heights assign new materials',
  );
  assert.ok(
    viewer.added.some((e, index) => e.stats.materialSets > setsAfterA[index]),
    'changed colour hits the material setter',
  );

  trail.setPositions(positions, heightsA);
  assert.deepEqual(
    viewer.added.map((e) => e.polyline.material),
    materialA,
    'returning to the old heights hits the LRU cache',
  );

  trail.destroy();
  trail.setPositions(positions, heightsA);
  assert.deepEqual(
    viewer.added.map((e) => e.polyline.material),
    materialA.slice(0, viewer.added.length),
    'destroy is inert after teardown',
  );
});