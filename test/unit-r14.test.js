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
  normalizeBoardMovement,
  normalizeHistoryMovement,
  formatUtcHhmm,
} from '../src/ui/airportDetail.js';
import {
  decodeAirportIndex,
  isAirportPointVisibleFromCamera,
  searchAirports,
} from '../src/ui/airportLayer.js';
import {
  nearbyAirports,
  toSavedAirport,
} from '../src/ui/airportSearchStorage.js';
import {
  resolveAirportImage,
  wikimediaImageAllowed,
  wikimediaProxySrc,
} from '../server/providers/aircraft/airportImage.js';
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

test('R14 机场搜索：精确代码优先、大型机场优先、空查询不返回', () => {
  const airports = [
    {
      icao: 'ZBAA',
      iata: 'PEK',
      name: 'Beijing Capital International Airport',
      municipality: 'Beijing',
      type: 'large_airport',
    },
    {
      icao: 'ZBAD',
      iata: 'PKX',
      name: 'Beijing Daxing International Airport',
      municipality: 'Beijing',
      type: 'large_airport',
    },
    {
      icao: 'ZBAA2',
      iata: null,
      name: 'Beijing Airport Test',
      municipality: 'Beijing',
      type: 'medium_airport',
    },
  ];
  assert.equal(searchAirports(airports, 'ZBAA')[0].icao, 'ZBAA');
  assert.equal(searchAirports(airports, 'pek')[0].icao, 'ZBAA');
  assert.deepEqual(searchAirports(airports, ''), []);
  assert.equal(searchAirports(airports, 'beijing').length, 3);
});

test('R14 机场附近：按镜头中心距离排序、半径外丢弃、限制条数', () => {
  const airports = [
    {
      icao: 'ZBAA',
      name: 'Beijing Capital',
      type: 'large_airport',
      lat: 40.08,
      lon: 116.6,
    },
    {
      icao: 'ZBAD',
      name: 'Beijing Daxing',
      type: 'large_airport',
      lat: 39.5,
      lon: 116.4,
    },
    {
      icao: 'ZSSS',
      name: 'Shanghai Hongqiao',
      type: 'large_airport',
      lat: 31.2,
      lon: 121.3,
    },
    { icao: 'BROKEN', lat: null, lon: 116.4 },
  ];
  const hits = nearbyAirports(
    airports,
    { lat: 40, lon: 116.6 },
    {
      radiusKm: 100,
      limit: 8,
    },
  );
  assert.deepEqual(
    hits.map((airport) => airport.icao),
    ['ZBAA', 'ZBAD'],
  );
  assert.ok(hits[0].distanceKm < hits[1].distanceKm);
  assert.equal(nearbyAirports(airports, { lat: NaN, lon: 1 }).length, 0);
  assert.equal(
    nearbyAirports(airports, { lat: 40, lon: 116.6 }, { limit: 99 }).length,
    2,
  );
});

test('R14 机场收藏：只持久化可渲染的机场快照，拒绝坏 ICAO/坐标', () => {
  const snap = toSavedAirport({
    icao: 'zbaa',
    iata: 'PEK',
    name: 'Beijing Capital',
    lat: 40.08,
    lon: 116.6,
    type: 'large_airport',
    runtimeOnly: true,
  });
  assert.equal(snap.icao, 'ZBAA');
  assert.equal(snap.name, 'Beijing Capital');
  assert.equal(snap.runtimeOnly, undefined);
  assert.equal(toSavedAirport({ icao: 'BAD', lat: 40, lon: 116.6 }), null);
  assert.equal(toSavedAirport({ icao: 'ZBAA', lat: NaN, lon: 116.6 }), null);
});

