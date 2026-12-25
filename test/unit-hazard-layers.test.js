import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createHazardLayers,
  earthquakeColorCss,
  earthquakePixelSize,
  isNotableEarthquake,
  validEarthquakeItems,
  summarizeEarthquakes,
  hazardGroupOf,
  sigmetColorCss,
  sanitizeSigmetPolygons,
  ringCentroid,
  validSigmetItems,
  summarizeSigmet,
  EARTHQUAKE_URL,
  SSN_QUAKES_URL,
  SIGMET_URL,
} from '../src/ui/hazardLayers.js';
import { formatAltitudeRange } from '../src/ui/weatherSuite.js';

function makeViewer(extra = {}) {
  const map = new Map();
  return {
    entities: {
      add(options) {
        if (!options?.id) throw new Error('entity id required');
        if (map.has(options.id)) throw new Error(`duplicate ${options.id}`);
        const entity = { ...options };
        map.set(options.id, entity);
        return entity;
      },
      remove(entity) {
        map.delete(entity.id);
      },
      get size() {
        return map.size;
      },
      has(id) {
        return map.has(id);
      },
      get(id) {
        return map.get(id);
      },
    },
    ...extra,
  };
}

function makeCullingEnv() {
  const listeners = new Set();
  const viewer = makeViewer({
    camera: { positionWC: { x: 12756274, y: 0, z: 0 } },
    scene: {
      preRender: {
        addEventListener(fn) {
          listeners.add(fn);
        },
        removeEventListener(fn) {
          listeners.delete(fn);
        },
      },
      requestRender() {},
    },
  });
  return {
    viewer,
    listeners,
    firePreRender() {
      for (const fn of [...listeners]) fn();
    },
    moveCamera(position) {
      viewer.camera.positionWC = position;
      for (const fn of [...listeners]) fn();
    },
  };
}

function makeFetch(routes) {
  const calls = [];
  const fn = async (url, options) => {
    calls.push({ url, options });
    const handler = routes[url];
    const result = typeof handler === 'function' ? handler() : handler;
    if (result instanceof Error) throw result;
    if (result && typeof result.status === 'number' && result.status >= 400) {
      return { ok: false, status: result.status, json: async () => ({}) };
    }
    return {
      ok: result?.ok !== false && result?.status !== 500,
      status: result?.status ?? 200,
      json: async () => result,
    };
  };
  fn.calls = calls;
  return fn;
}

const QUAKE_PAYLOAD = {
  ok: true,
  source: 'USGS',
  fetchedAt: '2026-12-25T00:00:00Z',
  totals: { upstream: 4, returned: 3, skipped: 1, preserved: 0 },
  truncated: false,
  items: [
    {
      id: 'q1',
      mag: 4.1,
      place: 'A region',
      time: '2026-12-25T01:00:00Z',
      lat: 35,
      lon: 140,
      depthKm: 10,
      tsunami: 0,
      alert: null,
      sig: '',
      type: 'earthquake',
    },
    {
      id: 'q2',
      mag: 5.8,
      place: 'B region',
      time: '2026-12-25T02:00:00Z',
      lat: 36,
      lon: 141,
      depthKm: 20,
      tsunami: 0,
      alert: 'yellow',
      sig: '',
      type: 'earthquake',
    },
    {
      id: 'q3',
      mag: 6.2,
      place: 'C region',
      time: '2026-12-25T03:00:00Z',
      lat: 37,
      lon: 142,
      depthKm: null,
      tsunami: 1,
      alert: 'red',
      sig: '',
      type: 'earthquake',
    },
    {
      id: 'bad',
      mag: 9,
      place: 'Bad lon',
      time: '2026-12-25T04:00:00Z',
      lat: 10,
      lon: 200,
      depthKm: 5,
      tsunami: 0,
      alert: null,
      sig: '',
      type: 'earthquake',
    },
  ],
};

