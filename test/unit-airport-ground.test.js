import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { deflateRawSync } from 'node:zlib';
import {
  airportGroundProxy,
  createAirportGround,
  decodeZipEntries,
  extractAptDat,
  parseAptDat,
  runwayPolygon,
} from '../server/providers/airport/ground.js';
import { normalizeTfrRow } from '../server/providers/airport/tfr.js';
import {
  createFaaNotam,
  normalizeNotamPayload,
} from '../server/providers/airport/notam.js';
import { sourceCatalogSnapshot } from '../server/providers/common/source-catalog.js';
import {
  airportBoundsFromGround,
  airportCameraRange,
  airportFallbackBounds,
} from '../src/domain/airportCamera.js';

const SAMPLE_APT = `I
1200 Generated for test
1 115 0 0 TEST Test Field
1302 city Testville
1302 country United States
1302 datum_lat 40.0
1302 datum_lon 116.0
100 45.00 2 0 0.25 1 3 0 01 40.0000000 116.0000000 0 90 7 2 1 3 19 40.0200000 116.0000000 0 270 7 2 1 3
110 2 0.25 0 Apron
111 40.0010000 116.0010000
111 40.0010000 116.0030000
111 40.0030000 116.0030000
113 40.0030000 116.0010000
111 40.0015000 116.0015000
111 40.0015000 116.0020000
113 40.0020000 116.0015000
100 30.00 1 0 0.25 1 3 0 09 40.0100000 116.0100000 0 90 7 2 1 3 27 40.0100000 116.0200000 0 270 7 2 1 3
1 90 0 0 OTHER Other Field
100 30.00 1 0 0.25 1 3 0 09 41.0000000 117.0000000 0 90 7 2 1 3 27 41.0000000 117.0100000 0 270 7 2 1 3
99
`;

function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const raw = entry.bytes
      ? Buffer.from(entry.bytes)
      : Buffer.from(entry.text, 'utf8');
    const compressed = deflateRawSync(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, compressed);
    centrals.push(central, name);
    offset += 30 + name.length + compressed.length;
  }
  const centralOffset = offset;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralOffset, 16);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

