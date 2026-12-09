/**
 * Contract tests for the tracked readout card across a camera detach.
 *
 * The map-controls view cycle (top-down / oblique) clears `viewer.trackedEntity`
 * but keeps the layer selection. The card must survive that detach and must
 * still disappear on a real deselection or when another contact is selected.
 *
 * No Cesium: the bridge only reads `trackedEntity`, `entities.contains` and the
 * entity's presentation accessors.
 *
 * Run:
 *   node --test-concurrency=1 --import ./test/helpers/register-json-hooks.mjs --test test/unit-tracked-readout.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  initTrackedReadout,
  destroyTrackedReadout,
  refreshTrackedReadout,
} from '../src/view/trackedReadout.js';
import { getWorldOverlayDiagnostics } from '../src/overlays/worldOverlay/paint.js';

function makeEntity(icao24, title = icao24) {
  return {
    gevTrackedId: `flights:${icao24}`,
    gevLabelModel: { title, details: [], accent: '#39d0ff' },
    gevDisplayPosition: () => ({ x: 1, y: 2, z: 3 }),
    gevVisualPosition: () => ({ x: 1, y: 2, z: 3 }),
  };
}

function makeHarness() {
  const listeners = {};
  const entities = {
    values: [],
    contains(e) {
      return this.values.includes(e);
    },
  };
  let trackedChanged = null;
  const viewer = {
    trackedEntity: null,
    entities,
    trackedEntityChanged: {
      addEventListener(fn) {
        trackedChanged = fn;
        return () => {
          trackedChanged = null;
        };
      },
    },
  };
  const prevWindow = globalThis.window;
  globalThis.window = {
    addEventListener(type, fn) {
      listeners[type] = fn;
    },
    removeEventListener(type, fn) {
      if (listeners[type] === fn) delete listeners[type];
    },
  };
  const emit = (type, detail) => listeners[type]?.({ type, detail });
  return {
    viewer,
    entities,
    listeners,
    emit,
    fireTrackedChanged() {
      trackedChanged?.();
    },
    restore() {
      globalThis.window = prevWindow;
    },
  };
}

function trackedEntryCount() {
  return getWorldOverlayDiagnostics().entriesBySource?.tracked || 0;
}

test('跟随态：trackedEntity 存在时发布 1 条卡片', () => {
  const h = makeHarness();
  try {
    const a = makeEntity('abc123');
    h.entities.values.push(a);
    h.viewer.trackedEntity = a;
    initTrackedReadout(h.viewer);
    assert.equal(trackedEntryCount(), 1);
    destroyTrackedReadout();
  } finally {
    h.restore();
  }
});

test('相机脱离（俯视/斜视）后卡片保留：选中未取消', () => {
  const h = makeHarness();
  try {
    const a = makeEntity('abc123');
    h.entities.values.push(a);
    h.viewer.trackedEntity = a;
    initTrackedReadout(h.viewer);
    assert.equal(trackedEntryCount(), 1);

    // Map controls detach the EntityView but keep the selection.
    h.viewer.trackedEntity = null;
    h.fireTrackedChanged();
    assert.equal(trackedEntryCount(), 1, '相机脱离不等于取消选中');

    // A label refresh while detached must keep the same card, updated.
    a.gevLabelModel = {
      title: 'ABC123 · FL310',
      details: [],
      accent: '#39d0ff',
    };
    refreshTrackedReadout(a);
    assert.equal(trackedEntryCount(), 1);

    // Re-attaching the follow camera keeps exactly one card (no duplicate).
    h.viewer.trackedEntity = a;
    h.fireTrackedChanged();
    assert.equal(trackedEntryCount(), 1);
    destroyTrackedReadout();
  } finally {
    h.restore();
  }
});

test('取消选中（同一个 id）后卡片消失', () => {
  const h = makeHarness();
  try {
    const a = makeEntity('abc123');
    h.entities.values.push(a);
    h.viewer.trackedEntity = a;
    initTrackedReadout(h.viewer);
    h.viewer.trackedEntity = null;
    h.fireTrackedChanged();
    assert.equal(trackedEntryCount(), 1);

    h.emit('gev:awareness-subject-cleared', {
      layerId: 'flights',
      id: 'abc123',
      reason: 'deliberate',
    });
    assert.equal(trackedEntryCount(), 0, '取消选中必须清掉卡片');
    destroyTrackedReadout();
  } finally {
    h.restore();
  }
});

test('切换到另一架飞机：旧卡片不残留', () => {
  const h = makeHarness();
  try {
    const a = makeEntity('abc123');
    const b = makeEntity('def456');
    h.entities.values.push(a, b);
    h.viewer.trackedEntity = a;
    initTrackedReadout(h.viewer);
    h.viewer.trackedEntity = null;
    h.fireTrackedChanged();
    assert.equal(trackedEntryCount(), 1);

    h.emit('gev:awareness-subject-selected', {
      layerId: 'flights',
      id: 'def456',
    });
    assert.equal(trackedEntryCount(), 0, '旧选中被替换，旧卡片必须消失');

    refreshTrackedReadout(b);
    h.viewer.trackedEntity = b;
    h.fireTrackedChanged();
    assert.equal(trackedEntryCount(), 1);
    destroyTrackedReadout();
  } finally {
    h.restore();
  }
});

test('实体已离开 collection：held 回退不得冻结旧卡片', () => {
  const h = makeHarness();
  try {
    const a = makeEntity('abc123');
    h.entities.values.push(a);
    h.viewer.trackedEntity = a;
    initTrackedReadout(h.viewer);
    assert.equal(trackedEntryCount(), 1);

    // Entity removed (e.g. evicted) without a selection-cleared event. Cesium
    // nulls `trackedEntity` on removal; mirror that here.
    h.entities.values.length = 0;
    h.viewer.trackedEntity = null;
    refreshTrackedReadout(a);
    assert.equal(trackedEntryCount(), 0, '集合里已不存在就不能继续画');
    destroyTrackedReadout();
  } finally {
    h.restore();
  }
});

test('别层拥有相机时，flights 的 label 刷新不抢卡片', () => {
  const h = makeHarness();
  try {
    const flightsEntity = makeEntity('abc123');
    const vesselEntity = {
      gevTrackedId: 'vessels:367000001',
      gevLabelModel: { title: 'EVER GIVEN', details: [], accent: '#ffcc00' },
      gevDisplayPosition: () => ({ x: 9, y: 9, z: 9 }),
    };
    h.entities.values.push(flightsEntity, vesselEntity);
    h.viewer.trackedEntity = vesselEntity;
    initTrackedReadout(h.viewer);
    assert.equal(trackedEntryCount(), 1);

    refreshTrackedReadout(flightsEntity);
    assert.equal(
      trackedEntryCount(),
      1,
      '不能把正在跟随的别层实体卡片顶掉（数量仍为 1）',
    );
    destroyTrackedReadout();
  } finally {
    h.restore();
  }
});