const SIGMET_PAYLOAD = {
  ok: true,
  source: 'NOAA AWC',
  fetchedAt: '2026-12-25T00:00:00Z',
  totals: {
    upstream: 4,
    returned: 2,
    skipped: 2,
    skippedRings: 1,
    datelineSkipped: 1,
  },
  items: [
    {
      id: 's1',
      station: 'KZNY',
      firId: 'KZNY',
      firName: 'New York',
      hazard: 'CONVECTIVE',
      hazardGroup: 'TS',
      validFrom: '2026-12-25T01:00:00Z',
      validTo: '2026-12-25T03:00:00Z',
      baseFt: 5000,
      topFt: 35000,
      speedKt: 20,
      directionDeg: 90,
      dirRaw: 'E',
      polygons: [
        [
          [-80, 30],
          [-75, 30],
          [-75, 35],
          [-80, 35],
          [-80, 30],
        ],
      ],
    },
    {
      id: 's2',
      station: 'EGGX',
      firId: 'EGGX',
      firName: 'Shanwick',
      hazard: 'TURB',
      hazardGroup: 'TURB',
      validFrom: '2026-12-25T00:30:00Z',
      validTo: '2026-12-25T04:00:00Z',
      baseFt: null,
      topFt: 40000,
      speedKt: null,
      directionDeg: null,
      dirRaw: '',
      polygons: [
        [
          [-20, 45],
          [-15, 45],
          [-15, 50],
          [-20, 50],
        ],
        [
          [-10, 40],
          [-5, 40],
          [-5, 43],
        ],
      ],
    },
  ],
};

test('P2 地震配色：海啸优先于预警，震级分档与像素大小夹紧', () => {
  assert.equal(earthquakeColorCss({ tsunami: 1, alert: 'green' }), '#ff453a');
  assert.equal(earthquakeColorCss({ alert: 'red', mag: 9 }), '#ff453a');
  assert.equal(earthquakeColorCss({ alert: 'orange' }), '#ff9f0a');
  assert.equal(earthquakeColorCss({ alert: 'yellow' }), '#ffd60a');
  assert.equal(earthquakeColorCss({ mag: 6.1 }), '#ff375f');
  assert.equal(earthquakeColorCss({ mag: 5.2 }), '#ffb020');
  assert.equal(earthquakeColorCss({ mag: 4.2 }), '#ffd60a');
  assert.equal(earthquakeColorCss({ mag: 2.5 }), '#ffe58a');
  assert.equal(earthquakePixelSize({ mag: 2.5 }), 5);
  assert.equal(earthquakePixelSize({ mag: 4.5 }), 11);
  assert.equal(earthquakePixelSize({ mag: 8.0 }), 18);
  assert.equal(earthquakePixelSize({ mag: 8.0, tsunami: 1 }), 18);
  assert.equal(earthquakePixelSize({ mag: 2.5, tsunami: 1 }), 8);
  assert.ok(isNotableEarthquake({ mag: 5.0 }));
  assert.ok(isNotableEarthquake({ alert: 'yellow' }));
  assert.ok(isNotableEarthquake({ tsunami: 1 }));
  assert.equal(isNotableEarthquake({ mag: 4.9, alert: 'green' }), false);
});

test('P2 地震解析：过滤非法坐标，摘要按海啸/预警/震级排序', () => {
  const items = validEarthquakeItems(QUAKE_PAYLOAD);
  assert.equal(items.length, 3);
  const summary = summarizeEarthquakes(QUAKE_PAYLOAD, items);
  assert.equal(summary.kind, 'earthquakes');
  assert.equal(summary.count, 3);
  assert.equal(summary.majorCount, 2);
  assert.equal(summary.stale, false);
  assert.equal(summary.partial, false);
  assert.equal(summary.top[0].id, 'q3');
  assert.equal(summary.top[1].id, 'q2');
  assert.equal(summary.top[2].id, 'q1');
  assert.equal(summary.top[0].tsunami, true);
  assert.equal(summary.top[2].alert, null);
  assert.equal(summary.top[0].place, 'C region');
});

test('P2 地震摘要：stale / degraded / error 标记透传', () => {
  const summary = summarizeEarthquakes({
    ...QUAKE_PAYLOAD,
    stale: true,
    degraded: true,
    error: 'upstream_unavailable',
  });
  assert.equal(summary.stale, true);
  assert.equal(summary.degraded, true);
  assert.equal(summary.error, 'upstream_unavailable');
});

test('P2 SIGMET 环清洗：自动闭合、去重、丢弃退化和越界点', () => {
  const rings = sanitizeSigmetPolygons([
    [
      [0, 0],
      [0, 0],
      [2, 0],
      [2, 2],
    ],
    [
      [100, 10],
      [110, 10],
      [105, 20],
      [100, 10],
    ],
    [
      [0, 0],
      [1, 1],
    ],
    [
      [0, 0],
      [2, 0],
      [999, 1],
    ],
    'not-a-ring',
  ]);
  assert.equal(rings.length, 2);
  assert.equal(rings[0].length, 4);
  assert.deepEqual(rings[0][0], rings[0].at(-1));
  assert.equal(rings[1].length, 4);

  const centroid = ringCentroid(rings[1]);
  assert.ok(centroid[0] > 100 && centroid[0] < 110);
  assert.ok(centroid[1] > 10 && centroid[1] < 20);
  assert.deepEqual(
    ringCentroid([
      [0, 0],
      [2, 0],
      [0, 2],
    ]),
    [2 / 3, 2 / 3],
  );
});

