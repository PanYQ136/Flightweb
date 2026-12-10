/**
 * AirLabs / AviationStack route fallback contract.
 *
 * The keys stay in Tiana; these tests cover only the local projection, the
 * authenticated proxy client, its cache/negative behavior, and the existing
 * detail-card schedule pass-through.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  projectFlightInfo,
  callsignAliases,
  createFlightInfoLookup,
} from '../server/providers/aircraft/flightInfo.js';
import { flightDetailModel } from '../src/data/flightDetailModel.js';

const airlabs = {
  found: true,
  source: 'airlabs',
  airlineName: 'China Eastern Airlines',
  flightIcao: 'CES2501',
  flightIata: 'MU2501',
  airlineIcao: 'CES',
  airlineIata: 'MU',
  status: 'landed',
  origin: {
    iata: 'WUH',
    icao: 'ZHHH',
    sched: '2026-12-10 08:30',
    estimated: '2026-12-10 08:23',
    actual: '2026-12-10 08:23',
    terminal: '3',
  },
  destination: {
    iata: 'SHA',
    icao: 'ZSSS',
    sched: '2026-12-10 10:05',
    estimated: '2026-12-10 09:54',
    actual: '2026-12-10 09:54',
    terminal: '2',
  },
  updatedAt: '2026-12-10T02:15:21Z',
};

test('flightInfo 投影保留 AirLabs 航段与计划/实际/预计时刻', () => {
  const route = projectFlightInfo(airlabs, 'CES2501');
  assert.ok(route);
  assert.equal(route.source, 'airlabs');
  assert.equal(route.airline, 'China Eastern Airlines');
  assert.equal(route.origin.code, 'WUH');
  assert.equal(route.origin.iata, 'WUH');
  assert.equal(route.origin.icao, 'ZHHH');
  assert.equal(route.origin.sched, '2026-12-10 08:30');
  assert.equal(route.origin.actual, '2026-12-10 08:23');
  assert.equal(route.destination.estimated, '2026-12-10 09:54');
  assert.equal(route.status, 'landed');
  assert.equal(route.ttlMs, 5 * 60_000);
});

test('flightInfo 投影拒绝未命中/单端航段，不编造路线', () => {
  assert.equal(projectFlightInfo({ found: false }, 'CES2501'), null);
  assert.equal(
    projectFlightInfo(
      { found: true, origin: { iata: 'WUH' }, destination: {} },
      'CES2501',
    ),
    null,
  );
});

test('callsignAliases 只按本地航司表生成 IATA 查询别名', () => {
  assert.deepEqual(callsignAliases('CES2501'), { iata: 'MU2501' });
  assert.deepEqual(callsignAliases('ZZZZ99'), { iata: null });
});

test('flightDetailModel 透传航段时刻，未知仍为 null', () => {
  const route = projectFlightInfo(airlabs, 'CES2501');
  const model = flightDetailModel({
    icao24: '780ab1',
    callsign: 'CES2501',
    route,
  });
  assert.ok(model);
  assert.equal(model.originDetail.sched, '2026-12-10 08:30');
  assert.equal(model.originDetail.actual, '2026-12-10 08:23');
  assert.equal(model.destinationDetail.estimated, '2026-12-10 09:54');

  const missing = flightDetailModel({
    icao24: '780ab2',
    callsign: 'CES2502',
    route: {
      origin: { code: 'WUH', iata: 'WUH', icao: 'ZHHH' },
      destination: { code: 'SHA', iata: 'SHA', icao: 'ZSSS' },
    },
  });
  assert.equal(missing.originDetail.sched, null);
  assert.equal(missing.destinationDetail.actual, null);
});

test('flightInfo 未配置代理时零请求直接跳过', async () => {
  let calls = 0;
  const lookup = createFlightInfoLookup({
    proxyUrl: '',
    authToken: '',
    proxyToken: '',
    fetchImpl: async () => {
      calls += 1;
      throw new Error('must not fetch');
    },
  });
  assert.equal(lookup.enabled, false);
  assert.deepEqual(await lookup.lookup('CES2501'), {
    data: null,
    networkFailed: false,
  });
  assert.equal(calls, 0);
});

test('flightInfo 代理带鉴权、IATA 别名并缓存命中', async () => {
  const calls = [];
  const lookup = createFlightInfoLookup({
    proxyUrl: 'https://example.test/flightdata',
    authToken: 'instance-token',
    proxyToken: 'gate-token',
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      return new globalThis.Response(JSON.stringify(airlabs), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  assert.equal(lookup.enabled, true);
  const first = await lookup.lookup('CES2501');
  assert.equal(first.networkFailed, false);
  assert.equal(first.data.origin.iata, 'WUH');
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/flightdata\/lookup\?/);
  assert.match(calls[0].url, /icao=CES2501/);
  assert.match(calls[0].url, /iata=MU2501/);
  assert.equal(calls[0].init.headers.Authorization, 'Bearer instance-token');
  assert.equal(calls[0].init.headers['X-FlightWeb-Token'], 'gate-token');

  const second = await lookup.lookup('CES2501');
  assert.equal(second.data.origin.iata, 'WUH');
  assert.equal(calls.length, 1, 'positive cache should avoid a second request');
});

test('flightInfo 网络失败标记 networkFailed，不写 404 负缓存', async () => {
  let calls = 0;
  const lookup = createFlightInfoLookup({
    proxyUrl: 'https://example.test/flightdata',
    authToken: 'a',
    proxyToken: 'b',
    fetchImpl: async () => {
      calls += 1;
      throw new Error('offline');
    },
  });
  assert.deepEqual(await lookup.lookup('CES2501'), {
    data: null,
    networkFailed: true,
  });
  await lookup.lookup('CES2501');
  assert.equal(calls, 2);
});
