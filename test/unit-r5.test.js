import test from 'node:test';
import assert from 'node:assert/strict';
import {
  flightDetailModel,
  detailText,
  DETAIL_PLACEHOLDER,
  flightPhase,
  routeProgress,
} from '../src/data/flightDetailModel.js';

/* R5-1 字段映射：单位换算与航司/logo/photo 口径。 */
test('R5 detail model maps kinematics and airline identity', () => {
  const m = flightDetailModel({
    icao24: '780AB1',
    callsign: 'CCA981',
    registration: 'B-2035',
    typeCode: 'B77W',
    altitudeM: 10000,
    velocityMps: 250,
    verticalRateMps: -5,
    track: 87.4,
    squawk: '2345',
    origin: 'ZBAA',
    destination: 'ZSPD',
  });
  assert.equal(m.icao24, '780ab1');
  assert.equal(m.altitudeFt, 32808);
  assert.equal(m.speedKt, 486);
  assert.equal(m.verticalRateMps, -5);
  assert.equal(m.airlineIcao, 'CCA');
  assert.equal(m.logoUrl, '/assets/logos/CCA.png');
  assert.equal(
    m.photoUrl,
    'https://api.planespotters.net/pub/photos/hex/780ab1',
  );
  assert.equal(m.origin, 'ZBAA');
  assert.equal(m.destination, 'ZSPD');
  assert.equal(m.coast, false);
});

test('R5 airlineIcao never adopts a display name', () => {
  const m = flightDetailModel({
    icao24: 'abc123',
    callsign: 'ZZZ123',
    airline: 'Some Display Name',
  });
  assert.equal(m.airlineIcao, 'ZZZ');
  assert.equal(m.airlineName, 'Some Display Name');
  assert.equal(m.logoUrl, null);
});

test('R5 QXE callsign resolves Horizon Air and its asset key', () => {
  const m = flightDetailModel({
    icao24: 'abc124',
    callsign: 'QXE123',
    typeCode: 'CRJ7',
  });
  assert.equal(m.airlineIcao, 'QXE');
  assert.equal(m.airlineName, 'Horizon Air');
  assert.equal(m.logoUrl, '/assets/logos/QXE.png');
});

/* R5-2 缺失降级：null/空串 → 占位符，不得编造。 */
test('R5 missing fields fall back to the placeholder', () => {
  const m = flightDetailModel({ icao24: 'abc123', callsign: '  ' });
  assert.equal(m.callsign, null);
  assert.equal(m.registration, null);
  assert.equal(m.origin, null);
  assert.equal(m.destination, null);
  assert.equal(m.squawk, null);
  assert.equal(m.altitudeFt, null);
  assert.equal(m.speedKt, null);
  assert.equal(m.logoUrl, null);
  assert.equal(detailText(m.origin), DETAIL_PLACEHOLDER);
  assert.equal(detailText(null), '—');
  assert.equal(detailText('ZBAA'), 'ZBAA');
  assert.equal(flightDetailModel(null), null);
});

/* R5-3 coast 标记：stale → coast=true（UI 灰化 + STALE）。 */
test('R5 coast flag mirrors the stale descriptor', () => {
  assert.equal(flightDetailModel({ icao24: 'a', stale: true }).coast, true);
  assert.equal(flightDetailModel({ icao24: 'a', stale: false }).coast, false);
  assert.equal(flightDetailModel({ icao24: 'a' }).coast, false);
});

/* R5-4 详情卡状态与进度：只用已上报字段，不编造计划时刻。 */
test('R5 flight phase and great-circle route progress', () => {
  assert.equal(flightPhase({ onGround: true }), 'ground');
  assert.equal(flightPhase({ altitudeM: 3000, verticalRateMps: 4 }), 'climb');
  assert.equal(
    flightPhase({ altitudeM: 3000, verticalRateMps: -4 }),
    'descent',
  );
  assert.equal(
    flightPhase({ altitudeM: 300, verticalRateMps: -30 }),
    'approach',
  );
  assert.equal(flightPhase({ altitudeM: 9000, verticalRateMps: 0 }), 'cruise');

  const m = {
    originDetail: { open: { lat: 31.1443, lon: 121.8083 } },
    destinationDetail: { open: { lat: 39.5098, lon: 116.4105 } },
    latitude: 32.0,
    longitude: 120.0,
    speedKmh: 900,
    onGround: false,
    coast: false,
  };
  const p = routeProgress(m, 1_700_000_000_000);
  assert.ok(p);
  assert.ok(p.percent > 0 && p.percent < 100);
  assert.ok(p.totalKm > 1);
  assert.ok(p.remainingKm >= 0);
  assert.ok(p.etaMs > 1_700_000_000_000);
  assert.equal(
    routeProgress({ ...m, onGround: true }, 1_700_000_000_000).etaMs,
    null,
  );
  assert.equal(
    routeProgress({ ...m, coast: true }, 1_700_000_000_000).etaMs,
    null,
  );
  assert.equal(
    routeProgress({ ...m, destinationDetail: null }, 1_700_000_000_000),
    null,
  );

  // 偏离大圆超过 300 km：不拿“飞过头”冒充 100%，只给直距。
  const far = routeProgress(
    { ...m, latitude: 22.3, longitude: 114.2 },
    1_700_000_000_000,
  );
  assert.equal(far.offRoute, true);
  assert.equal(far.etaMs, null);
  assert.ok(far.remainingKm > 500);
});
