import test from 'node:test';
import assert from 'node:assert/strict';
import {
  projectAirportBoard,
  projectCabin,
  projectRotation,
  projectTrack,
} from '../server/providers/aircraft/variflight-project.js';

test('大屏投影复制真实字段，缺失字段保留 null，不补默认值', () => {
  const row = projectAirportBoard([
    {
      flightNumber: 'CES2501',
      departure: 'Shanghai Pudong',
      arrival: 'Beijing Capital',
      flightStatus: 'LAND',
      departureCode: 'PVG',
      arrivalCode: 'PEK',
      depTerminal: 'T2',
      arrTerminal: 'T3',
      depPlanHour: '08:30',
      depActHour: '08:36',
      arrPlanHour: '10:55',
      arrActHour: '11:02',
      airlineCode: 'MU',
    },
  ])[0];

  assert.deepEqual(row, {
    flightNumber: 'CES2501',
    departure: 'Shanghai Pudong',
    arrival: 'Beijing Capital',
    status: 'LAND',
    departureCode: 'PVG',
    arrivalCode: 'PEK',
    depTerminal: 'T2',
    arrTerminal: 'T3',
    depDate: null,
    arrDate: null,
    depPlanHour: '08:30',
    depActHour: '08:36',
    arrPlanHour: '10:55',
    arrActHour: '11:02',
    airlineCode: 'MU',
    arrEstHour: null,
    depEstHour: null,
  });
});

test('接受 flights/list/rows/data 包装，丢弃非对象行', () => {
  const rows = projectAirportBoard({
    list: [
      { flightNumber: 'CA1234', departureCode: 'PEK', arrivalCode: 'SHA' },
      null,
      'bad',
      42,
    ],
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].flightNumber, 'CA1234');
});

test('航迹投影保留轨迹点与航路特情数组，不做单位换算', () => {
  const track = projectTrack({
    lines: [{ lat: 31.1, lon: 121.3, height: 32000, speed: 480, vspeed: 0 }],
    flight_flow: [{ name: 'ABJ' }],
    ignored: true,
  });
  assert.deepEqual(track, {
    lines: [{ lat: 31.1, lon: 121.3, height: 32000, speed: 480, vspeed: 0 }],
    flightFlow: [{ name: 'ABJ' }],
    status: null,
    landedAt: null,
    unitStatus: 'unconfirmed',
  });
});

test('前序链投影复制评估/完整度码与航班数组，不翻译状态结论', () => {
  const rotation = projectRotation({
    currentFlight: 'MU5101',
    aircraftNumber: 'B-1234',
    impactAssessment: 'high',
    dataCompleteness: 'full',
    aircraftFlights: [{ flightNumber: 'MU5101' }],
    predecessorFlights: [{ flightNumber: 'MU5100' }],
    ignored: true,
  });
  assert.deepEqual(rotation, {
    currentFlight: 'MU5101',
    aircraftNumber: 'B-1234',
    impact: 'high',
    completeness: 'full',
    aircraftFlights: [{ flightNumber: 'MU5101' }],
    predecessorFlights: [{ flightNumber: 'MU5100' }],
  });
});

test('前序链兼容 fnum/depCode/arrCode 别名，不覆盖已有字段', () => {
  const rotation = projectRotation({
    predecessorFlights: [
      { fnum: 'MU5100', depCode: 'PEK', arrCode: 'SHA' },
      { flightNumber: 'MU5102', departureCode: 'CAN', arrivalCode: 'SZX' },
    ],
    aircraftFlights: ['MU5101'],
  });
  assert.deepEqual(rotation.predecessorFlights, [
    {
      fnum: 'MU5100',
      depCode: 'PEK',
      arrCode: 'SHA',
      flightNumber: 'MU5100',
      departureCode: 'PEK',
      arrivalCode: 'SHA',
    },
    {
      flightNumber: 'MU5102',
      departureCode: 'CAN',
      arrivalCode: 'SZX',
    },
  ]);
  assert.deepEqual(rotation.aircraftFlights, [{ flightNumber: 'MU5101' }]);
});

test('舱内投影保留 wifi/meal/分数原始值，空字段不补 0 或否', () => {
  const cabin = projectCabin({
    flightService: '经济舱',
    wifi: -1,
    meal: 0,
    aircraftType: 'A330-300',
    aircraftAge: null,
    comfortScore: null,
    seatInfo: { rows: 32 },
    arrivalRemoteStandRate: 0.82,
    serviceDataCompleteness: 'full',
  });
  assert.deepEqual(cabin, {
    flightService: '经济舱',
    wifi: -1,
    meal: 0,
    aircraftType: 'A330-300',
    aircraftAge: null,
    comfortScore: null,
    seatInfo: { rows: 32 },
    arrivalRemoteStandRate: 0.82,
    completeness: 'full',
  });
});

test('对象形态的上游字段投影为可读字符串，不透出 [object Object]', () => {
  const rotation = projectRotation({
    currentFlight: {
      fnum: 'CA1215',
      departureCode: 'PEK',
      arrivalCode: 'SHA',
      flightStatus: 'flying',
    },
    dataCompleteness: {
      flightData: true,
      flightService: false,
      comfort: true,
    },
  });
  assert.equal(rotation.currentFlight, 'CA1215 · PEK→SHA · flying');
  assert.equal(rotation.completeness, 'missing: flightService');

  const cabin = projectCabin({
    flightService: [
      { blueTag: { classifyName: '餐食' } },
      { fnum: 'CA1215' },
      { blueTag: { classifyName: '餐食' } },
    ],
    seatInfo: '321',
    serviceDataCompleteness: { complete: false },
  });
  assert.equal(cabin.flightService, '餐食 · CA1215');
  assert.equal(cabin.seatInfo, '321');
  assert.equal(cabin.completeness, 'partial');
});

test('空响应或未知包装返回空数组，供负缓存复用', () => {
  assert.deepEqual(projectAirportBoard(null), []);
  assert.deepEqual(projectAirportBoard({}), []);
  assert.deepEqual(projectAirportBoard({ flights: [] }), []);
  assert.deepEqual(projectTrack(null), {
    lines: [],
    flightFlow: [],
    status: null,
    landedAt: null,
    unitStatus: 'unconfirmed',
  });
  assert.deepEqual(projectRotation(null), {
    currentFlight: null,
    aircraftNumber: null,
    impact: null,
    completeness: null,
    aircraftFlights: [],
    predecessorFlights: [],
  });
  assert.deepEqual(projectCabin(null), {
    flightService: null,
    wifi: null,
    meal: null,
    aircraftType: null,
    aircraftAge: null,
    comfortScore: null,
    seatInfo: null,
    arrivalRemoteStandRate: null,
    completeness: null,
  });
});