function responseJson(value) {
  return new globalThis.Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function makeMockRes() {
  const res = new EventEmitter();
  res.statusCode = 0;
  res.headers = {};
  res.body = null;
  res.writableEnded = false;
  res.setHeader = (key, value) => {
    res.headers[key.toLowerCase()] = value;
  };
  res.writeHead = (status, headers = {}) => {
    res.statusCode = status;
    for (const [key, value] of Object.entries(headers))
      res.setHeader(key, value);
  };
  res.end = (chunk) => {
    res.body = chunk ?? null;
    res.writableEnded = true;
  };
  return res;
}

function makeFakeServer() {
  const routes = new Map();
  return {
    middlewares: {
      use(path, handler) {
        routes.set(path, handler);
      },
    },
    get(path) {
      return routes.get(path);
    },
  };
}

test('apt.dat：只序列化目标机场，跑道端点、宽度和机坪孔洞完整', () => {
  const parsed = parseAptDat(SAMPLE_APT, 'TEST');
  assert.ok(parsed);
  assert.equal(parsed.icao, 'TEST');
  assert.equal(parsed.name, 'Test Field');
  assert.equal(parsed.counts.runways, 2);
  assert.equal(parsed.counts.pavements, 1);
  assert.equal(parsed.counts.pavementsTotal, 1);
  const runway = parsed.runways[0];
  assert.deepEqual(runway.idents, ['01', '19']);
  assert.equal(runway.widthM, 45);
  assert.ok(runway.lengthM > 2200);
  assert.equal(runway.polygon.length, 4);
  const pavement = parsed.pavements[0];
  assert.equal(pavement.points.length, 4);
  assert.equal(pavement.holes.length, 1);
  assert.ok(pavement.areaSqM > 0);
  assert.equal(parsed.meta.city, 'Testville');
  assert.ok(parsed.bounds.minLat >= 39.99);
});

test('apt.dat：目标机场不存在时返回 null，不拿别的机场顶替', () => {
  assert.equal(parseAptDat(SAMPLE_APT, 'NOPE'), null);
});

test('跑道矩形：四个角顺序闭合，宽度落在端点垂线两侧', () => {
  const polygon = runwayPolygon(
    { lat: 40, lon: 116 },
    { lat: 40.02, lon: 116 },
    45,
  );
  assert.equal(polygon.length, 4);
  assert.ok(
    (polygon[0][0] < 116 && polygon[1][0] > 116) ||
      (polygon[0][0] > 116 && polygon[1][0] < 116),
  );
  assert.ok(Math.abs(polygon[0][1] - 40) < 0.001);
  assert.ok(Math.abs(polygon[2][1] - 40.02) < 0.001);
});

test('ZIP：能从顶层 .dat 或嵌套 zip 中提取 apt.dat', () => {
  const apt = buildZip([{ name: 'TEST.dat', text: SAMPLE_APT }]);
  assert.equal(decodeZipEntries(apt).length, 1);
  assert.match(extractAptDat(apt), /^I\n1200/);
  const outer = buildZip([
    { name: 'TEST.dat', text: 'not an apt dat' },
    { name: 'TEST_Scenery_Pack.zip', bytes: apt },
  ]);
  assert.match(extractAptDat(outer), /^I\n1200/);
});

test('ZIP：跨条目累计解压上限，单条合法但总和超限必须拒绝', () => {
  const chunk = Buffer.alloc(2 * 1024 * 1024, 0x61);
  const bomb = buildZip(
    Array.from({ length: 13 }, (_, i) => ({
      name: `LAYER_${i}.dat`,
      bytes: chunk,
    })),
  );
  assert.throws(() => decodeZipEntries(bomb), /zip total size too large/);

  const exact = buildZip([
    { name: 'MAX.dat', bytes: Buffer.alloc(24 * 1024 * 1024, 0) },
  ]);
  assert.equal(decodeZipEntries(exact).length, 1);
});

test('ZIP：未知压缩方法跳过该条目后仍继续解析后续条目', () => {
  const zip = buildZip([
    { name: 'SKIP.dat', text: 'skip-me' },
    { name: 'KEEP.dat', text: 'keep-me' },
  ]);
  // 把第一条的 local/central 压缩方法都改成 12（bzip2，解码器不支持）。
  zip.writeUInt16LE(12, 8);
  const centralOffset = zip.readUInt32LE(zip.length - 22 + 16);
  zip.writeUInt16LE(12, centralOffset + 10);
  const entries = decodeZipEntries(zip);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].name, 'KEEP.dat');
  assert.equal(entries[0].data.toString('utf8'), 'keep-me');
});

test('TFR：只保留有 notamId 和描述的美国通告，州/设施字段清洗', () => {
  assert.deepEqual(
    normalizeTfrRow({
      notam_id: ' FDC 6/1234 ',
      type: 'SECURITY',
      facility: ' zny ',
      state: ' ny ',
      description: '  Temporary flight restriction  ',
      creation_date: '2026-12-13',
    }),
    {
      notamId: 'FDC 6/1234',
      type: 'SECURITY',
      facility: 'ZNY',
      state: 'NY',
      description: 'Temporary flight restriction',
      creationDate: '2026-12-13',
    },
  );
  assert.equal(normalizeTfrRow({ notam_id: 'X' }), null);
});

test('机场相机：按跑道/机坪范围取全貌包围圆，不再固定 220m 特写', () => {
  const ground = {
    ok: true,
    runways: [
      {
        polygon: [
          [121.32, 31.19],
          [121.35, 31.19],
          [121.35, 31.21],
          [121.32, 31.21],
        ],
      },
    ],
    pavements: [
      {
        points: [
          [121.36, 31.195],
          [121.36, 31.205],
          [121.365, 31.205],
        ],
      },
    ],
  };
  const bounds = airportBoundsFromGround(ground);
  assert.ok(bounds);
  assert.ok(Math.abs(bounds.lat - 31.2) < 0.01);
  assert.ok(bounds.lon > 121.335);
  assert.ok(bounds.radiusM > 1_800, '2 km runway must not stay at 220 m');
  assert.ok(bounds.radiusM <= 9_000);
  assert.equal(airportBoundsFromGround(null), null);
  assert.equal(airportBoundsFromGround({ runways: [], pavements: [] }), null);
});