test('P2 SIGMET hazardGroup 规范化与配色', () => {
  assert.equal(hazardGroupOf({ hazardGroup: 'TS' }), 'TS');
  assert.equal(hazardGroupOf({ hazard: 'CONVECTIVE' }), 'TS');
  assert.equal(hazardGroupOf({ hazard: 'VOLCANIC ASH' }), 'VA');
  assert.equal(hazardGroupOf({ hazard: 'TURBULENCE' }), 'TURB');
  assert.equal(hazardGroupOf({ hazard: 'ICING' }), 'ICE');
  assert.equal(hazardGroupOf({ hazard: 'MOUNTAIN WAVE' }), 'MTW');
  assert.equal(hazardGroupOf({ hazard: 'UNKNOWN' }), 'OTHER');
  assert.equal(sigmetColorCss({ hazardGroup: 'TS' }), '#ff5a5f');
  assert.equal(sigmetColorCss({ hazardGroup: 'NOPE' }), '#9aa7b2');
});

test('P2 SIGMET 解析：多边形清洗 + 摘要计数/排序/跳过统计', () => {
  const items = validSigmetItems(SIGMET_PAYLOAD);
  assert.equal(items.length, 2);
  assert.equal(items[0].hazardGroup, 'TS');
  assert.equal(items[1].polygons.length, 2);
  assert.equal(items[1].polygons[1].length, 4);

  const summary = summarizeSigmet(SIGMET_PAYLOAD, items);
  assert.equal(summary.kind, 'sigmet');
  assert.equal(summary.count, 2);
  assert.equal(summary.totalUpstream, 4);
  assert.equal(summary.skipped, 2);
  assert.equal(summary.skippedRings, 1);
  assert.equal(summary.datelineSkipped, 1);
  assert.deepEqual(summary.hazardCounts, [
    { group: 'TS', count: 1 },
    { group: 'TURB', count: 1 },
  ]);
  assert.equal(summary.top[0].station, 'KZNY');
  assert.equal(summary.top[1].station, 'EGGX');
  assert.equal(summary.top[1].baseFt, null);

  const diverse = summarizeSigmet(SIGMET_PAYLOAD, [
    ...Array.from({ length: 5 }, (_, i) => ({
      ...items[0],
      id: `ts-${i}`,
      station: `TS${i}`,
    })),
    { ...items[1], id: 'va-1', hazardGroup: 'VA', station: 'VA01' },
  ]);
  assert.equal(diverse.top.length, 4);
  assert.equal(diverse.top[0].hazardGroup, 'TS');
  assert.equal(diverse.top[1].hazardGroup, 'VA');
  assert.equal(diverse.top[2].station, 'TS1');
});

test('P2 高度范围：英尺转飞行高度层，缺省留空', () => {
  assert.equal(formatAltitudeRange(5000, 35000), 'FL050–FL350');
  assert.equal(formatAltitudeRange(0, 12000), 'SFC–FL120');
  assert.equal(formatAltitudeRange(null, null), '');
  assert.equal(formatAltitudeRange(undefined, 9000), '≤FL090');
  assert.equal(formatAltitudeRange(9000, undefined), 'FL090+');
});

test('P2 控制器：开启地震→Cesium 实体/摘要，关闭清理实体', async () => {
  const viewer = makeViewer();
  const fetchImpl = makeFetch({ [EARTHQUAKE_URL]: QUAKE_PAYLOAD });
  const layers = createHazardLayers({ viewer, fetchImpl });

  const summary = await layers.enable('earthquakes');
  assert.equal(summary.count, 3);
  assert.equal(layers.isActive('earthquakes'), true);
  assert.equal(layers.getActiveCount(), 1);
  assert.deepEqual(layers.getEntityCounts(), { earthquakes: 3, sigmet: 0 });
  assert.equal(fetchImpl.calls.length, 2);
  assert.equal(fetchImpl.calls[0].url, EARTHQUAKE_URL);
  assert.equal(fetchImpl.calls[1].url, SSN_QUAKES_URL);
  assert.ok(fetchImpl.calls[0].options.signal);
  assert.equal(summary.partial, true);
  assert.equal(summary.usgsCount, 3);
  assert.equal(summary.ssnCount, 0);

  const first = viewer.entities.get('hazard-quake-0');
  const third = viewer.entities.get('hazard-quake-2');
  assert.ok(first.point);
  assert.equal(first.label, undefined);
  assert.ok(third.label);
  assert.ok(third.point.pixelSize >= 5);
  assert.ok(third.label.distanceDisplayCondition);

  layers.disable('earthquakes');
  assert.equal(layers.isActive('earthquakes'), false);
  assert.equal(layers.getEntityCounts().earthquakes, 0);
  assert.equal(viewer.entities.size, 0);
});

