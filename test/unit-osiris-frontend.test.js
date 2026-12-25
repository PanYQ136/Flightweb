import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as Cesium from 'cesium';
import {
  createEntityHorizonCuller,
  isPointVisibleFromCamera,
} from '../src/view/horizonCulling.js';
import {
  mergeEarthquakeItems,
  validEarthquakeItems,
  summarizeEarthquakes,
} from '../src/ui/hazardLayers.js';
import {
  ALERTS_URL,
  FIRES_URL,
  IODA_URL,
  SENTINEL_URL,
  SPACE_URL,
  alertColorCss,
  createExtraHazardLayers,
  fireColorCss,
  selectFireMarkers,
  spaceAlertHeadline,
  summarizeAlerts,
  summarizeFires,
  summarizeIoda,
  summarizeSentinel,
  summarizeSpace,
  validAlertItems,
  validFireItems,
  validIodaItems,
  validSentinelItems,
} from '../src/ui/osirisLayers.js';
import { createHazardLayersComposite } from '../src/ui/hazardComposite.js';
import {
  GFS_WIND_URL,
  createWeatherLayers,
  pickWindTime,
  sampleWindArrows,
  windSpeedColorCss,
  windSpeedMs,
} from '../src/ui/weatherLayers.js';
import {
  CCTV_URL,
  createCameraLayer,
  isYouTubeEmbed,
  rankCameras,
  resolveFeedImage,
  sanitizeCameras,
} from '../src/ui/cameraLayer.js';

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
      ok: result?.ok !== false,
      status: result?.status ?? 200,
      json: async () => result,
    };
  };
  fn.calls = calls;
  return fn;
}

const NOW = '2026-12-25T04:00:00.000Z';

test('地震合并：15s+75km 内去重，远端/超时保留并携带 source', () => {
  const usgs = validEarthquakeItems({
    items: [
      {
        id: 'usgs-1',
        mag: 4.2,
        place: 'A',
        time: '2026-12-25T03:00:00Z',
        lat: 18.0,
        lon: -99.0,
        depthKm: 10,
      },
    ],
  });
  const ssn = validEarthquakeItems({
    items: [
      {
        id: 'ssn-dup',
        mag: 4.1,
        place: '16 km N of ...',
        time: '2026-12-25T03:00:08Z',
        lat: 18.1,
        lon: -99.0,
        depthKm: 12,
        source: 'SSN',
      },
      {
        id: 'ssn-far',
        mag: 3.5,
        place: 'B',
        time: '2026-12-25T03:00:05Z',
        lat: 25.0,
        lon: -110.0,
        source: 'SSN',
      },
      {
        id: 'ssn-late',
        mag: 3.6,
        place: 'C',
        time: '2026-12-25T03:05:00Z',
        lat: 18.0,
        lon: -99.0,
        source: 'SSN',
      },
    ],
  });
  const merged = mergeEarthquakeItems(usgs, ssn);
  assert.equal(merged.length, 3);
  assert.equal(merged[0].id, 'usgs-1');
  assert.equal(merged[0].source, 'USGS');
  assert.ok(merged.some((q) => q.id === 'ssn-far' && q.source === 'SSN'));
  assert.ok(merged.some((q) => q.id === 'ssn-late'));
  assert.ok(!merged.some((q) => q.id === 'ssn-dup'));
  const summary = summarizeEarthquakes(
    { ok: true, source: 'USGS', fetchedAt: NOW },
    merged,
  );
  assert.equal(summary.count, 3);
  assert.equal(summary.ssnCount, 2);
  assert.equal(summary.usgsCount, 1);
});

test('火点：颜色分档、无效坐标剔除、按 FRP 取样并汇总', () => {
  assert.equal(fireColorCss({ frp: 150 }), '#ff2d2d');
  assert.equal(fireColorCss({ frp: 40 }), '#ff6b1a');
  assert.equal(fireColorCss({ frp: 12 }), '#ffb020');
  assert.equal(fireColorCss({ frp: 3 }), '#ffe58a');
  const items = validFireItems({
    items: [
      { id: 'a', lat: 10, lon: 20, frp: 5 },
      { id: 'bad', lat: 999, lon: 20, frp: 999 },
      { id: 'b', lat: -3, lon: 120, frp: 250, satellite: 'N' },
      { id: 'c', lat: 1, lon: 2, frp: 80 },
    ],
  });
  assert.equal(items.length, 3);
  const picked = selectFireMarkers(items, 2);
  assert.deepEqual(
    picked.map((f) => f.id),
    ['b', 'c'],
  );
  const summary = summarizeFires(
    { ok: true, fetchedAt: NOW, totals: { upstream: 9000 }, truncated: true },
    items,
  );
  assert.equal(summary.count, 3);
  assert.equal(summary.upstream, 9000);
  assert.equal(summary.top[0].id, 'b');
  assert.equal(summary.truncated, true);
});