test('机场相机：地面数据缺失时按跑道数量回退，并保证全貌取景距离', () => {
  assert.equal(
    airportFallbackBounds({ lat: 31.2, lon: 121.3, runways: 4 }).radiusM,
    2_400,
  );
  assert.equal(
    airportFallbackBounds({ lat: 31.2, lon: 121.3, runways: 2 }).radiusM,
    1_700,
  );
  assert.equal(
    airportFallbackBounds({ lat: 31.2, lon: 121.3, runways: 0 }).radiusM,
    900,
  );
  assert.equal(airportFallbackBounds({ lat: NaN, lon: 121.3 }), null);
  assert.ok(airportCameraRange(1_700) > 2_800);
  assert.equal(airportCameraRange(0), 1_200);
  assert.ok(airportCameraRange(9_000) <= 24_000);
});

test('数据源目录：直连/代理/离线均可达，FAA NMS 已接入', () => {
  const snapshot = sourceCatalogSnapshot();
  assert.ok(snapshot.counts.total >= 10);
  assert.ok(snapshot.counts.proxy >= 2);
  const xplane = snapshot.sources.find((item) => item.id === 'xplane-gateway');
  assert.equal(xplane.access, 'direct');
  assert.equal(xplane.status, 'active');
  const wikimedia = snapshot.sources.find((item) => item.id === 'wikimedia');
  assert.equal(wikimedia.access, 'proxy');
  const notam = snapshot.sources.find((item) => item.id === 'faa-notam');
  assert.equal(notam.status, 'active');
  assert.equal(notam.access, 'key');
  assert.equal(notam.provider, 'server/providers/airport/notam.js');
});

function notamFeature({
  id = 'NMS_ID_TEST',
  number = 'F5142/26',
  text = 'TWY H4 CLSD BTN RWY18L/36R AND TWY A.',
  classification = 'INTL',
} = {}) {
  return {
    type: 'Feature',
    properties: {
      coreNOTAMData: {
        notamEvent: { scenario: '982' },
        notam: {
          id,
          number,
          type: 'N',
          issued: '2026-12-12T12:00:00.000Z',
          effectiveStart: '2026-12-12T17:00:00.000Z',
          effectiveEnd: '2026-12-12T22:00:00.000Z',
          location: 'ZSSS',
          icaoLocation: 'ZSSS',
          affectedFir: 'ZSHA',
          selectionCode: 'QXXXX',
          classification,
          text,
        },
        notamTranslation: [
          {
            type: 'ICAO',
            formattedText: `${number} NOTAMN ...`,
          },
          {
            type: 'LOCAL_FORMAT',
            simpleText: `${number} ZSSS ${text}`,
          },
        ],
      },
    },
    geometry: { type: 'Point', coordinates: [121.335, 31.196667] },
  };
}

test('NMS：GeoJSON 归一化去重、字段清洗、限制条数', () => {
  const payload = {
    status: 'Success',
    data: {
      geojson: [
        notamFeature(),
        notamFeature({ text: 'duplicate id must be removed' }),
        notamFeature({ id: '', number: 'F2/26', text: 'second' }),
        notamFeature({ id: 'NO_TEXT', text: '' }),
      ],
    },
  };
  const result = normalizeNotamPayload(payload, { limit: 1 });
  assert.equal(result.ok, true);
  assert.equal(result.count, 2);
  assert.equal(result.truncated, true);
  assert.equal(result.notams.length, 1);
  assert.equal(result.notams[0].number, 'F5142/26');
  assert.equal(result.notams[0].classification, 'INTL');
  assert.equal(result.notams[0].affectedFir, 'ZSHA');
  assert.equal(result.notams[0].icaoLocation, 'ZSSS');
  assert.equal(result.notams[0].text, 'TWY H4 CLSD BTN RWY18L/36R AND TWY A.');
  assert.match(result.notams[0].icaoText, /NOTAMN/);
  assert.equal(normalizeNotamPayload({ status: 'Error', data: {} }).ok, false);
});

test('NMS：token 缓存、Bearer 请求头、二次查询命中结果缓存', async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    if (String(url).endsWith('/v1/auth/token')) {
      assert.equal(options.method, 'POST');
      assert.equal(options.body, 'grant_type=client_credentials');
      return responseJson({
        access_token: 'token-test',
        expires_in: '1799',
        status: 'approved',
      });
    }
    assert.equal(options.headers.authorization, 'Bearer token-test');
    assert.equal(options.headers.nmsResponseFormat, 'GEOJSON');
    return responseJson({
      status: 'Success',
      data: { geojson: [notamFeature()] },
    });
  };
  const client = createFaaNotam({
    fetchImpl,
    env: {
      NMS_CLIENT_ID: 'client-id',
      NMS_CLIENT_SECRET: 'client-secret',
      NMS_API_BASE: 'https://nms.test',
    },
  });
  const first = await client.get('ZSSS');
  const second = await client.get('ZSSS');
  assert.equal(first.ok, true);
  assert.equal(first.count, 1);
  assert.equal(second.count, 1);
  assert.equal(calls.length, 2, 'one token + one NOTAM request');
  assert.match(calls[0].options.headers.authorization, /^Basic /);
});

