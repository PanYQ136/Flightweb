/**
 * A：单轮删除上限（POLL_REMOVAL_CAP）的确定性验证。
 *
 * 实机侧需要 global→bbox 转换才能触发整批同时过期，而上游 OpenSky states/all
 * 经常 504，不能作为可重复的证据来源。这里直接驱动 snapshotRenderer 的
 * 删除循环本身。
 *
 * 运行：
 *   node --test-concurrency=1 --import ./test/helpers/register-json-hooks.mjs --test test/unit-removal-cap.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFlightSnapshotRenderer } from '../src/layers/flights/snapshotRenderer.js';
import { POLL_REMOVAL_CAP } from '../src/layers/flights/recordPolicy.js';

function harness(count, { trackedIcao = null } = {}) {
  const billboards = new Map();
  for (let i = 0; i < count; i++)
    billboards.set(`id${String(i).padStart(5, '0')}`, { id: `id${i}` });

  const removed = [];
  const cleared = [];
  const flightState = {
    _viewer: {
      camera: { positionCartographic: { latitude: 0.4, longitude: 2.0 } },
      scene: {},
    },
    fleetView: {
      billboards,
      models: new Map(),
      billboardCollection: {
        remove(bb) {
          removed.push(bb);
        },
      },
      cullPositions: new Map(),
      positionHistory: new Map(),
      displayCourse: new Map(),
      detectionObjects: new Map(),
    },
    tracking: {
      icao: trackedIcao,
      entity: trackedIcao ? {} : null,
      model: null,
    },
    _groundSnap: { forget() {} },
    _displayFloorState: new Map(),
    store: {
      records: { data: new Map(), missingPolls: new Map() },
      feed: { _count: 0, _backoff: false, _retryAt: 0 },
      health: () => ({}),
    },
  };

  const apply = createFlightSnapshotRenderer({
    flightState,
    records: {
      // 模拟整批同时跨过保留窗：每一轮都直接判 remove
      absence: () => 'remove',
      forget() {},
    },
    militaryRegistry: { refreshMilitaryRegistryIfStale: () => {} },
    groundFloor: { warmGroundFloor: () => {} },
    meshFloor: { sampleMeshFloorCells: () => {} },
    rendering: {
      _releaseModel: () => {},
      _applyFleetBillboardPresentation: () => {},
    },
    tracking: {
      _clearTracking: (a, b) => cleared.push(b?.evicted === true),
      _updateTrackedLabelModel: () => {},
      _startTrail: () => {},
    },
    motion: {
      _collectDisplayCorridorCells: () => {},
      _refloorStaleGroundedContacts: () => {},
      _deadReckon: () => null,
    },
    enrichment: { _sweepAmbientEnrichment: () => {} },
    queries: { _likelyLanded: () => false },
  });

  const snapshot = {
    records: [],
    complete: true,
    retainIds: new Set(),
    coverage: 'OpenSky view bbox 3.9deg',
    observedAtMs: Date.now(),
    ageMs: 0,
    stale: false,
  };

  return {
    apply: () => apply(snapshot, flightState._viewer),
    billboards,
    removed,
    cleared,
  };
}

test('A 单轮删除不超过 POLL_REMOVAL_CAP', () => {
  const total = POLL_REMOVAL_CAP + 500;
  const h = harness(total);
  h.apply();
  assert.equal(
    h.billboards.size,
    total - POLL_REMOVAL_CAP,
    `本轮应只删 ${POLL_REMOVAL_CAP} 个，实际剩 ${h.billboards.size}`,
  );
  assert.equal(h.removed.length, POLL_REMOVAL_CAP);
});

test('A 上限把整批同时过期摊到多轮，而不是丢弃', () => {
  const total = POLL_REMOVAL_CAP * 2 + 7;
  const h = harness(total);
  const after = [];
  for (let i = 0; i < 3; i++) {
    h.apply();
    after.push(h.billboards.size);
  }
  assert.deepEqual(
    after,
    [POLL_REMOVAL_CAP + 7, 7, 0],
    '应逐轮排空，最终一个不剩（顺延不等于保留）',
  );
});

test('A 正常量级的删除不受上限影响', () => {
  const h = harness(37);
  h.apply();
  assert.equal(h.billboards.size, 0, '几十个的正常清扫应一轮清完');
});

test('A 被跟踪目标不受上限约束：名额用尽也必须放手', () => {
  // Map 按插入序迭代：先塞满 CAP 个普通目标，再放被跟踪的那一个，
  // 保证轮到它时名额已经用完。
  const tracked = 'TRACKED';
  const h = harness(POLL_REMOVAL_CAP, { trackedIcao: tracked });
  h.billboards.set(tracked, { id: tracked });
  assert.equal(h.billboards.size, POLL_REMOVAL_CAP + 1);

  h.apply();

  assert.ok(
    !h.billboards.has(tracked),
    '被跟踪目标必须在本轮被删除，否则相机会跟着一个不存在的目标',
  );
  assert.equal(
    h.cleared.length,
    1,
    '应走 _clearTracking(evicted) 路径（M3 语义：先清跟踪再删状态）',
  );
});