test('灾害警报：来源/严重度颜色、排序取样与汇总', () => {
  assert.equal(alertColorCss({ severity: 'severe', source: 'nws' }), '#ff6b1a');
  assert.equal(
    alertColorCss({ severity: 'green', source: 'gdacs' }),
    '#4ade80',
  );
  assert.equal(alertColorCss({ severity: null, source: 'eonet' }), '#38bdf8');
  assert.equal(alertColorCss({ severity: null, source: 'other' }), '#9aa7b2');
  const items = validAlertItems({
    items: [
      { id: 'e1', source: 'eonet', title: 'Cyclone', lat: -14, lon: -148 },
      {
        id: 'n1',
        source: 'nws',
        title: 'Flash Flood',
        severity: 'severe',
        lat: 44,
        lon: -69,
        url: 'javascript:alert(1)',
      },
      { id: 'bad', source: 'nws', title: 'x', lat: 200, lon: 0 },
      {
        id: 'g1',
        source: 'gdacs',
        title: 'Wildfire',
        severity: 'green',
        lat: 1.5,
        lon: -60.5,
        url: 'https://www.gdacs.org/r.aspx',
      },
    ],
  });
  assert.equal(items.length, 3);
  assert.equal(items.find((i) => i.id === 'n1').url, null);
  const summary = summarizeAlerts({ ok: true, fetchedAt: NOW }, items);
  assert.equal(summary.count, 3);
  assert.equal(summary.top[0].id, 'n1');
  assert.equal(summary.bySource.find((s) => s.source === 'nws').count, 1);
});

test('IODA 与空间天气摘要', () => {
  const ioda = validIodaItems({
    items: [
      {
        id: 'BR-0',
        country: 'BR',
        countryName: 'Brazil',
        lat: -12,
        lon: -53,
        score: 100,
      },
      {
        id: 'KR-1',
        country: 'KR',
        countryName: 'South Korea',
        lat: 35.7,
        lon: 129,
        score: 5000,
      },
      { id: 'bad', country: 'X', lat: 95, lon: 0, score: 1 },
    ],
  });
  assert.equal(ioda.length, 2);
  const s = summarizeIoda({ ok: true, fetchedAt: NOW }, ioda);
  assert.equal(s.top[0].id, 'KR-1');
  assert.equal(s.count, 2);

  const alert = {
    productId: 'K06A',
    issueTime: NOW,
    message:
      'Space Weather Message Code: ALTK06\nSerial Number: 1\nALERT: Geomagnetic K-index of 6\nNoaa Scale: G2 - Moderate',
  };
  assert.equal(spaceAlertHeadline(alert), 'ALERT: Geomagnetic K-index of 6');
  const space = summarizeSpace({
    ok: true,
    fetchedAt: NOW,
    kp: { value: 2, time: NOW, key: 'quiet', level: 'Quiet', color: '#00E676' },
    alerts: [
      alert,
      { productId: 'X' },
      { productId: 'Y' },
      { productId: 'Z' },
      { productId: 'W' },
    ],
    flares: [{ class: 'C1.5' }],
  });
  assert.equal(space.kp.value, 2);
  assert.equal(space.alertCount, 5);
  assert.equal(space.flareCount, 1);
  assert.equal(space.top.length, 4);
  assert.equal(space.top[0].headline, 'ALERT: Geomagnetic K-index of 6');
});