test('NMS：缺凭据和非法机场代码不发请求', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return responseJson({});
  };
  const missing = createFaaNotam({
    fetchImpl,
    env: { NMS_API_BASE: 'https://nms.test' },
  });
  const result = await missing.get('ZSSS');
  assert.equal(result.ok, false);
  assert.equal(result.error, 'credentials-missing');
  const invalid = await missing.get('not-an-airport');
  assert.equal(invalid.error, 'invalid-location');
  assert.equal(calls, 0);
});

test('NMS：401 只刷新一次令牌，连续 401 直接失败', async () => {
  let tokenCalls = 0;
  let notamCalls = 0;
  const fetchImpl = async (url) => {
    if (String(url).endsWith('/v1/auth/token')) {
      tokenCalls += 1;
      return responseJson({
        access_token: `token-${tokenCalls}`,
        expires_in: '1799',
        status: 'approved',
      });
    }
    notamCalls += 1;
    return new globalThis.Response('unauthorized', { status: 401 });
  };
  const client = createFaaNotam({
    fetchImpl,
    env: {
      NMS_CLIENT_ID: 'client-id',
      NMS_CLIENT_SECRET: 'client-secret',
      NMS_API_BASE: 'https://nms.test',
    },
  });
  const result = await client.get('ZSSS');
  assert.equal(result.ok, false);
  assert.equal(result.error, 'unavailable');
  assert.equal(notamCalls, 2, 'one initial request + one retry');
  assert.equal(tokenCalls, 2, 'one original token + one forced refresh');
});

test('ground provider：Gateway 元数据 + zip → 解析；同机场第二次命中缓存', async () => {
  const apt = buildZip([{ name: 'TEST.dat', text: SAMPLE_APT }]);
  let fetchCalls = 0;
  const fetchImpl = async (url) => {
    fetchCalls += 1;
    if (String(url).includes('/apiv1/airport/TEST')) {
      return responseJson({
        airport: {
          icao: 'TEST',
          recommendedSceneryId: 42,
          scenery: [],
        },
      });
    }
    if (String(url).includes('/apiv1/scenery/42')) {
      return responseJson({
        scenery: {
          icao: 'TEST',
          type: '3D',
          masterZipBlob: apt.toString('base64'),
        },
      });
    }
    return new globalThis.Response('not found', { status: 404 });
  };
  const ground = createAirportGround({ fetchImpl, timeoutMs: 2000 });
  const first = await ground.get('TEST');
  assert.equal(first.ok, true);
  assert.equal(first.runways.length, 2);
  assert.equal(first.counts.runways, 2);
  const second = await ground.get('TEST');
  assert.equal(second.ok, true);
  assert.equal(fetchCalls, 2);
});

test('ground 路由：无 ICAO 400，合法 ICAO 200 且带 X-Source', async () => {
  const apt = buildZip([{ name: 'TEST.dat', text: SAMPLE_APT }]);
  const fetchImpl = async (url) => {
    if (String(url).includes('/apiv1/airport/TEST')) {
      return responseJson({
        airport: { icao: 'TEST', recommendedSceneryId: 42, scenery: [] },
      });
    }
    return responseJson({
      scenery: { type: '3D', masterZipBlob: apt.toString('base64') },
    });
  };
  const server = makeFakeServer();
  airportGroundProxy({ fetchImpl }).configureServer(server);
  const handler = server.get('/api/airport/ground');

  const bad = makeMockRes();
  await handler(
    {
      method: 'GET',
      url: '/api/airport/ground?icao=X',
      headers: { host: 'localhost:4325' },
    },
    bad,
  );
  assert.equal(bad.statusCode, 400);

  const good = makeMockRes();
  await handler(
    {
      method: 'GET',
      url: '/api/airport/ground?icao=TEST',
      headers: { host: 'localhost:4325' },
    },
    good,
  );
  assert.equal(good.statusCode, 200);
  assert.equal(good.headers['x-source'], 'xplane-gateway');
  assert.match(String(good.body), /"runways"/);
});