test('R14 机场地平线：只显示朝向镜头的半球，背面与切点隐藏', () => {
  const R = 6_378_137;
  const camera = { x: R + 18_000_000, y: 0, z: 0 };
  assert.equal(
    isAirportPointVisibleFromCamera(
      camera,
      { x: R, y: 0, z: 0 },
      { x: 1, y: 0, z: 0 },
    ),
    true,
  );
  assert.equal(
    isAirportPointVisibleFromCamera(
      camera,
      { x: -R, y: 0, z: 0 },
      { x: -1, y: 0, z: 0 },
    ),
    false,
  );
  assert.equal(
    isAirportPointVisibleFromCamera(
      camera,
      { x: 0, y: R, z: 0 },
      { x: 0, y: 1, z: 0 },
    ),
    false,
  );
  assert.equal(isAirportPointVisibleFromCamera(null, null, null), true);
});

test('R14 机场索引：紧凑数组解码为图层对象，类型码复原', () => {
  const decoded = decodeAirportIndex({
    fields: [
      'icao',
      'iata',
      'name',
      'municipality',
      'country',
      'type',
      'lat',
      'lon',
    ],
    types: ['large_airport', 'medium_airport'],
    airports: [
      ['ZBAA', 'PEK', 'Beijing Capital', 'Beijing', 'CN', 0, 40.08, 116.6],
      ['ZBAD', 'PKX', 'Beijing Daxing', 'Beijing', 'CN', 1, 39.5, 116.4],
      ['bad', null, null, null, null, 0, null, 1],
    ],
  });
  assert.equal(decoded.length, 2);
  assert.equal(decoded[0].type, 'large_airport');
  assert.equal(decoded[1].type, 'medium_airport');
  assert.equal(decoded[0].iata, 'PEK');
});

test('R14 机场大屏：进港/离港各取对应字段，不被另一侧时间串味', () => {
  const row = {
    flightNumber: 'CA1234',
    departureCode: 'PEK',
    arrivalCode: 'SHA',
    depPlanHour: '08:00',
    depEstHour: '08:10',
    depActHour: '08:12',
    arrPlanHour: '10:30',
    arrEstHour: '10:35',
    arrActHour: '10:32',
    depTerminal: 'T3',
    arrTerminal: 'T2',
    status: '已到达',
  };
  const arrival = normalizeBoardMovement(row, 'arrival');
  assert.equal(arrival.plan, '10:30');
  assert.equal(arrival.estimated, '10:35');
  assert.equal(arrival.actual, '10:32');
  assert.equal(arrival.terminal, 'T2');
  const departure = normalizeBoardMovement(row, 'departure');
  assert.equal(departure.plan, '08:00');
  assert.equal(departure.estimated, '08:10');
  assert.equal(departure.actual, '08:12');
  assert.equal(departure.terminal, 'T3');
});

test('R14 OpenSky 回退：只给实际时间，不伪造计划/预计', () => {
  assert.equal(formatUtcHhmm(1_700_000_000), '22:13 UTC');
  assert.equal(formatUtcHhmm(null), null);
  const row = {
    callsign: 'CCA862',
    icao24: '781345',
    estDepartureAirport: 'LSGG',
    estArrivalAirport: 'ZBAA',
    lastSeen: 1_700_000_000,
    firstSeen: 1_699_990_000,
  };
  const arrival = normalizeHistoryMovement(row, 'arrival');
  assert.equal(arrival.actualOnly, true);
  assert.equal(arrival.source, 'opensky');
  assert.equal(arrival.plan, null);
  assert.equal(arrival.estimated, null);
  assert.equal(arrival.actual, '22:13 UTC');
  assert.equal(arrival.flightNumber, 'CCA862');
});

test('R14 机场照片：Wikidata 与 Wikipedia 均失败时不伪装成 no-photo', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    throw new Error('upstream down');
  };
  await assert.rejects(
    resolveAirportImage(
      fetchImpl,
      'ZBAD',
      'Beijing Daxing International Airport',
      new AbortController().signal,
    ),
    /airport-image upstream failed/,
  );
  assert.equal(calls, 2);
});