test('Sentinel 目录：bbox 校验与按时间倒序摘要', () => {
  const items = validSentinelItems({
    items: [
      {
        id: 'old',
        platform: 'sentinel-2a',
        collection: 'sentinel-2-l2a',
        datetime: '2026-12-20T02:00:00Z',
        cloudCover: 10,
        bbox: [121, 30.7, 122, 31.7],
        thumbnail: 'https://sentinel-cogs.s3.us-west-2.amazonaws.com/x.jpg',
      },
      {
        id: 'new',
        platform: 'sentinel-2b',
        collection: 'sentinel-2-l2a',
        datetime: '2026-12-23T02:49:00Z',
        cloudCover: 99.9,
        bbox: [119.8, 29.7, 121.0, 30.7],
        thumbnail: 'javascript:alert(1)',
      },
      { id: 'badbox', bbox: [10, 10, 5, 12], datetime: '2026-12-01T00:00:00Z' },
      { id: 'nobbox', bbox: null, datetime: '2026-12-22T00:00:00Z' },
    ],
  });
  assert.equal(items.length, 4);
  assert.equal(items.find((i) => i.id === 'new').thumbnail, null);
  assert.equal(items.find((i) => i.id === 'badbox').bbox, null);
  const summary = summarizeSentinel(
    { ok: true, fetchedAt: NOW, upstream: 'element84', total: 20 },
    items,
  );
  assert.equal(summary.top[0].id, 'new');
  assert.equal(summary.upstream, 'element84');
  assert.equal(summary.count, 4);
});

test('扩展灾害控制器：实体/摘要/失败清理/开关/销毁', async () => {
  const viewer = makeViewer();
  const firePayload = {
    ok: true,
    fetchedAt: NOW,
    totals: { upstream: 2 },
    items: [
      { id: 'f1', lat: 10, lon: 20, frp: 120, satellite: 'A' },
      { id: 'f2', lat: 11, lon: 21, frp: 20, satellite: 'T' },
    ],
  };
  const alertPayload = {
    ok: true,
    fetchedAt: NOW,
    items: [
      {
        id: 'a1',
        source: 'nws',
        title: 'Severe Thunderstorm',
        severity: 'severe',
        lat: 30,
        lon: -90,
      },
    ],
  };
  const spacePayload = {
    ok: true,
    fetchedAt: NOW,
    kp: { value: 3, level: 'Unsettled', key: 'unsettled', color: '#D4AF37' },
    alerts: [
      { id: 'k1', productId: 'K04A', issueTime: NOW, message: 'ALERT: Kp 4' },
    ],
    flares: [],
  };
  const sentinelPayload = {
    ok: true,
    fetchedAt: NOW,
    upstream: 'element84',
    total: 1,
    items: [
      {
        id: 's1',
        platform: 'sentinel-2b',
        collection: 'sentinel-2-l2a',
        datetime: '2026-12-23T02:49:00Z',
        cloudCover: 5,
        bbox: [121, 30.7, 122, 31.7],
      },
    ],
  };
  const sentinelUrl = `${SENTINEL_URL}?lat=31.200&lon=121.300&days=14&r=0.5`;
  const fetchImpl = makeFetch({
    [FIRES_URL]: firePayload,
    [ALERTS_URL]: alertPayload,
    [IODA_URL]: { ok: true, fetchedAt: NOW, items: [] },
    [SPACE_URL]: spacePayload,
    [sentinelUrl]: sentinelPayload,
  });
  const layers = createExtraHazardLayers({
    viewer,
    fetchImpl,
    getCenter: () => ({ lat: 31.2, lon: 121.3 }),
  });

  const fires = await layers.enable('fires');
  assert.equal(fires.count, 2);
  assert.equal(layers.getEntityCounts().fires, 2);
  assert.ok(viewer.entities.get('hazard-fire-0'));

  await layers.enable('alerts');
  assert.equal(layers.getEntityCounts().alerts, 1);

  const space = await layers.enable('space');
  assert.equal(space.alertCount, 1);
  assert.equal(layers.getEntityCounts().space, 0);

  const sentinel = await layers.enable('sentinel');
  assert.equal(sentinel.count, 1);
  assert.equal(layers.getEntityCounts().sentinel, 1);
  assert.ok(viewer.entities.get('hazard-sentinel-0')?.polygon);

  assert.equal(layers.getActiveCount(), 4);
  const state = layers.getState();
  assert.equal(state.fires.active, true);
  assert.equal(state.ioda.active, false);

  layers.disable('alerts');
  assert.equal(layers.getEntityCounts().alerts, 0);
  assert.equal(layers.isActive('alerts'), false);

  await assert.rejects(() => layers.enable('ioda-fail'));
  await assert.rejects(() => layers.enable('nope'), /Unknown hazard layer/);

  layers.dispose();
  layers.dispose();
  assert.equal(viewer.entities.size, 0);
  await assert.rejects(() => layers.enable('fires'), /disposed/);
});