test('P2 控制器：SIGMET 多环渲染、仅首环带标签、关闭清理', async () => {
  const viewer = makeViewer();
  const fetchImpl = makeFetch({ [SIGMET_URL]: SIGMET_PAYLOAD });
  const layers = createHazardLayers({ viewer, fetchImpl });

  const summary = await layers.enable('sigmet');
  assert.equal(summary.count, 2);
  assert.equal(summary.hazardCounts.length, 2);
  assert.deepEqual(layers.getEntityCounts(), { earthquakes: 0, sigmet: 3 });
  assert.equal(fetchImpl.calls[0].url, SIGMET_URL);

  const first = viewer.entities.get('hazard-sigmet-0-0');
  const secondFirst = viewer.entities.get('hazard-sigmet-1-0');
  const secondOther = viewer.entities.get('hazard-sigmet-1-1');
  assert.ok(first.polygon);
  assert.ok(first.label);
  assert.ok(secondFirst.label);
  assert.equal(secondOther.label, undefined);
  assert.ok(first.polygon.hierarchy.positions.length >= 4);

  layers.disable('sigmet');
  assert.equal(viewer.entities.size, 0);
  assert.equal(layers.isActive('sigmet'), false);
});

test('P2 控制器：两图层独立共存，重复开启先清旧实体', async () => {
  const viewer = makeViewer();
  const fetchImpl = makeFetch({
    [EARTHQUAKE_URL]: QUAKE_PAYLOAD,
    [SIGMET_URL]: SIGMET_PAYLOAD,
  });
  const layers = createHazardLayers({ viewer, fetchImpl });

  await layers.enable('earthquakes');
  await layers.enable('sigmet');
  assert.equal(layers.getActiveCount(), 2);
  assert.equal(viewer.entities.size, 6);

  await layers.enable('earthquakes');
  assert.equal(viewer.entities.size, 6);
  assert.equal(layers.getEntityCounts().earthquakes, 3);
  assert.equal(
    fetchImpl.calls.filter((c) => c.url === EARTHQUAKE_URL).length,
    2,
  );

  layers.disable('sigmet');
  assert.equal(layers.getActiveCount(), 1);
  assert.equal(viewer.entities.size, 3);
});

test('P2 控制器：空有效列表允许开启并返回 0 条摘要', async () => {
  const viewer = makeViewer();
  const fetchImpl = makeFetch({
    [SIGMET_URL]: {
      ok: true,
      source: 'NOAA AWC',
      fetchedAt: '2026-12-25T00:00:00Z',
      totals: { upstream: 0, returned: 0, skipped: 0, skippedRings: 0 },
      items: [],
    },
  });
  const layers = createHazardLayers({ viewer, fetchImpl });
  const summary = await layers.enable('sigmet');
  assert.equal(summary.count, 0);
  assert.equal(layers.isActive('sigmet'), true);
  assert.equal(viewer.entities.size, 0);
});

test('P2 控制器：HTTP 失败/上游 ok:false 抛错且清理旧实体', async () => {
  const viewer = makeViewer();
  let mode = 'good';
  const quakeBad = {
    ok: false,
    source: 'USGS',
    fetchedAt: '2026-12-25T00:00:00Z',
    error: 'upstream_unavailable',
    items: [],
  };
  const fetchImpl = async (url) => {
    if (url !== EARTHQUAKE_URL) return { ok: false, status: 404 };
    if (mode === 'good')
      return { ok: true, status: 200, json: async () => QUAKE_PAYLOAD };
    if (mode === 'http')
      return { ok: false, status: 502, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => quakeBad };
  };
  const layers = createHazardLayers({ viewer, fetchImpl });

  await layers.enable('earthquakes');
  assert.equal(viewer.entities.size, 3);

  mode = 'okfalse';
  await assert.rejects(
    () => layers.enable('earthquakes'),
    /upstream_unavailable/,
  );
  assert.equal(viewer.entities.size, 0);
  assert.equal(layers.isActive('earthquakes'), false);

  mode = 'http';
  await assert.rejects(() => layers.enable('earthquakes'), /HTTP 502/);
  assert.equal(layers.isActive('earthquakes'), false);
});

