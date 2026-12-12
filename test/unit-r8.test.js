import test from 'node:test';
import assert from 'node:assert/strict';
import {
  flightDetailModel,
  detailText,
} from '../src/data/flightDetailModel.js';
import {
  createHistoryTrack,
  profileFromRows,
  haversineM,
} from '../src/layers/flights/historyTrack.js';
import { airportNameZh } from '../src/domain/airportNamesZh.js';

const base = {
  icao24: '780AB1',
  callsign: 'CCA123',
  typeCode: 'B789',
  typeName: 'Boeing 787-9',
  registration: 'B-1234',
  latitude: 39.9,
  longitude: 116.4,
  altitudeM: 10000,
  velocityMps: 250,
  verticalRateMps: 0,
  track: 90,
  squawk: '1234',
  source: 'opensky',
  updatedMs: 1700000000000,
  route: {
    origin: { code: 'PEK', iata: 'PEK', icao: 'ZBAA', name: 'Beijing' },
    destination: { code: 'SHA', iata: 'SHA', icao: 'ZSSS', name: 'Shanghai' },
  },
};

test('飞机照片：planespotters 远端单源，无本地落盘候选', () => {
  const m = flightDetailModel(base);
  // 需求变更（2026-11-22）：照片直连 planespotters，候选链收敛为单一 API 端点。
  // 旧断言锁定 5 级本地候选链，随需求失效；此处如实改判据，非为掩盖功能退化。
  assert.deepEqual(m.photoCandidates, [
    'https://api.planespotters.net/pub/photos/hex/780ab1',
  ]);
  assert.equal(m.photoUrl, m.photoCandidates[0]);
  assert.ok(m.photoCandidates.every((u) => !u.startsWith('/photos/')));
  // B789 now resolves to the exact FR24 787-9 hull, which has TEXCOORD_0.
  assert.equal(m.photoNoUv, false);
});

test('演示机队不按合成 hex 请求真实机体照片', () => {
  const m = flightDetailModel({ ...base, sourceMode: 'demo' });
  assert.deepEqual(m.photoCandidates, []);
  assert.equal(m.photoUrl, null);
});

test('飞机照片 URL 只取 hex，不含家族/航司等本地路径片段', () => {
  const m = flightDetailModel({
    ...base,
    typeCode: 'A320',
    callsign: 'CES123',
  });
  assert.deepEqual(m.photoCandidates, [
    'https://api.planespotters.net/pub/photos/hex/780ab1',
  ]);
  assert.equal(m.photoNoUv, false);
});

test('R8 全口径字段：单位换算/缺失 null/航段 IATA+ICAO+中文', () => {
  const m = flightDetailModel(base);
  assert.equal(m.altitudeFt, 32808);
  assert.equal(m.speedKmh, 900);
  assert.equal(m.flightNo, 'CCA123');
  assert.equal(m.originDetail.iata, 'PEK');
  assert.equal(m.originDetail.icao, 'ZBAA');
  assert.equal(m.originDetail.nameZh, '北京首都');
  assert.equal(m.destinationDetail.nameZh, '上海虹桥');
  assert.equal(m.originDetail.sched, null);
  assert.equal(m.ageYears, null);
  assert.equal(m.source, 'opensky');
  assert.equal(m.updatedMs, 1700000000000);
  const empty = flightDetailModel({ icao24: 'abc123' });
  assert.equal(empty.latitude, null);
  assert.equal(empty.ageYears, null);
  assert.equal(empty.originDetail.nameZh, null);
  assert.equal(detailText(empty.latitude), '—');
});