test('扩展灾害控制器：上游 HTTP 失败抛错且不残留实体', async () => {
  const viewer = makeViewer();
  const fetchImpl = makeFetch({
    [FIRES_URL]: { status: 502 },
  });
  const layers = createExtraHazardLayers({ viewer, fetchImpl });
  await assert.rejects(() => layers.enable('fires'), /HTTP 502/);
  assert.equal(viewer.entities.size, 0);
  assert.equal(layers.getActiveCount(), 0);
});

test('灾害组合器：按 key 路由 enable/disable 并合并状态', async () => {
  const calls = [];
  const makeSource = (keys) => ({
    state: Object.fromEntries(
      keys.map((k) => [k, { active: false, summary: null }]),
    ),
    async enable(key) {
      calls.push(['enable', key]);
      this.state[key] = { active: true, summary: { kind: key } };
      return this.state[key].summary;
    },
    disable(key) {
      calls.push(['disable', key]);
      this.state[key] = { active: false, summary: null };
    },
    dispose() {
      calls.push(['dispose']);
    },
    getState() {
      return this.state;
    },
    getActiveCount() {
      return Object.values(this.state).filter((e) => e.active).length;
    },
    getEntityCounts() {
      return Object.fromEntries(
        keys.map((k) => [k, this.state[k].active ? 1 : 0]),
      );
    },
    isActive(key) {
      return Boolean(this.state[key]?.active);
    },
  });
  const a = makeSource(['earthquakes', 'sigmet']);
  const b = makeSource(['fires', 'space']);
  const composite = createHazardLayersComposite([a, b]);
  assert.deepEqual(await composite.enable('fires'), { kind: 'fires' });
  assert.deepEqual(calls, [['enable', 'fires']]);
  assert.equal(composite.isActive('fires'), true);
  assert.equal(composite.getActiveCount(), 1);
  assert.deepEqual(composite.getEntityCounts(), {
    earthquakes: 0,
    sigmet: 0,
    fires: 1,
    space: 0,
  });
  assert.equal(composite.getState().earthquakes.active, false);
  composite.disable('fires');
  assert.equal(composite.isActive('fires'), false);
  await assert.rejects(
    () => composite.enable('unknown'),
    /Unknown hazard layer/,
  );
  composite.dispose();
  assert.equal(calls.filter((c) => c[0] === 'dispose').length, 2);
});

test('GFS 风场：风速换算、取时、抽样与颜色分档', () => {
  assert.equal(windSpeedMs(30, 40), 5);
  assert.equal(windSpeedMs('x', 1), null);
  assert.equal(windSpeedColorCss(2), '#7dd3fc');
  assert.equal(windSpeedColorCss(12), '#34d399');
  assert.equal(windSpeedColorCss(30), '#f87171');
  assert.equal(windSpeedColorCss(NaN), '#9aa7b2');
  const times = [
    '2026-12-24T18:00:00Z',
    '2026-12-25T00:00:00Z',
    '2026-12-25T06:00:00Z',
  ];
  assert.equal(
    pickWindTime(times, Date.parse('2026-12-25T04:00:00Z')),
    '2026-12-25T00:00:00Z',
  );
  assert.equal(
    pickWindTime(times, Date.parse('2020-01-01T00:00:00Z')),
    '2026-12-24T18:00:00Z',
  );
  assert.equal(pickWindTime([], Date.now()), null);

  const ni = 4;
  const nj = 4;
  const grid = {
    ni,
    nj,
    la1: 60,
    lo1: 0,
    dx: 90,
    dy: 10,
    u: new Array(ni * nj).fill(10),
    v: new Array(ni * nj).fill(0),
  };
  const all = sampleWindArrows(grid, { maxArrows: 100 });
  assert.equal(all.length, 16);
  assert.ok(all.some((a) => a.lon === -90));
  assert.ok(all.every((a) => a.speed === 1));
  const sampled = sampleWindArrows(grid, { maxArrows: 4 });
  assert.equal(sampled.length, 4);
  assert.deepEqual(sampleWindArrows({ ni: 0 }, {}), []);
});