test('P2 控制器：dispose 幂等清空，之后拒绝再开启', async () => {
  const viewer = makeViewer();
  const fetchImpl = makeFetch({
    [EARTHQUAKE_URL]: QUAKE_PAYLOAD,
    [SIGMET_URL]: SIGMET_PAYLOAD,
  });
  const layers = createHazardLayers({ viewer, fetchImpl });
  await layers.enable('earthquakes');
  await layers.enable('sigmet');
  assert.equal(viewer.entities.size, 6);

  layers.dispose();
  layers.dispose();
  assert.equal(viewer.entities.size, 0);
  assert.equal(layers.getActiveCount(), 0);
  await assert.rejects(() => layers.enable('earthquakes'), /disposed/);
  assert.equal(fetchImpl.calls.length, 3);
});

test('P2 控制器：缺少 viewer/fetch 时安全降级，开启抛不可用', async () => {
  const layers = createHazardLayers({});
  assert.equal(layers.getActiveCount(), 0);
  await assert.rejects(() => layers.enable('earthquakes'), /unavailable/);
  layers.disable('sigmet');
  layers.dispose();
});

test('地平线剔除：地震点/标签与 SIGMET 多边形/标签随相机切换显隐', async () => {
  const env = makeCullingEnv();
  const quakePayload = {
    ok: true,
    source: 'USGS',
    fetchedAt: '2026-12-25T00:00:00Z',
    items: [
      {
        id: 'front',
        mag: 5.5,
        place: 'Front',
        time: '2026-12-25T01:00:00Z',
        lat: 0,
        lon: 0,
        tsunami: 0,
      },
      {
        id: 'back',
        mag: 5.5,
        place: 'Back',
        time: '2026-12-25T02:00:00Z',
        lat: 0,
        lon: 180,
        tsunami: 0,
      },
    ],
  };
  const sigmetPayload = {
    ok: true,
    source: 'NOAA AWC',
    fetchedAt: '2026-12-25T00:00:00Z',
    items: [
      {
        id: 's-front',
        station: 'FRNT',
        hazardGroup: 'TS',
        validFrom: '2026-12-25T01:00:00Z',
        validTo: '2026-12-25T03:00:00Z',
        polygons: [
          [
            [-5, -5],
            [5, -5],
            [5, 5],
            [-5, 5],
            [-5, -5],
          ],
        ],
      },
      {
        id: 's-back',
        station: 'BACK',
        hazardGroup: 'TS',
        validFrom: '2026-12-25T01:00:00Z',
        validTo: '2026-12-25T03:00:00Z',
        polygons: [
          [
            [175, -5],
            [179, -5],
            [179, 5],
            [175, 5],
            [175, -5],
          ],
        ],
      },
    ],
  };
  const fetchImpl = makeFetch({
    [EARTHQUAKE_URL]: quakePayload,
    [SSN_QUAKES_URL]: { ok: true, items: [] },
    [SIGMET_URL]: sigmetPayload,
  });
  const layers = createHazardLayers({ viewer: env.viewer, fetchImpl });

  await layers.enable('earthquakes');
  await layers.enable('sigmet');
  assert.equal(env.listeners.size, 1);

  const quakeFront = env.viewer.entities.get('hazard-quake-0');
  const quakeBack = env.viewer.entities.get('hazard-quake-1');
  const sigmetFront = env.viewer.entities.get('hazard-sigmet-0-0');
  const sigmetBack = env.viewer.entities.get('hazard-sigmet-1-0');
  assert.ok(quakeFront.label && quakeBack.label);
  assert.ok(sigmetFront.polygon && sigmetFront.label);
  assert.ok(sigmetBack.polygon && sigmetBack.label);
  assert.equal(quakeFront.show, true);
  assert.equal(quakeBack.show, false);
  assert.equal(sigmetFront.show, true);
  assert.equal(sigmetBack.show, false);

  // 相机未移动：preRender 短路，不重写已切换的 show。
  quakeBack.show = true;
  env.firePreRender();
  assert.equal(quakeBack.show, true);

  // 相机移到背面：前后实体整体翻转（点、标签、多边形一起）。
  env.moveCamera({ x: -12756274, y: 0, z: 0 });
  assert.equal(quakeFront.show, false);
  assert.equal(quakeBack.show, true);
  assert.equal(sigmetFront.show, false);
  assert.equal(sigmetBack.show, true);

  layers.disable('earthquakes');
  assert.equal(env.listeners.size, 1);
  layers.disable('sigmet');
  assert.equal(env.listeners.size, 0);
  assert.equal(env.viewer.entities.size, 0);
  layers.dispose();
  assert.equal(env.listeners.size, 0);
});
