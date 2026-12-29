/**
 * 姿态 / 演示场景 / 机队模型插值单测（2026-12-29 自 test/unit.test.js 按职责拆出）。
 *
 * 覆盖：demo 航迹历史、姿态平滑与限幅、演示机动与极端场景、机队逐帧插值、
 * 航迹末段切向、灯光族/轴向。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { modelHeadingOffsetDeg } from '../src/layers/flights/policy.js';
import * as Cesium from 'cesium';
import { buildTrailBody } from '../src/render/trailPath.js';
import {
  familyFromModelUrl,
  toModelSpace as toLightModelSpace,
} from '../src/layers/flights/aircraftLightRig.js';
import {
  attitudeLimits,
  sampleHistoryAttitude,
  smoothAttitude,
  stepAttitude,
  targetAttitude,
} from '../src/domain/attitude.js';
import {
  evaluateModelSample,
  rollModelSample,
  stepVisibleFleetModels,
} from '../src/domain/modelInterpolation.js';
import {
  ATTITUDE_ROUTES,
  orbitPoint,
  orbitTrack,
} from '../src/sources/demo/routes.js';
import { ATTITUDE_MANEUVERS } from '../src/sources/demo/attitudeManeuvers.js';
import {
  createDemoFleet,
  demoSnapshot,
  demoTrackHistory,
} from '../src/sources/demo/fleet.js';
import {
  EXTREME_ROUTES,
  scenarioPathLengthKm,
  scenarioReferenceUrls,
  scenarioSample,
  scenarioTrackAt,
} from '../src/sources/demo/extremeScenarios.js';

test('demo track history: whole current lap at 15 s, behind the display clock', () => {
  const startedAt = Date.UTC(2026, 10, 30, 0, 0, 0);
  const now = startedAt + 20 * 60 * 1000;
  const fleet = createDemoFleet({ count: 1000 });
  const aircraft = fleet.find(
    (item) =>
      !item.ground &&
      item.landingRank === null &&
      !item.route.kind &&
      item.progress0 > 0.2,
  );
  assert.ok(aircraft, 'need a normal airborne demo aircraft');
  const rows = demoTrackHistory(fleet, aircraft.hex, {
    nowMs: now,
    startedAtMs: startedAt,
  });
  const endSec = (now - startedAt) / 1000 - 31;
  const currentLap = Math.floor(
    aircraft.progress0 + endSec / aircraft.durationSec + 1e-9,
  );
  const startSec = (currentLap - aircraft.progress0) * aircraft.durationSec;
  assert.ok(rows.length > 100, 'whole lap, not a 10-minute slice');
  assert.equal(rows[0][0], (startedAt + startSec * 1000) / 1000);
  assert.equal(rows.at(-1)[0], (now - 31_000) / 1000);
  assert.ok(rows.every((row) => row[5] === false && row[3] > 0));

  let maxSegmentKm = 0;
  for (let i = 1; i < rows.length; i += 1) {
    const dt = rows[i][0] - rows[i - 1][0];
    assert.ok(dt > 0 && dt <= 15.5, `15 s spacing, got ${dt}`);
    const [, lat1, lon1] = rows[i - 1];
    const [, lat2, lon2] = rows[i];
    const phi1 = (lat1 * Math.PI) / 180;
    const phi2 = (lat2 * Math.PI) / 180;
    const dPhi = phi2 - phi1;
    const dLambda = ((lon2 - lon1) * Math.PI) / 180;
    const h =
      Math.sin(dPhi / 2) ** 2 +
      Math.cos(phi1) * Math.cos(phi2) * Math.sin(dLambda / 2) ** 2;
    maxSegmentKm = Math.max(maxSegmentKm, 2 * 6371 * Math.asin(Math.sqrt(h)));
  }
  assert.ok(
    maxSegmentKm < 5,
    `15 s segments stay under 5 km, got ${maxSegmentKm}`,
  );
});

test('demo track history: still populated before the 31 s lag warms up', () => {
  const startedAt = Date.UTC(2026, 10, 30, 0, 0, 0);
  const now = startedAt + 14 * 1000; // 页面刚开 14 s，跟踪层还在 30 s 预热
  const fleet = createDemoFleet({ count: 1000 });
  const aircraft = fleet.find(
    (item) =>
      !item.ground &&
      item.landingRank === null &&
      !item.route.kind &&
      item.progress0 > 0.2,
  );
  assert.ok(aircraft, 'need a normal airborne demo aircraft');
  const rows = demoTrackHistory(fleet, aircraft.hex, {
    nowMs: now,
    startedAtMs: startedAt,
  });
  assert.ok(rows.length > 100, 'whole lap even before display lag');
  assert.equal(rows.at(-1)[0], (now - 13_000) / 1000, 'end 1 s behind now');
  assert.ok(
    rows.every((row) => row[5] === false && row[3] > 0),
    'airborne rows only',
  );
});

test('demo getTrack: offline backfill feeds a continuous trail', async () => {
  const { createDemoFlightSource } =
    await import('../src/sources/demo/index.js');
  let clock = Date.UTC(2026, 10, 30, 0, 0, 0);
  const src = createDemoFlightSource({ now: () => clock, count: 400 });
  clock += 30 * 60 * 1000;
  const snapshot = await src.getSnapshot();
  const airborne = snapshot.records.filter((record) => !record.onGround);
  assert.ok(airborne.length > 0);
  let track = null;
  for (const record of airborne.slice(0, 12)) {
    const candidate = await src.getTrack(record.id);
    if (candidate.records.length > 2) {
      track = candidate;
      break;
    }
  }
  assert.ok(track, 'at least one airborne demo track');
  assert.ok(track.records.length > 100, 'whole current lap, not 10 minutes');
  assert.ok(
    track.records.every(
      (point, index) =>
        index === 0 ||
        point.observedAtMs - track.records[index - 1].observedAtMs <= 15_500,
    ),
    '15 s spacing after normalization (last gap can be shorter)',
  );
});

test('attitude: pitch follows vertical rate, ground stays level', () => {
  const climb = targetAttitude({
    onGround: false,
    velocity: 130,
    verticalRate: 15.24,
    turnRateDps: 0,
    klass: 'airliner',
  });
  assert.ok(climb.pitchDeg > 6.5 && climb.pitchDeg < 7, 'climb nose up');
  assert.equal(climb.rollDeg, 0);

  const descent = targetAttitude({
    onGround: false,
    velocity: 130,
    verticalRate: -15.24,
    turnRateDps: 0,
    klass: 'airliner',
  });
  assert.ok(
    descent.pitchDeg < -6.5 && descent.pitchDeg > -7,
    'descent nose down',
  );

  assert.deepEqual(
    targetAttitude({
      onGround: true,
      velocity: 20,
      verticalRate: 5,
      turnRateDps: 3,
      klass: 'airliner',
    }),
    { pitchDeg: 0, rollDeg: 0 },
  );
  assert.deepEqual(targetAttitude(null), { pitchDeg: 0, rollDeg: 0 });
});

test('attitude: bank comes from turnRateDps and is capped by class', () => {
  const heavy = targetAttitude({
    onGround: false,
    velocity: 130,
    verticalRate: 0,
    turnRateDps: 3,
    klass: 'airliner',
  });
  assert.equal(heavy.rollDeg, 15, 'airliner bank cap');

  const light = targetAttitude({
    onGround: false,
    velocity: 130,
    verticalRate: 0,
    turnRateDps: 3,
    klass: 'light',
  });
  assert.equal(light.rollDeg, 30, 'light aircraft bank cap');

  const left = targetAttitude({
    onGround: false,
    velocity: 130,
    verticalRate: 0,
    turnRateDps: -3,
    klass: 'light',
  });
  assert.equal(left.rollDeg, -30, 'negative turn banks left');

  assert.equal(
    targetAttitude({
      onGround: false,
      velocity: 130,
      verticalRate: 0,
      turnRateDps: 0.2,
      klass: 'airliner',
    }).rollDeg,
    0,
    'sub-deadband transponder jitter does not bank',
  );
});

test('attitude: smoothing converges without per-frame track differencing', () => {
  const target = { pitchDeg: 10, rollDeg: 20 };
  const mid = smoothAttitude({ pitchDeg: 0, rollDeg: 0 }, target, 0.7);
  assert.ok(Math.abs(mid.pitchDeg - 6.32) < 0.05);
  assert.ok(Math.abs(mid.rollDeg - 12.64) < 0.05);

  assert.deepEqual(
    smoothAttitude({ pitchDeg: 5, rollDeg: 5 }, target, 0),
    target,
  );

  const settled = smoothAttitude({ pitchDeg: 0, rollDeg: 0 }, target, 3);
  assert.ok(settled.pitchDeg > 9.8 && settled.rollDeg > 19.6);
});

test('attitude: history interpolation removes the poll-interval step', () => {
  const history = [
    { epochMs: 0, velocity: 100, track: 0, verticalRate: 0 },
    { epochMs: 30_000, velocity: 100, track: 30, verticalRate: 15 },
    { epochMs: 60_000, velocity: 100, track: 60, verticalRate: 15 },
  ];
  const meta = {
    onGround: false,
    klass: 'light',
    velocity: 100,
    verticalRate: 15,
    turnRateDps: 0,
  };

  const climb = sampleHistoryAttitude(history, 15_000, meta);
  assert.ok(climb.pitchDeg > 4.2 && climb.pitchDeg < 4.4, 'halfway pitch');
  assert.ok(climb.rollDeg > 9.9 && climb.rollDeg < 10.3, 'local turn bank');

  const cruise = sampleHistoryAttitude(history, 45_000, meta);
  assert.ok(cruise.pitchDeg > 8.4 && cruise.pitchDeg < 8.7, 'halfway climb');
  assert.ok(cruise.rollDeg > 9.9 && cruise.rollDeg < 10.3, 'bank holds');

  assert.deepEqual(
    sampleHistoryAttitude([], 15_000, meta),
    targetAttitude(meta),
    'without a bracket the legacy target is the fallback',
  );
});

test('attitude: follow step honors pitch and roll slew limits', () => {
  const pose = stepAttitude(
    { pitchDeg: 0, rollDeg: 0 },
    { pitchDeg: 10, rollDeg: 20 },
    0.1,
  );
  assert.ok(Math.abs(pose.pitchDeg - 0.3) < 1e-9, 'pitch capped at 3 deg/s');
  assert.ok(Math.abs(pose.rollDeg - 0.6) < 1e-9, 'roll capped at 6 deg/s');
});

test('model heading offset: near FSLTL split by frame, far/CSL 180, URL wins on fallback', () => {
  assert.equal(modelHeadingOffsetDeg('near'), 0);
  assert.equal(modelHeadingOffsetDeg('far'), 180);
  assert.equal(modelHeadingOffsetDeg(undefined), 180);
  assert.equal(
    modelHeadingOffsetDeg('near', '/models/fsltl/b789/b789-wide.glb'),
    0,
  );
  assert.equal(
    modelHeadingOffsetDeg('near', '/models/fsltl/b789/liveries/CSN.glb'),
    0,
  );
  assert.equal(
    modelHeadingOffsetDeg('near', '/models/fsltl/official/B788.glb'),
    270,
  );
  assert.equal(
    modelHeadingOffsetDeg('near', '/models/fsltl/baked/A359_CSZ.glb'),
    270,
  );
  assert.equal(
    modelHeadingOffsetDeg('near', '/models/fsltl/official/SF34.glb'),
    270,
  );
  assert.equal(
    modelHeadingOffsetDeg('near', '/models/liveries/a320/CCA.glb'),
    180,
  );
  assert.equal(modelHeadingOffsetDeg('far', '/models/csl/a310.glb'), 180);
});

test('trail body final tangent follows the displayed model course', () => {
  const fixes = [
    {
      timeSec: 0,
      position: Cesium.Cartesian3.fromDegrees(0, 0, 10000),
      trackDeg: 0,
      speedMps: 200,
      verticalRateMps: 0,
    },
    {
      timeSec: 10,
      position: Cesium.Cartesian3.fromDegrees(0, 0.02, 10000),
      trackDeg: 0,
      speedMps: 200,
      verticalRateMps: 0,
    },
  ];
  const lastBearing = (positions) => {
    const a = positions[positions.length - 2];
    const b = positions[positions.length - 1];
    const enu = Cesium.Transforms.eastNorthUpToFixedFrame(
      b,
      Cesium.Ellipsoid.WGS84,
      new Cesium.Matrix4(),
    );
    const inv = Cesium.Matrix4.inverseTransformation(enu, new Cesium.Matrix4());
    const pa = Cesium.Matrix4.multiplyByPointAsVector(
      inv,
      a,
      new Cesium.Cartesian3(),
    );
    const pb = Cesium.Matrix4.multiplyByPointAsVector(
      inv,
      b,
      new Cesium.Cartesian3(),
    );
    return ((Math.atan2(pb.x - pa.x, pb.y - pa.y) * 180) / Math.PI + 360) % 360;
  };
  const straight = buildTrailBody(fixes, 10, {
    maxPoints: 64,
    normalized: true,
  });
  assert.ok(lastBearing(straight.positions) < 5);
  const aligned = buildTrailBody(fixes, 10, {
    maxPoints: 64,
    normalized: true,
    endTrackDeg: 90,
  });
  const bearing = lastBearing(aligned.positions);
  assert.ok(bearing > 70 && bearing < 110, `expected ~90°, got ${bearing}`);
});

test('aircraft light family/axis: baked near URLs resolve, near/far axes stay distinct', () => {
  assert.equal(familyFromModelUrl('/models/fsltl/baked/A359_CSZ.glb'), 'a359');
  assert.equal(
    familyFromModelUrl('/models/fsltl/baked/B789_hinged.glb'),
    'b789',
  );
  assert.equal(familyFromModelUrl('/models/liveries/a320/CCA.glb'), 'a320');
  assert.equal(familyFromModelUrl('/models/a320.glb'), 'a320');
  assert.equal(familyFromModelUrl('/models/csl/b738-wide.glb'), 'b738');
  // R6/R18：CSL 的 a310 已有真实灯位族，不再落回包围球通用灯组。
  assert.equal(familyFromModelUrl('/models/csl/a310.glb'), 'a310');
  assert.equal(familyFromModelUrl('/models/csl/unknown.glb'), null);
  // 近景：+X 机头、-Y 右翼（+Y 左翼）、+Z 机顶；远景：+X 左翼、-Y 机头、+Z 机顶。
  assert.deepEqual(toLightModelSpace([10, 20, 30], true), [30, -10, 20]);
  assert.deepEqual(toLightModelSpace([10, 20, 30], false), [-10, -30, 20]);
  // CSL SF34：灯位表已是 Cesium 模型局部坐标，轴交换必须恒等。
  assert.deepEqual(toLightModelSpace([10, 20, 30], true, true), [10, 20, 30]);
});

test('attitude: demo aerobatic flag widens the airliner cap', () => {
  const pose = targetAttitude({
    onGround: false,
    velocity: 130,
    verticalRate: 60,
    turnRateDps: 6,
    klass: 'airliner',
    aerobatic: true,
  });
  assert.ok(pose.pitchDeg > 20 && pose.pitchDeg <= 28, 'steep demo pitch');
  assert.ok(pose.rollDeg > 40 && pose.rollDeg <= 50, 'steep demo bank');
  assert.deepEqual(attitudeLimits('aerobatic'), {
    pitchDeg: 28,
    rollDeg: 50,
  });
});

test('attitude: class limits keep heavy jets visually conservative', () => {
  assert.deepEqual(attitudeLimits('airliner'), { pitchDeg: 8, rollDeg: 15 });
  assert.deepEqual(attitudeLimits('widebody'), { pitchDeg: 8, rollDeg: 15 });
  assert.deepEqual(attitudeLimits('light'), { pitchDeg: 12, rollDeg: 30 });
  assert.deepEqual(attitudeLimits('unknown-class'), {
    pitchDeg: 12,
    rollDeg: 30,
  });
});

test('demo attitude probes: orbit geometry turns right/left continuously', () => {
  const center = { latitude: 31, longitude: 121 };
  const north = orbitPoint(center, 8, 0);
  assert.ok(north.latitude > 31, 'angle 0 is north of center');
  assert.ok(Math.abs(north.longitude - 121) < 0.001);

  const east = orbitPoint(center, 8, Math.PI / 2);
  assert.ok(east.longitude > 121, 'angle +90° is east of center');
  assert.ok(Math.abs(east.latitude - 31) < 0.01);

  assert.ok(Math.abs(orbitTrack(center, 8, 0, 1) - 90) < 1, 'clockwise east');
  assert.ok(Math.abs(orbitTrack(center, 8, 0, -1) - 270) < 1, 'counter west');
  assert.ok(
    Math.abs(orbitTrack(center, 8, Math.PI, 1) - 270) < 1,
    'clockwise south is west',
  );
});

test('demo attitude probes: four fixed callsigns cover climb/descend/bank sides', () => {
  assert.equal(ATTITUDE_ROUTES.length, 4);
  const fleet = createDemoFleet({ count: 8 });
  const probes = fleet.filter(
    (item) => item.route.kind === 'orbit' && item.flight.startsWith('ATT'),
  );
  assert.equal(probes.length, 4, 'one fixed probe per attitude route');
  assert.deepEqual(
    probes.map((item) => item.flight),
    ['ATT1', 'ATT2', 'ATT3', 'ATT4'],
  );
  assert.deepEqual(
    probes.map((item) => Math.sign(item.rateFpm)),
    [1, -1, 0, 0],
  );
  assert.deepEqual(
    probes.map((item) => item.route.direction),
    [1, -1, 1, -1],
  );
  for (const probe of probes) {
    assert.equal(
      probe.landingRank,
      null,
      'probes never enter landing schedule',
    );
    assert.ok(probe.durationSec > 0);
  }

  const snapshot = demoSnapshot({ now: 0, startedAt: 0, fleet });
  const rows = snapshot.ac.filter((row) => row.flight?.startsWith('ATT'));
  assert.equal(rows.length, 16, '4 orbit + 12 maneuver probes');
  const orbitRows = rows.filter((row) =>
    ['ATT1', 'ATT2', 'ATT3', 'ATT4'].includes(row.flight),
  );
  assert.ok(orbitRows.every((row) => row.alt_baro === 16000));
  assert.ok(orbitRows.find((row) => row.flight === 'ATT1').baro_rate > 0);
  assert.ok(orbitRows.find((row) => row.flight === 'ATT2').baro_rate < 0);
  assert.equal(orbitRows.find((row) => row.flight === 'ATT3').baro_rate, 0);
});

test('demo attitude maneuvers cover spiral, dive, chandelle and level turns', () => {
  assert.equal(ATTITUDE_MANEUVERS.length, 12);
  assert.deepEqual(
    ATTITUDE_MANEUVERS.map((route) => route.flight),
    Array.from({ length: 12 }, (_, i) => `ATT${i + 5}`),
  );
  assert.ok(ATTITUDE_MANEUVERS.every((route) => route.kind === 'maneuver'));
  assert.ok(ATTITUDE_MANEUVERS.every((route) => route.durationSec > 0));
  assert.ok(
    ATTITUDE_MANEUVERS.every((route) => route.waypoints.length >= 48),
    'maneuvers need dense waypoints for smooth track',
  );

  const ranges = ATTITUDE_MANEUVERS.map((route) => {
    const alts = route.waypoints.map((point) => point.altFt);
    return Math.max(...alts) - Math.min(...alts);
  });
  assert.ok(
    ranges.filter((span) => span > 3000).length >= 6,
    'at least six maneuvers change altitude substantially',
  );
  assert.ok(
    ranges.filter((span) => span === 0).length >= 2,
    'level maneuvers keep altitude',
  );

  const fleet = createDemoFleet({ count: 8 });
  const probes = fleet.filter((item) => item.route.maneuver === true);
  assert.equal(probes.length, 12);
  assert.ok(probes.every((item) => item.landingRank === null));
  assert.ok(probes.every((item) => item.durationSec > 0));
  assert.ok(
    fleet
      .filter(
        (item) =>
          !item.flight.startsWith('ATT') && !item.flight.startsWith('XTR'),
      )
      .every(
        (item) =>
          item.route.kind !== 'maneuver' && item.route.kind !== 'waypoints',
      ),
    'ordinary fleet must not fly maneuver or extreme routes',
  );
});

test('extreme scenarios expose six waypoint routes and fixed probes', () => {
  assert.equal(EXTREME_ROUTES.length, 6);
  assert.ok(EXTREME_ROUTES.every((route) => route.kind === 'waypoints'));
  assert.ok(EXTREME_ROUTES.every((route) => route.durationSec > 0));
  assert.ok(EXTREME_ROUTES.every((route) => route.waypoints.length >= 5));
  assert.ok(
    EXTREME_ROUTES.every((route) => scenarioPathLengthKm(route) > 10),
    'synthetic routes must have a meaningful path',
  );
  assert.ok(scenarioReferenceUrls().length >= 5);

  for (const route of EXTREME_ROUTES) {
    for (const t of [0, 0.25, 0.5, 0.75, 1]) {
      const sample = scenarioSample(route, t);
      assert.ok(Number.isFinite(sample.latitude));
      assert.ok(Number.isFinite(sample.longitude));
      assert.ok(Number.isFinite(sample.altFt));
      assert.ok(Number.isFinite(sample.speedKts));
      assert.ok(Number.isFinite(sample.rateFpm));
      assert.ok(Number.isFinite(sample.progress));
      const track = scenarioTrackAt(route, t);
      assert.ok(track >= 0 && track < 360);
    }
  }

  const fleet = createDemoFleet({ count: 8 });
  const probes = fleet.filter((item) => item.route.kind === 'waypoints');
  assert.equal(probes.length, 6);
  assert.deepEqual(
    probes.map((item) => item.flight),
    ['XTR1', 'XTR2', 'XTR3', 'XTR4', 'XTR5', 'XTR6'],
  );
  assert.ok(probes.every((item) => item.landingRank === null));
  assert.ok(probes.every((item) => item.emergency === true));
  assert.ok(
    fleet
      .filter((item) => !probes.includes(item))
      .every((item) => item.route.kind !== 'waypoints'),
    'ordinary demo fleet must not be assigned extreme waypoint routes',
  );

  const snapshot = demoSnapshot({ now: 0, startedAt: 0, fleet });
  const rows = snapshot.ac.filter((row) => row.flight?.startsWith('XTR'));
  assert.equal(rows.length, 6);
  assert.ok(rows.every((row) => row.emergency === 'general'));
  assert.ok(rows.every((row) => typeof row.phase === 'string'));
  assert.ok(rows.every((row) => typeof row.event === 'string'));
});

test('fleet model per-frame interpolation: t=0/0.5/1 and shortest-arc heading', () => {
  const cloneVec = (v, out = { x: 0, y: 0, z: 0 }) => {
    out.x = v.x;
    out.y = v.y;
    out.z = v.z;
    return out;
  };
  const s = rollModelSample(
    null,
    1000,
    80,
    { x: 0, y: 0, z: 0 },
    350,
    0,
    0,
    cloneVec,
  );
  rollModelSample(s, 1000, 80, { x: 100, y: 200, z: 40 }, 10, 4, 8, cloneVec);
  const p0 = evaluateModelSample(s, 1000);
  const pMid = evaluateModelSample(s, 1040);
  const p1 = evaluateModelSample(s, 1080);
  assert.equal(p0.position.x, 0);
  assert.equal(p0.courseDeg, 350);
  assert.equal(pMid.position.x, 50);
  assert.equal(pMid.position.y, 100);
  assert.equal(pMid.courseDeg, 0);
  assert.equal(pMid.pitchDeg, 2);
  assert.equal(pMid.rollDeg, 4);
  assert.equal(p1.position.x, 100);
  assert.equal(p1.courseDeg, 10);
});

test('fleet model tick rollover: C0 continuous across 80ms tick boundary', () => {
  const cloneVec = (v, out = { x: 0, y: 0, z: 0 }) => {
    out.x = v.x;
    out.y = v.y;
    out.z = v.z;
    return out;
  };
  const s = rollModelSample(
    null,
    1000,
    80,
    { x: 0, y: 0, z: 0 },
    0,
    0,
    0,
    cloneVec,
  );
  rollModelSample(s, 1000, 80, { x: 80, y: 0, z: 0 }, 10, 4, 8, cloneVec);
  const before = evaluateModelSample(s, 1070);
  rollModelSample(s, 1070, 80, { x: 200, y: 40, z: 0 }, 20, 6, 12, cloneVec);
  const after = evaluateModelSample(s, 1070);
  assert.ok(Math.abs(after.position.x - before.position.x) < 1e-9);
  assert.ok(Math.abs(after.courseDeg - before.courseDeg) < 1e-9);
  assert.ok(Math.abs(after.pitchDeg - before.pitchDeg) < 1e-9);
  assert.ok(Math.abs(after.rollDeg - before.rollDeg) < 1e-9);
});

test('fleet model per-frame pass: skips tracked, hidden, unready, and avoids full-fleet scan', () => {
  const cloneVec = (v, out = { x: 0, y: 0, z: 0 }) => {
    out.x = v.x;
    out.y = v.y;
    out.z = v.z;
    return out;
  };
  const s = rollModelSample(
    null,
    1000,
    80,
    { x: 1, y: 2, z: 3 },
    90,
    2,
    5,
    cloneVec,
  );
  const models = new Map([
    ['tracked', { show: true, ready: true }],
    ['hidden', { show: false, ready: true }],
    ['loading', { show: true, ready: false }],
    ['visible', { show: true, ready: true }],
  ]);
  const samples = new Map([
    ['tracked', s],
    ['hidden', s],
    ['loading', s],
    ['visible', s],
  ]);
  const touched = [];
  const count = stepVisibleFleetModels(
    samples,
    models,
    'tracked',
    1040,
    { x: 0, y: 0, z: 0 },
    (id) => touched.push(id),
  );
  assert.deepEqual(touched, ['visible']);
  assert.equal(count, 1);
  assert.equal(
    samples.size,
    1,
    'lazy prune leaves only the live visible sample',
  );
});

test('attitude: fix boundary C0 continuity and 2.5-4s smooth roll transition', () => {
  const history = [
    { epochMs: 0, velocity: 200, verticalRate: 0, track: 0 },
    { epochMs: 15000, velocity: 200, verticalRate: 0, track: 0 },
    { epochMs: 30000, velocity: 200, verticalRate: 10, track: 30 },
  ];
  const meta = {
    onGround: false,
    klass: 'airliner',
    velocity: 200,
    verticalRate: 15,
    turnRateDps: 0.2,
  };
  const atEnd = sampleHistoryAttitude(history, 30000, meta);
  const justPast = sampleHistoryAttitude(history, 30001, meta);
  assert.ok(Math.abs(justPast.pitchDeg - atEnd.pitchDeg) < 0.05);
  assert.ok(Math.abs(justPast.rollDeg - atEnd.rollDeg) < 0.05);

  let pose = { pitchDeg: 0, rollDeg: 0 };
  const target = { pitchDeg: 8, rollDeg: 15 };
  for (let i = 0; i < 180; i++) pose = stepAttitude(pose, target, 1 / 60);
  assert.ok(
    Math.abs(pose.rollDeg - 15) < 0.01,
    'linear ramp reaches 15° in 2.5 s',
  );
  assert.ok(
    Math.abs(pose.pitchDeg - 8) < 0.01,
    'linear ramp reaches 8° in 2.67 s',
  );
});

test('attitude: linear ramp follows a slow moving target without tail lag', () => {
  let pose = { pitchDeg: 0, rollDeg: 0 };
  for (let i = 1; i <= 600; i++) {
    // 1.2°/s roll and 0.6°/s pitch: both targets move slower than the 6/3°/s caps.
    const target = { pitchDeg: i * 0.01, rollDeg: i * 0.02 };
    pose = stepAttitude(pose, target, 1 / 60);
    assert.ok(Math.abs(pose.rollDeg - target.rollDeg) < 1e-9);
    assert.ok(Math.abs(pose.pitchDeg - target.pitchDeg) < 1e-9);
  }
});