test('GFS 风场控制器：拉取 meta+grid、渲染箭头并清理', async () => {
  const viewer = makeViewer();
  const meta = {
    ok: true,
    run: '2026-12-24T18:00:00.000Z',
    times: ['2026-12-24T18:00:00.000Z', '2026-12-25T00:00:00.000Z'],
  };
  const grid = {
    ok: true,
    run: meta.run,
    exact: true,
    fetchedAt: NOW,
    ni: 4,
    nj: 4,
    la1: 60,
    lo1: 0,
    dx: 90,
    dy: 10,
    u: new Array(16).fill(20),
    v: new Array(16).fill(0),
  };
  const gridUrl = `${GFS_WIND_URL}?run=${encodeURIComponent(meta.run)}&t=${encodeURIComponent('2026-12-25T00:00:00.000Z')}`;
  const fetchImpl = makeFetch({ [GFS_WIND_URL]: meta, [gridUrl]: grid });
  const layers = createWeatherLayers({ viewer, fetchImpl });
  const summary = await layers.enable('gfs');
  assert.equal(summary.arrows, 16);
  assert.equal(summary.maxSpeedMs, 2);
  assert.equal(layers.getEntityCounts().gfs, 16);
  assert.equal(layers.isActive('gfs'), true);
  assert.equal(layers.getActiveCount(), 1);
  layers.disable('gfs');
  assert.equal(viewer.entities.size, 0);
  assert.equal(layers.isActive('gfs'), false);
  await assert.rejects(
    () => layers.enable('cloud'),
    /Imagery layers unavailable/,
  );
  await assert.rejects(() => layers.enable('nope'), /Unknown weather layer/);
  layers.dispose();
  await assert.rejects(() => layers.enable('gfs'), /disposed/);
});

test('摄像头图层：URL 净化、距离过滤排序、启用渲染与清理', async () => {
  assert.equal(
    resolveFeedImage('/api/cctv/proxy?url=x'),
    '/api/cctv/proxy?url=x',
  );
  assert.equal(
    resolveFeedImage('https://cdn.skylinewebcams.com/live5501.jpg'),
    `/api/cctv/proxy?url=${encodeURIComponent('https://cdn.skylinewebcams.com/live5501.jpg')}`,
  );
  assert.equal(
    resolveFeedImage('https://traffic.ottawa.ca/map/camera?id=1'),
    null,
  );
  assert.equal(resolveFeedImage('javascript:alert(1)'), null);
  assert.equal(
    isYouTubeEmbed('https://www.youtube.com/embed/abc?autoplay=1'),
    true,
  );
  assert.equal(isYouTubeEmbed('https://example.com/embed/abc'), false);

  const cams = sanitizeCameras({
    cameras: [
      {
        id: 'near',
        lat: 31.25,
        lng: 121.5,
        name: 'Near',
        city: 'Shanghai',
        feed_url: '/api/cctv/proxy?url=a',
        external_url: 'https://example.test/c',
        stream_url: 'https://www.youtube.com/embed/abc',
        stream_type: 'iframe',
      },
      {
        id: 'far',
        lat: 40,
        lng: 130,
        name: 'Far',
        external_url: 'javascript:alert(1)',
      },
      { id: 'bad', lat: 999, lng: 0 },
      { id: '', lat: 31, lng: 121 },
    ],
  });
  assert.equal(cams.length, 2);
  assert.equal(cams.find((c) => c.id === 'far').external_url, null);
  const center = { lat: 31.2, lng: 121.3 };
  const ranked = rankCameras(cams, center, 300);
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0].id, 'near');
  assert.ok(ranked[0].distanceKm < 50);

  const viewer = makeViewer();
  const url = `${CCTV_URL}?lat=31.200&lng=121.300&radius=3`;
  const payload = {
    ok: true,
    cameras: [
      cams.find((c) => c.id === 'near'),
      cams.find((c) => c.id === 'far'),
    ],
    regions: ['asia'],
    pendingRegions: ['eastasia'],
  };
  const fetchImpl = makeFetch({ [url]: payload });
  const layer = createCameraLayer({
    viewer,
    fetchImpl,
    getCenter: () => ({ lat: 31.2, lng: 121.3 }),
  });
  const summary = await layer.enable();
  assert.equal(summary.total, 2);
  assert.equal(summary.inRange, 1);
  assert.equal(summary.rendered, 1);
  assert.equal(summary.top.length, 1);
  assert.equal(summary.top[0].id, 'near');
  assert.deepEqual(summary.pendingRegions, ['eastasia']);
  assert.equal(layer.getEntityCounts().cameras, 1);
  assert.ok(viewer.entities.get('cctv-cam-0-0'));
  assert.equal(layer.isActive('cameras'), true);
  assert.equal(layer.getState().cameras.active, true);
  layer.disable();
  assert.equal(viewer.entities.size, 0);
  assert.equal(layer.isActive('cameras'), false);
  layer.dispose();
  layer.dispose();
  assert.equal(layer.getActiveCount(), 0);
  await assert.rejects(() => layer.enable(), /disposed/);
});

