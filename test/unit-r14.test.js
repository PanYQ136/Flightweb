import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  greatCircleM,
  measureCirclePoints,
  MEASURE_RADIUS_M,
} from '../src/ui/mapTools.js';
import { parseStorms, projectWind } from '../src/ui/weatherSuite.js';
import {
  buildAirportView,
  boardRowsFromPayload,
} from '../src/ui/airportDetail.js';
import { buildAirportScenePlan } from '../src/domain/airportScenePlan.js';

test('R14 大圆距离：同点=0，赤道 1°≈111km，对称', () => {
  assert.equal(greatCircleM(39.9, 116.4, 39.9, 116.4), 0);
  const d = greatCircleM(0, 0, 0, 1);
  assert.ok(d > 110000 && d < 112000, `got ${d}`);
  assert.ok(Math.abs(greatCircleM(0, 0, 0, 1) - greatCircleM(0, 1, 0, 0)) < 1);
});

test('R14 测距圆：50km 半径闭合、顺序为 [lon,lat]、半径误差 <1%', () => {
  assert.equal(MEASURE_RADIUS_M, 50000);
  const pts = measureCirclePoints(39.9, 116.4);
  assert.ok(pts.length >= 73);
  assert.deepEqual(pts[0], pts.at(-1));
  for (const [lon, lat] of pts) {
    assert.ok(lon > 115 && lon < 118 && lat > 39 && lat < 41);
    const d = greatCircleM(39.9, 116.4, lat, lon);
    assert.ok(Math.abs(d - 50000) < 500, `radius ${d}`);
  }
});

test('R14 风暴解析：字段投影 + 缺坐标丢弃 + 空输入', () => {
  assert.deepEqual(parseStorms(null), []);
  const out = parseStorms({
    activeStorms: [
      {
        name: 'HAFISA',
        latitude: 12.5,
        longitude: -45.2,
        classification: 'TS',
      },
      { name: 'BAD', latitude: null, longitude: 1 },
    ],
  });
  assert.equal(out.length, 1);
  assert.equal(out[0].name, 'HAFISA');
  assert.equal(out[0].category, 'TS');
  assert.ok(Math.abs(out[0].lat - 12.5) < 1e-9);
});

test('R14 风投影：缺字段留 null，不编造', () => {
  assert.deepEqual(projectWind({ current: {} }), { speed: null, dir: null });
  assert.deepEqual(
    projectWind({ current: { wind_speed_10m: 23.4, wind_direction_10m: 180 } }),
    { speed: 23.4, dir: 180 },
  );
});

test('R14 机场视图：源未提供字段一律 null，附近航班截断', () => {
  const v = buildAirportView('ZBAA', {
    info: {
      nameEn: 'Beijing Capital',
      lat: 40.079,
      lon: 116.603,
      runways: 3,
      frequencies: [],
    },
    zhName: '北京首都',
    nearby: Array.from({ length: 30 }, (_, i) => ({ id: `f${i}` })),
  });
  assert.equal(v.code, 'ZBAA');
  assert.equal(v.name, '北京首都');
  assert.equal(v.lat, 40.079);
  assert.equal(v.arrivals, null);
  assert.equal(v.gates, null);
  assert.equal(v.delays, null);
  assert.equal(v.nearby.length, 20);
});

test('R14 机场大屏：HTTP 200 降级响应不得退化成空列表', () => {
  assert.equal(boardRowsFromPayload({ ok: true, data: [] })?.length, 0);
  assert.equal(
    boardRowsFromPayload({ ok: true, data: [{ flightNumber: 'CA1234' }] })
      ?.length,
    1,
  );
  assert.equal(
    boardRowsFromPayload({
      ok: false,
      degraded: true,
      reason: 'upstream-error',
    }),
    null,
  );
});

test('R14 机场场景：固定三件地面/通信资产，偏移落在机场周边且抬到地面', () => {
  const plan = buildAirportScenePlan({
    code: 'ZBAA',
    lat: 40.079,
    lon: 116.603,
    elevFt: 116,
    type: 'large_airport',
  });
  assert.equal(plan.length, 3);
  assert.deepEqual(
    plan.map((item) => item.key),
    ['airport_truck', 'fire_truck', 'antenna'],
  );
  for (const item of plan) {
    assert.equal(item.code, 'ZBAA');
    assert.match(item.url, /^\/models\/scene\/[a-z_]+\.glb$/);
    assert.ok(Math.abs(item.eastM) <= 200);
    assert.ok(Math.abs(item.northM) <= 200);
    assert.ok(item.liftM > 0);
    assert.ok(Math.abs(item.lat - 40.079) < 0.01);
    assert.ok(Math.abs(item.lon - 116.603) < 0.01);
    assert.ok(Math.abs(item.elevM - 35.3568) < 1e-3);
  }
  assert.deepEqual(buildAirportScenePlan({ lat: NaN, lon: 1 }), []);
});