test('R8 剖面序列：高度直读、速度球面推导、坏点跳过、少于2点 null', () => {
  const rows = [
    [1000, 39.9, 116.4, 1000, 0, 0],
    [1060, 39.95, 116.4, 2000, 0, 0],
    [1120, 40.0, 116.4, 3000, 0, 0],
  ];
  const s = profileFromRows(rows);
  assert.equal(s.length, 3);
  assert.equal(s[0].altM, 1000);
  assert.equal(s[0].speedKmh, null);
  assert.ok(s[1].speedKmh > 200 && s[1].speedKmh < 400);
  assert.equal(profileFromRows([rows[0]]), null);
  assert.equal(profileFromRows(null), null);
  const bad = profileFromRows([
    [1000, 39.9, 116.4, 1000, 0, 0],
    [1060, NaN, 116.4, 2000, 0, 0],
    [1120, 40.0, 116.4, 3000, 0, 0],
  ]);
  assert.ok(bad.every((p) => Number.isFinite(p.tMs)));
  assert.ok(Math.abs(haversineM(39.9, 116.4, 40.0, 116.4) - 11119) < 200);
});

test('R8 本地轨迹为空时，仅上图飞常准经纬度且不生成剖面', async () => {
  const viewer = {
    entities: { add: (entity) => entity, remove: () => {} },
  };
  const fetchImpl = async (url) => ({
    ok: true,
    json: async () =>
      url.includes('/api/variflight/track')
        ? {
            ok: true,
            data: {
              lines: [
                { lat: 39.9, lon: 116.3 },
                { lat: 40.0, lon: 117.1 },
              ],
            },
          }
        : { path: [] },
  });
  const track = createHistoryTrack(viewer, {
    fetchImpl,
    toPosition: (lon, lat) => ({ lon, lat }),
  });
  const res = await track.load('780ab1', 24, {
    callsign: 'CCA123',
    dep: 'PEK',
    arr: 'SHA',
    lat: 39.9,
    lon: 116.4,
  });
  assert.equal(res.ok, true);
  assert.equal(res.source, 'variflight');
  assert.equal(track.series('780ab1', 24), null);
  track.dispose();
});

test('R8 飞常准降级响应不得伪装成空航迹', async () => {
  const viewer = {
    entities: { add: (entity) => entity, remove: () => {} },
  };
  const fetchImpl = async (url) => ({
    ok: true,
    json: async () =>
      url.includes('/api/variflight/track')
        ? { ok: false, degraded: true, reason: 'upstream-error' }
        : { path: [] },
  });
  const track = createHistoryTrack(viewer, {
    fetchImpl,
    toPosition: (lon, lat) => ({ lon, lat }),
  });
  const res = await track.load('780ab1', 24, { callsign: 'CCA123' });
  assert.deepEqual(res, { ok: false, reason: 'upstream-error' });
  track.dispose();
});

test('R8 机场中文名：IATA/ICAO 双入口，未收录 null', () => {
  assert.equal(airportNameZh('PEK'), '北京首都');
  assert.equal(airportNameZh('ZBAA'), '北京首都');
  assert.equal(airportNameZh('LHR'), '伦敦希思罗');
  assert.equal(airportNameZh('EGLL'), '伦敦希思罗');
  assert.equal(airportNameZh('ZZZZ'), null);
  assert.equal(airportNameZh(''), null);
});

test('R8 seedRows: verify-only 剖面种子写入 LRU，series 可读、不发请求', () => {
  const removed = [];
  const viewer = {
    entities: { add: () => ({}), remove: (e) => removed.push(e) },
  };
  const track = createHistoryTrack(viewer, {
    fetchImpl: () => {
      throw new Error('seedRows must not fetch');
    },
    toPosition: () => 'pos',
  });
  const rows = [
    [1000, 39.9, 116.3, 9000, 220, 0],
    [1200, 39.95, 116.7, 10000, 240, 0],
    [1400, 40.0, 117.1, 10500, 250, 0],
  ];
  const seeded = track.seedRows('780ab1', rows, 24);
  assert.equal(seeded.ok, true);
  assert.equal(track.size(), 1);
  assert.equal(removed.length, 0);
  assert.deepEqual(track.seedRows('bad', rows, 24), {
    ok: false,
    reason: 'bad-seed',
  });
  const profile = track.series('780AB1', 24);
  assert.ok(Array.isArray(profile));
  assert.equal(profile.length, 3);
  assert.equal(profile[0].altM, 9000);
  assert.ok(profile[1].speedKmh > 0);
  track.dispose();
});