test('地平线剔除工具：点积判定、相机移动切换 show、空记录自动解绑', () => {
  const front = Cesium.Cartesian3.fromDegrees(0, 0, 0);
  const back = Cesium.Cartesian3.fromDegrees(180, 0, 0);
  const normalFront = Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(
    front,
    new Cesium.Cartesian3(),
  );
  const normalBack = Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(
    back,
    new Cesium.Cartesian3(),
  );
  const camFront = new Cesium.Cartesian3(12756274, 0, 0);
  const camBack = new Cesium.Cartesian3(-12756274, 0, 0);
  assert.equal(isPointVisibleFromCamera(camFront, front, normalFront), true);
  assert.equal(isPointVisibleFromCamera(camFront, back, normalBack), false);
  assert.equal(isPointVisibleFromCamera(camBack, back, normalBack), true);
  assert.equal(isPointVisibleFromCamera(null, front, normalFront), true);

  const env = makeCullingEnv();
  const culler = createEntityHorizonCuller({ viewer: env.viewer });
  const e1 = { show: true };
  const e2 = { show: true };
  culler.add(e1, front);
  culler.add(e2, back);
  culler.refresh();
  assert.equal(culler.size(), 2);
  assert.equal(env.listeners.size, 1);
  assert.equal(e1.show, true);
  assert.equal(e2.show, false);

  // 相机未移动：preRender 短路，不重写 show。
  e2.show = true;
  env.firePreRender();
  assert.equal(e2.show, true);

  env.moveCamera(camBack);
  assert.equal(e1.show, false);
  assert.equal(e2.show, true);

  culler.remove(e1);
  assert.equal(env.listeners.size, 1);
  culler.remove(e2);
  assert.equal(env.listeners.size, 0);
  assert.equal(culler.size(), 0);
  culler.add(null, front);
  culler.add(e1, null);
  assert.equal(culler.size(), 0);
  culler.add(e1, front);
  culler.refresh();
  assert.equal(e1.show, false);
  assert.equal(env.listeners.size, 1);
  culler.clear();
  assert.equal(env.listeners.size, 0);
});