test('R14 机场照片代理：只允许 Wikimedia 图片域名', () => {
  assert.equal(
    wikimediaImageAllowed('https://upload.wikimedia.org/a/b.jpg'),
    true,
  );
  assert.equal(
    wikimediaImageAllowed(
      'https://commons.wikimedia.org/wiki/Special:FilePath/x.jpg',
    ),
    true,
  );
  assert.equal(wikimediaImageAllowed('https://example.com/a.jpg'), false);
  assert.equal(
    wikimediaImageAllowed(
      'https://thumb.wikimedia.org/wikipedia/commons/thumb/a/b.jpg',
    ),
    true,
  );
  assert.equal(
    wikimediaImageAllowed('http://upload.wikimedia.org/a.jpg'),
    false,
  );
  assert.match(
    wikimediaProxySrc('https://upload.wikimedia.org/a/b.jpg'),
    /^\/api\/airport-image\?url=/,
  );
});

test('R14 机场照片：P18 缺失时从 Commons 分类取多图，过滤地图并保留署名', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (String(url).includes('query.wikidata.org')) {
      return new globalThis.Response(
        JSON.stringify({
          results: {
            bindings: [{ category: { value: 'Category:Test Airport' } }],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (
      String(url).includes('commons.wikimedia.org/w/api.php') &&
      String(url).includes('generator=categorymembers')
    ) {
      const page = (title, artist) => ({
        title,
        imageinfo: [
          {
            thumburl: `https://upload.wikimedia.org/wikipedia/commons/${encodeURIComponent(title)}`,
            descriptionurl: `https://commons.wikimedia.org/wiki/${encodeURIComponent(title)}`,
            extmetadata: {
              Artist: { value: artist },
              LicenseShortName: { value: 'CC BY-SA 4.0' },
            },
          },
        ],
      });
      return new globalThis.Response(
        JSON.stringify({
          query: {
            pages: {
              1: page('File:Terminal.jpg', 'Author A'),
              2: page('File:Runway.jpg', 'Author B'),
              3: page('File:Airport map.png', 'Map Maker'),
              4: page('File:Air routes from PEK.PNG', 'Route Maker'),
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    throw new Error(`unexpected ${url}`);
  };

  const hit = await resolveAirportImage(
    fetchImpl,
    'ZBAA',
    'Beijing Capital International Airport',
    new AbortController().signal,
  );
  assert.equal(hit.ok, true);
  assert.equal(hit.title, 'Wikidata Commons category');
  assert.equal(hit.photos.length, 2);
  assert.equal(hit.credit.author, 'Author A');
  assert.match(decodeURIComponent(calls[1]), /generator=categorymembers/);
  for (const photo of hit.photos) {
    assert.match(photo.src, /^\/api\/airport-image\?url=/);
    assert.ok(photo.credit?.author);
  }
});

test('R14 机场照片：优先 Wikidata P239，命中 P18 后走同源代理', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (String(url).includes('query.wikidata.org')) {
      return new globalThis.Response(
        JSON.stringify({
          results: {
            bindings: [
              {
                image: {
                  value:
                    'http://commons.wikimedia.org/wiki/Special:FilePath/Test%20Airport.jpg',
                },
              },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (String(url).includes('commons.wikimedia.org/w/api.php')) {
      return new globalThis.Response(
        JSON.stringify({
          query: {
            pages: {
              1: {
                imageinfo: [
                  {
                    url: 'https://upload.wikimedia.org/a/test.jpg',
                    descriptionurl:
                      'https://commons.wikimedia.org/wiki/File:Test',
                    extmetadata: {
                      Artist: { value: 'Tester' },
                      LicenseShortName: { value: 'CC BY 4.0' },
                    },
                  },
                ],
              },
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    throw new Error(`unexpected ${url}`);
  };

  const hit = await resolveAirportImage(
    fetchImpl,
    'ZBAA',
    'Beijing Capital International Airport',
    new AbortController().signal,
  );
  assert.equal(hit.ok, true);
  assert.equal(hit.title, 'Wikidata P18');
  assert.match(hit.src, /^\/api\/airport-image\?url=/);
  assert.match(decodeURIComponent(calls[0]), /wdt:P239/);
  assert.equal(hit.credit.author, 'Tester');
});