test('扩展灾害图层：火点/警报/IODA/Sentinel 点与标签、多边形随相机剔除', async () => {
  const env = makeCullingEnv();
  const firePayload = {
    ok: true,
    fetchedAt: NOW,
    items: [
      { id: 'front', lat: 0, lon: 0, frp: 120, satellite: 'A' },
      { id: 'back', lat: 0, lon: 180, frp: 20, satellite: 'T' },
    ],
  };
  const alertPayload = {
    ok: true,
    fetchedAt: NOW,
    items: [
      {
        id: 'a-front',
        source: 'nws',
        title: 'Front Alert',
        severity: 'severe',
        lat: 0,
        lon: 0,
      },
      {
        id: 'a-back',
        source: 'nws',
        title: 'Back Alert',
        severity: 'minor',
        lat: 0,
        lon: 180,
      },
    ],
  };
  const iodaPayload = {
    ok: true,
    fetchedAt: NOW,
    items: [
      {
        id: 'i-front',
        country: 'FR',
        countryName: 'Front',
        lat: 0,
        lon: 0,
        score: 5000,
      },
      {
        id: 'i-back',
        country: 'BK',
        countryName: 'Back',
        lat: 0,
        lon: 180,
        score: 100,
      },
    ],
  };
  const sentinelUrl = `${SENTINEL_URL}?lat=0.000&lon=0.000&days=14&r=0.5`;
  const sentinelPayload = {
    ok: true,
    fetchedAt: NOW,
    upstream: 'element84',
    items: [
      {
        id: 's-front',
        platform: 'sentinel-2a',
        collection: 'sentinel-2-l2a',
        datetime: '2026-12-24T00:00:00Z',
        bbox: [-1, -1, 1, 1],
      },
      {
        id: 's-back',
        platform: 'sentinel-2b',
        collection: 'sentinel-2-l2a',
        datetime: '2026-12-23T00:00:00Z',
        bbox: [175, -1, 179, 1],
      },
    ],
  };
  const fetchImpl = makeFetch({
    [FIRES_URL]: firePayload,
    [ALERTS_URL]: alertPayload,
    [IODA_URL]: iodaPayload,
    [sentinelUrl]: sentinelPayload,
  });
  const layers = createExtraHazardLayers({
    viewer: env.viewer,
    fetchImpl,
    getCenter: () => ({ lat: 0, lon: 0 }),
  });

  await layers.enable('fires');
  await layers.enable('alerts');
  await layers.enable('ioda');
  await layers.enable('sentinel');
  assert.equal(env.listeners.size, 1);

  const pairs = [
    ['hazard-fire-0', 'hazard-fire-1'],
    ['hazard-alert-0', 'hazard-alert-1'],
    ['hazard-ioda-0', 'hazard-ioda-1'],
    ['hazard-sentinel-0', 'hazard-sentinel-1'],
  ];
  for (const [frontId, backId] of pairs) {
    const front = env.viewer.entities.get(frontId);
    const back = env.viewer.entities.get(backId);
    assert.ok(front && back, `${frontId}/${backId} rendered`);
    assert.equal(front.show, true, `${frontId} front visible`);
    assert.equal(back.show, false, `${backId} back hidden`);
  }
  assert.ok(env.viewer.entities.get('hazard-fire-0').label);
  assert.ok(env.viewer.entities.get('hazard-alert-0').label);
  assert.ok(env.viewer.entities.get('hazard-ioda-0').label);
  const sentinelFront = env.viewer.entities.get('hazard-sentinel-0');
  const sentinelBack = env.viewer.entities.get('hazard-sentinel-1');
  assert.ok(sentinelFront.polygon && sentinelFront.label);
  assert.ok(sentinelBack.polygon && sentinelBack.label);

  env.moveCamera({ x: -12756274, y: 0, z: 0 });
  for (const [frontId, backId] of pairs) {
    assert.equal(env.viewer.entities.get(frontId).show, false);
    assert.equal(env.viewer.entities.get(backId).show, true);
  }

  for (const key of ['fires', 'alerts', 'ioda', 'sentinel']) {
    layers.disable(key);
  }
  assert.equal(env.listeners.size, 0);
  assert.equal(env.viewer.entities.size, 0);
  layers.dispose();
});

test('摄像头图层：点与标签随相机切换显隐，关闭后解绑', async () => {
  const env = makeCullingEnv();
  const url = `${CCTV_URL}?lat=0.000&lng=0.000&radius=200`;
  const payload = {
    ok: true,
    cameras: [
      { id: 'front', lat: 0.5, lng: 0.5, name: 'Front Cam' },
      { id: 'back', lat: 0, lng: 180, name: 'Back Cam' },
    ],
  };
  const fetchImpl = makeFetch({ [url]: payload });
  const layer = createCameraLayer({
    viewer: env.viewer,
    fetchImpl,
    getCenter: () => ({ lat: 0, lng: 0 }),
    radiusDeg: 200,
  });
  const summary = await layer.enable();
  assert.equal(summary.rendered, 2);
  assert.equal(env.listeners.size, 1);
  const front = env.viewer.entities.get('cctv-cam-0-0');
  const back = env.viewer.entities.get('cctv-cam-0-1');
  assert.ok(front.label && back.label);
  assert.equal(front.show, true);
  assert.equal(back.show, false);

  env.moveCamera({ x: -12756274, y: 0, z: 0 });
  assert.equal(front.show, false);
  assert.equal(back.show, true);

  layer.disable();
  assert.equal(env.listeners.size, 0);
  assert.equal(env.viewer.entities.size, 0);
  layer.dispose();
});
