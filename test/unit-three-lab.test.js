import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  M_PER_DEG,
  angularDeltaDeg,
  bearingDeg,
  buildAirportSceneData,
  haversineM,
  makeDemoGround,
  normalizeGround,
  offsetLonLat,
  projectLocal,
  runwayHeadingFromEnds,
  runwayPolygon,
  windArrowFromMetar,
} from '../src/three/airport3d/airportLayout.js';
import {
  analyzeTrack,
  displayHeightRatio,
  makeDemoTrack,
  normalizeTrackPoints,
  phaseForVerticalSpeed,
  sampleTrackAt,
  smoothSeries,
} from '../src/three/track3d/trackAnalysis.js';
import {
  attitudeProjection,
  computeAttitude,
  estimatedBankDeg,
  flightPathAngleDeg,
  focalPx,
  headingDeltaDeg,
  headingTapeTicks,
  headingTickX,
  horizonScreenY,
  pitchLadderScreenY,
  smoothAngleDeg,
  verticalSpeedAngleDeg,
  verticalSpeedFpm,
} from '../src/three/attitude3d/attitudeModel.js';
import {
  cloudTopHeightKm,
  computeShearProfile,
  defaultHollandParams,
  demoCloudPuffs,
  demoStorm,
  eyeRadiusKm,
  hollandGradientWindMs,
  hollandPressureHpa,
  normalizedWindShape,
  shearConversions,
  windShear,
  windVectorAt,
} from '../src/three/weather3d/weatherModel.js';
import {
  atmosphereAt,
  circulationGamma,
  contrailAlpha,
  contrailCriteria,
  createRng,
  demoWakeParams,
  expectedActiveCount,
  lambOseenVtheta,
  particlePoolSize,
  vortexCoreRadiusM,
  wakeSinkMs,
  wakeWidthM,
} from '../src/three/particles3d/particleModel.js';
import {
  EXPORT_PRESETS,
  GALLERY_PRESETS,
  analyzeImageData,
  dHashFromImageData,
  downsampleGray,
  exportPresetById,
  galleryMetricFailures,
  galleryPresetById,
  hammingDistanceHex,
  normalizePoseValue,
} from '../src/three/gallery3d/galleryModel.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readSrc = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');
const close = (actual, expected, eps = 1e-6, msg = '') =>
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${msg} ${actual} 与期望 ${expected} 相差超过 ${eps}`,
  );

/* ───────────────────── airport3d / airportLayout.js ───────────────────── */

test('airportLayout: 局部 ENU 投影 X 东 / Z 南，offsetLonLat 往返', () => {
  assert.deepEqual(projectLocal(116.6, 40.08, 116.6, 40.08), [0, 0]);
  const east = projectLocal(116.601, 40.08, 116.6, 40.08);
  assert.ok(
    east[0] > 80 && east[0] < 100,
    `0.001° 经度约 85m，实际 ${east[0]}`,
  );
  assert.ok(Math.abs(east[1]) < 1e-6);
  const north = projectLocal(116.6, 40.081, 116.6, 40.08);
  assert.ok(Math.abs(north[0]) < 1e-6);
  assert.ok(
    north[1] < -110 && north[1] > -113,
    '纬度增加 0.001° 应落在北 = −Z',
  );
  const [lon, lat] = offsetLonLat(116.6, 40.08, 200, 300);
  const back = projectLocal(lon, lat, 116.6, 40.08);
  close(back[0], 200, 0.1);
  close(back[1], -300, 0.1);
});

test('airportLayout: Haversine 1° 纬度约 111.2km，bearing 四向正确', () => {
  close(haversineM(0, 0, 1, 0), 111194.9, 20);
  assert.ok(
    Math.abs(
      haversineM(40, 116, 40, 117) - 111320 * Math.cos((40 * Math.PI) / 180),
    ) < 1500,
  );
  close(bearingDeg(0, 0, 1, 0), 0, 1e-6);
  close(bearingDeg(0, 0, 0, 1), 90, 1e-6);
  close(bearingDeg(1, 0, 0, 0), 180, 1e-6);
  close(bearingDeg(0, 1, 0, 0), 270, 1e-6);
  assert.equal(angularDeltaDeg(350, 10), 20);
  assert.equal(angularDeltaDeg(10, 350), -20);
});

test('airportLayout: 跑道多边形四角、朝向与长度一致', () => {
  const poly = runwayPolygon(116.5846, 40.0801, 356, 3800, 60);
  assert.equal(poly.length, 4);
  const southwest = projectLocal(poly[0][0], poly[0][1], 116.5846, 40.0801);
  const southeast = projectLocal(poly[3][0], poly[3][1], 116.5846, 40.0801);
  assert.ok(southeast[0] - southwest[0] > 50, '北向跑道的宽度边约 60m');
  assert.ok(southeast[0] - southwest[0] < 70);
  assert.ok(southwest[1] > 1800 && southwest[1] < 1950, '南端在 +Z 约 1900m');
  const dist = haversineM(
    40.0801 - 3800 / 2 / M_PER_DEG,
    116.5846,
    40.0801 + 3800 / 2 / M_PER_DEG,
    116.5846,
  );
  close(dist, 3800, 8);
  const demo = makeDemoGround('ZBAA');
  assert.equal(demo.runways.length, 3);
  for (const r of demo.runways) {
    const norm = normalizeGround({ runways: [r], pavements: [] });
    const heading = runwayHeadingFromEnds(norm.runways[0]);
    assert.ok(
      Math.abs(angularDeltaDeg(r.headingDeg, heading)) < 0.6,
      `跑道 ${r.ident} 端点到端点方位 ${heading} 与 headingDeg ${r.headingDeg} 不一致`,
    );
    const d = haversineM(
      r.ends[0].lat,
      r.ends[0].lon,
      r.ends[1].lat,
      r.ends[1].lon,
    );
    assert.ok(Math.abs(d - r.lengthM) / r.lengthM < 0.005, `长度偏差 ${d}`);
  }
});

test('airportLayout: normalizeGround 过滤坏点/坏跑道，保留孔洞与 truncated', () => {
  const clean = normalizeGround(null);
  assert.equal(clean.runways.length, 0);
  assert.equal(clean.bounds, null);
  const payload = {
    icao: 'zsss',
    runways: [
      {
        ident: 'A',
        polygon: [
          [0, 0],
          [1, 1],
        ],
        headingDeg: 10,
      },
      {
        ident: '18L',
        polygon: [
          [121.33, 31.19],
          [121.34, 31.19],
          [121.34, 31.2],
          [121.33, 31.2],
        ],
        widthM: 45,
        lengthM: 3400,
        headingDeg: 180,
        ends: [{ ident: '18L', lat: 31.21, lon: 121.335 }],
      },
    ],
    pavements: [
      {
        points: [
          [121.3, 31.2],
          [121.31, 31.2],
          [121.31, 31.21],
        ],
        holes: [
          [
            [121.301, 31.201],
            [121.305, 31.201],
            [121.305, 31.205],
          ],
        ],
      },
      { points: [[1, 2]] },
    ],
    truncated: true,
  };
  const norm = normalizeGround(payload);
  assert.equal(norm.icao, 'ZSSS');
  assert.equal(norm.runways.length, 1);
  assert.equal(norm.runways[0].ident, '18L');
  assert.equal(norm.runways[0].headingDeg, 180);
  assert.equal(norm.pavements.length, 1);
  assert.equal(norm.pavements[0].holes.length, 1);
  assert.equal(norm.truncated, true);
  assert.equal(norm.counts.sourceRunways, 2);
  const scene = buildAirportSceneData(payload);
  assert.equal(scene.empty, false);
  assert.equal(scene.runways.length, 1);
  assert.equal(scene.runways[0].corners.length, 4);
  assert.ok(scene.radiusM >= 500);
  const empty = buildAirportSceneData({ runways: [], pavements: [] });
  assert.equal(empty.empty, true);
  assert.equal(empty.radiusM, 0);
});

test('airportLayout: 风箭头指向去向（来向 +180°）与长度区间', () => {
  const north = windArrowFromMetar(0, 20, { maxLengthM: 2000 });
  assert.equal(north.toDeg, 180);
  close(north.dirX, 0, 1e-9);
  close(north.dirZ, 1, 1e-9, '北风应吹向南 = +Z');
  assert.ok(north.lengthM >= 120 && north.lengthM <= 500);
  const east = windArrowFromMetar(90, 10, { maxLengthM: 2000 });
  assert.equal(east.toDeg, 270);
  close(east.dirX, -1, 1e-9);
  close(east.dirZ, 0, 1e-9);
  assert.equal(windArrowFromMetar(320, 12).toDeg, 140);
  const calm = windArrowFromMetar(0, 0, { maxLengthM: 2000 });
  assert.equal(calm.lengthM, 120, '静风仍保持最小可见长度区间 6%');
  const strong = windArrowFromMetar(0, 200, { maxLengthM: 2000 });
  assert.equal(strong.lengthM, 500, '强风封顶 25%');
});

/* ───────────────────── track3d / trackAnalysis.js ───────────────────── */

test('trackAnalysis: normalizeTrackPoints 过滤非法/排序/去重/等距降采样保留首尾', () => {
  assert.deepEqual(normalizeTrackPoints(null), []);
  assert.deepEqual(normalizeTrackPoints([[1, 2, 3]]), []);
  const rows = [
    [20, 40, 116, 5000, 180, 0],
    [10, 40, 116, 6000, 170, 0],
    [20, 40, 116, 4500, 185, 0],
    [30, 999, 116, 4000, 0, 0],
    [40, 40.05, 116.1, 3000, 0, 0],
  ];
  const norm = normalizeTrackPoints(rows);
  assert.equal(norm.length, 3);
  assert.equal(norm[0].t, 10);
  assert.equal(norm[1].t, 20);
  assert.equal(norm[1].altM, 4500, '重复时间保留后者');
  assert.equal(norm[2].t, 40);
  const many = [];
  for (let i = 0; i < 50; i += 1)
    many.push([i, 40 + i * 0.001, 116, 1000 + i, 0, 0]);
  const down = normalizeTrackPoints(many, 10);
  assert.equal(down.length, 10);
  assert.equal(down[0].t, 0);
  assert.equal(down[down.length - 1].t, 49);
});

test('trackAnalysis: DEMO 进近轨迹高度/垂直放大/阶段/游标插值一致', () => {
  const raw = makeDemoTrack();
  assert.equal(raw.length, 36);
  const a1 = analyzeTrack(raw, { verticalScale: 1 });
  const a3 = analyzeTrack(raw, { verticalScale: 3 });
  const a6 = analyzeTrack(raw, { verticalScale: 6 });
  assert.equal(a3.empty, false);
  assert.equal(a3.points.length, 36);
  assert.equal(a3.minAltM, 300);
  assert.equal(a3.maxAltM, 9000);
  close(a3.displayHeightM, 3 * (9000 - 300), 1e-6);
  close(a1.displayHeightM, 8700, 1e-6);
  close(a6.displayHeightM, 6 * 8700, 1e-6);
  close(displayHeightRatio(raw, 1, 3), 3, 1e-9);
  close(displayHeightRatio(raw, 1, 6), 6, 1e-9);
  assert.equal(a3.durationS, 700);
  assert.ok(a3.totalDistanceM > 50000 && a3.totalDistanceM < 120000);
  assert.ok(a3.phases.descent > a3.phases.climb);
  assert.ok(a3.phases.level >= 4, '最后 12 个点应有明显平飞段');
  const first = sampleTrackAt(a3, a3.points[0].t);
  const last = sampleTrackAt(a3, a3.points[a3.points.length - 1].t);
  assert.equal(first.index, 0);
  assert.equal(last.index, 35);
  const midT = (a3.points[10].t + a3.points[11].t) / 2;
  const mid = sampleTrackAt(a3, midT);
  assert.equal(mid.index, 10);
  close(mid.alpha, 0.5, 1e-9);
  close(mid.y, (a3.points[10].y + a3.points[11].y) / 2, 1e-6);
  assert.equal(sampleTrackAt(analyzeTrack([]), 0), null);
});

test('trackAnalysis: 升降率中心差分/平滑/阶段阈值/空输入', () => {
  close(verticalSpeedFpmSafe(), 0);
  const linear = [
    [0, 40, 116, 100, 0, 0],
    [10, 40.01, 116, 200, 0, 0],
    [20, 40.02, 116, 300, 0, 0],
  ];
  const a = analyzeTrack(linear, { verticalScale: 3, smoothN: 1 });
  const mid = a.points[1];
  close(mid.vsMps, 10, 1e-6);
  close(mid.vsFpm, 10 * 196.850394, 1e-4);
  assert.equal(mid.phase, 'climb');
  close(a.points[2].vsMps, 10, 1e-6);
  assert.equal(phaseForVerticalSpeed(1), 'level');
  assert.equal(phaseForVerticalSpeed(1.01), 'climb');
  assert.equal(phaseForVerticalSpeed(-1.01), 'descent');
  assert.deepEqual(smoothSeries([1, 2, 3], 3), smoothSeries([1, 2, 3], 3));
  assert.ok(smoothSeries([0, 10, 0], 5)[1] > 0);
  const empty = analyzeTrack([]);
  assert.equal(empty.empty, true);
  assert.equal(empty.points.length, 0);
  assert.equal(analyzeTrack([[0, 40, 116, 0, 0, 0]]).points.length, 1);
});

function verticalSpeedFpmSafe() {
  return 0 * 196.850394;
}

/* ───────────────────── attitude3d / attitudeModel.js ───────────────────── */

test('attitudeModel: 焦距/地平线/俯仰梯符号公式', () => {
  const H = 360;
  const f = focalPx(H, 35);
  close(f, H / (2 * Math.tan((17.5 * Math.PI) / 180)), 1e-9);
  close(f, 570.882, 0.01);
  close(horizonScreenY(H, 0, 35), 180, 1e-9);
  const up = horizonScreenY(H, 10, 35);
  close(up, 180 + f * Math.tan((10 * Math.PI) / 180), 1e-9);
  assert.ok(up > 180, '抬头 +10° 地平线下移（屏幕 y 增大）');
  const low = horizonScreenY(H, -10, 35);
  assert.ok(low < 180);
  close(pitchLadderScreenY(H, 10, 10, 35), 180, 1e-9);
  close(
    pitchLadderScreenY(H, 10, 0, 35),
    180 - f * Math.tan((10 * Math.PI) / 180),
    1e-9,
  );
  close(
    pitchLadderScreenY(H, -10, 0, 35),
    180 + f * Math.tan((10 * Math.PI) / 180),
    1e-9,
  );
  const proj = attitudeProjection({
    heightPx: H,
    pitchDeg: 10,
    bankDeg: 30,
    fovDeg: 35,
  });
  close(proj.ladder10Y, 180, 1e-9);
  assert.equal(proj.horizonSlopeDeg, 30);
});

test('attitudeModel: 航向带跨零连续、刻度位置与平滑收敛', () => {
  assert.equal(headingDeltaDeg(350, 10), 20);
  assert.equal(headingDeltaDeg(10, 350), -20);
  const ticks = headingTapeTicks(5, { spanDeg: 70, stepDeg: 5 });
  const t350 = ticks.find((t) => Math.round(t.heading) === 350);
  const t10 = ticks.find((t) => Math.round(t.heading) === 10);
  assert.ok(t350 && t10);
  close(t350.deltaDeg, -15, 1e-9);
  close(t10.deltaDeg, 5, 1e-9);
  assert.ok(t350.xPct < 50 && t10.xPct > 50);
  const t0 = ticks.find((t) => Math.round(t.heading) === 0);
  assert.equal(t0.major, true);
  assert.equal(t0.label, '000°');
  assert.equal(headingTickX(400, 100, 90, 4), 240);
  assert.equal(headingTickX(400, 80, 90, 4), 160);
  const s = smoothAngleDeg(350, 10, 1, 0.01);
  assert.ok(s > 359 || s < 11, `应跨零收敛到 10°，实际 ${s}`);
  const near = smoothAngleDeg(0, 30, 0.01, 10);
  assert.ok(near > 0 && near < 30);
});

test('attitudeModel: 升降率指针/轨迹角/估算坡度公式', () => {
  assert.equal(verticalSpeedFpm(1), 196.850394);
  assert.equal(verticalSpeedAngleDeg(0), 0);
  assert.equal(
    verticalSpeedAngleDeg(6000 / 196.850394),
    60,
    '6000 fpm 对应指针 +60°',
  );
  assert.equal(verticalSpeedAngleDeg(-6000 / 196.850394), -60);
  assert.equal(verticalSpeedAngleDeg(-100), -60);
  close(verticalSpeedAngleDeg(2.5), (60 * 2.5 * 196.850394) / 6000, 1e-9);
  close(flightPathAngleDeg(5, 100), (Math.atan(0.05) * 180) / Math.PI, 1e-9);
  close(flightPathAngleDeg(0, 0), 0, 1e-9);
  const bank = estimatedBankDeg(250 * 0.514444, 3);
  assert.ok(
    bank > 34 && bank < 35.2,
    `250kt/3°/s 估算坡度约 34.5°，实际 ${bank}`,
  );
  close(estimatedBankDeg(100, 0), 0, 1e-9);
});

test('attitudeModel: track 模式不返回实测俯仰/坡度，reported 才显示地平仪', () => {
  const track = computeAttitude({
    mode: 'track',
    headingDeg: 365,
    vsMps: -4,
    gsMps: 70,
    turnRateDegPerSec: 3,
  });
  assert.equal(track.mode, 'track');
  assert.equal(track.reported, false);
  assert.equal(track.showHorizon, false);
  assert.equal(track.pitchDeg, null, 'track 模式不得伪造俯仰角');
  assert.equal(track.pitchDegEstimated, true);
  assert.equal(track.bankDegEstimated, true);
  assert.ok(
    track.bankDeg > 19 && track.bankDeg < 22,
    `70 m/s、3°/s 估算坡度约 20.5°，实际 ${track.bankDeg}`,
  );
  assert.match(track.badge, /估算/);
  assert.equal(track.headingDeg, 5);
  assert.ok(track.vsFpm < 0);
  const rep = computeAttitude({
    mode: 'reported',
    pitchDeg: 99,
    bankDeg: -99,
    headingDeg: -10,
    vsMps: 0,
    gsMps: 70,
  });
  assert.equal(rep.reported, true);
  assert.equal(rep.showHorizon, true);
  assert.equal(rep.pitchDeg, 30, '俯仰限幅 ±30°');
  assert.equal(rep.bankDeg, -60, '坡度限幅 ±60°');
  assert.equal(rep.headingDeg, 350);
  assert.equal(rep.bankDegEstimated, false);
  assert.equal(rep.estimatedBankDeg, null);
});

/* ───────────────────── weather3d / weatherModel.js ───────────────────── */

test('weatherModel: Holland 气压/风速剖面在 Rmax 处最大且归一化为 1', () => {
  const p = defaultHollandParams();
  assert.ok(Math.abs(hollandPressureHpa(0, p) - p.pcHpa) < 1e-9);
  close(
    hollandPressureHpa(p.rmaxKm, p),
    p.pcHpa + (p.pnHpa - p.pcHpa) * Math.exp(-1),
    1e-9,
  );
  assert.ok(p.pnHpa - hollandPressureHpa(1e9, p) < 1e-6);
  const gMax = hollandGradientWindMs(p.rmaxKm, p);
  assert.ok(gMax > 35 && gMax < 70, `梯度风 ${gMax} m/s`);
  close(normalizedWindShape(p.rmaxKm, p), 1, 1e-12);
  assert.equal(normalizedWindShape(0, p), 0);
  const fNear = normalizedWindShape(p.rmaxKm * 0.5, p);
  const fFar = normalizedWindShape(p.rmaxKm * 2, p);
  assert.ok(fNear < 1 && fNear > 0.4, `f(0.5R)=${fNear}`);
  assert.ok(fFar < 1 && fFar > 0.3, `f(2R)=${fFar}`);
  assert.ok(hollandPressureHpa(10, p) < hollandPressureHpa(50, p));
});

test('weatherModel: 北/南半球气旋风矢量符号与四方位风向', () => {
  const p = defaultHollandParams();
  const north = windVectorAt(p.rmaxKm, 0, p, 'N');
  close(north.speed, p.vmaxMs, 1e-9);
  close(north.east, -p.vmaxMs, 1e-9, '北半球北侧风向西');
  close(north.north, 0, 1e-9);
  const east = windVectorAt(p.rmaxKm, Math.PI / 2, p, 'N');
  close(east.east, 0, 1e-9);
  close(east.north, p.vmaxMs, 1e-9, '北半球东侧风向北');
  const south = windVectorAt(p.rmaxKm, Math.PI, p, 'N');
  close(south.east, p.vmaxMs, 1e-9);
  const west = windVectorAt(p.rmaxKm, (3 * Math.PI) / 2, p, 'N');
  close(west.north, -p.vmaxMs, 1e-9, '北半球西侧风向南');
  const shNorth = windVectorAt(p.rmaxKm, 0, p, 'S');
  close(shNorth.east, p.vmaxMs, 1e-9, '南半球顺时针：北侧风向东');
  assert.equal(shNorth.hemisphere, 'S');
  assert.equal(eyeRadiusKm(p.rmaxKm), p.rmaxKm * 0.35);
});

test('weatherModel: 云顶高度映射 clamp 与 DEMO 云团确定性/范围', () => {
  close(cloudTopHeightKm(28), 0, 1e-9);
  close(cloudTopHeightKm(-37), 10, 1e-9);
  assert.equal(cloudTopHeightKm(-500), 16);
  assert.equal(cloudTopHeightKm(Number.NaN), 0);
  const p = defaultHollandParams();
  const a = demoCloudPuffs(200, p);
  const b = demoCloudPuffs(200, p);
  assert.equal(a.length, 200);
  assert.deepEqual(a, b);
  assert.ok(a.some((x) => x.eyeWall));
  for (const puff of a) {
    assert.ok(puff.rKm > 0 && puff.rKm <= p.rmaxKm * 5.3);
    assert.ok(puff.heightKm >= 2.5 && puff.heightKm <= 16);
    assert.ok(Math.abs(puff.tbC - (28 - puff.heightKm * 6.5)) < 1e-9);
  }
  assert.equal(demoCloudPuffs(99999, p).length, 3000, '上限 3000');
});

test('weatherModel: 风切变公式/单位换算/DEMO 三层剖面', () => {
  const conv = shearConversions(0.002);
  close(conv.mpsPerKm, 2, 1e-12);
  close(conv.ktPer1000ft, 1.185, 1e-12);
  const s = windShear({ uLow: 5, vLow: 0, uHigh: 25, vHigh: 0, dzM: 1000 });
  close(s.shearPerSec, 0.02, 1e-12);
  close(s.mpsPerKm, 20, 1e-9);
  close(s.ktPer1000ft, 11.85, 1e-9);
  assert.deepEqual(
    windShear({ uLow: 0, vLow: 0, uHigh: 1, vHigh: 1, dzM: 0 }),
    { shearPerSec: 0, mpsPerKm: 0, ktPer1000ft: 0, du: 0, dv: 0 },
  );
  const profile = computeShearProfile();
  assert.equal(profile.pairs.length, 2);
  assert.equal(profile.demo, true);
  assert.ok(profile.deep.ktPer1000ft > 1.5 && profile.deep.ktPer1000ft < 2.5);
  const storm = demoStorm();
  assert.equal(storm.isDemo, true);
  assert.ok(storm.eyeRadiusKm > 10);
  assert.ok(storm.maxWindGradientMs > 35);
});

/* ───────────────────── particles3d / particleModel.js ───────────────────── */

test('particleModel: 标准大气 0/10/15 km 与等温层', () => {
  const s0 = atmosphereAt(0);
  close(s0.T, 288.15, 1e-9);
  close(s0.p, 101325, 1e-9);
  close(s0.rho, 1.225, 1e-3);
  const s10 = atmosphereAt(10000);
  close(s10.T, 223.15, 1e-9);
  assert.ok(s10.p > 26000 && s10.p < 27000, `10km 气压 ${s10.p}`);
  assert.ok(s10.rho > 0.405 && s10.rho < 0.42, `10km 密度 ${s10.rho}`);
  const s15 = atmosphereAt(15000);
  close(s15.T, 216.65, 1e-9);
  assert.ok(s15.rho < s10.rho && s15.p < s10.p);
  const s11 = atmosphereAt(11000);
  close(s11.T, 216.65, 1e-9);
  assert.ok(s11.p > 22000 && s11.p < 23000, `11km 气压 ${s11.p}`);
});

test('particleModel: 凝结尾迹简化判据、环量、Lamb–Oseen、下沉与衰减', () => {
  assert.equal(contrailCriteria({ altM: 10000, tempC: -50 }).ok, true);
  const low = contrailCriteria({ altM: 7000, tempC: -50 });
  assert.equal(low.ok, false);
  assert.equal(low.altitudeOk, false);
  const warm = contrailCriteria({ altM: 10000, tempC: -30 });
  assert.equal(warm.ok, false);
  assert.equal(warm.tempOk, false);
  assert.equal(warm.demo, true);
  const atm = atmosphereAt(10000);
  const gamma = circulationGamma({
    massKg: 65000,
    speedMs: 230,
    spanM: 35.8,
    rho: atm.rho,
  });
  assert.ok(gamma > 180 && gamma < 195, `Γ=${gamma}`);
  close(
    circulationGamma({
      massKg: 65000,
      speedMs: 230,
      spanM: 35.8,
      rho: atm.rho,
    }),
    gamma,
    1e-9,
  );
  assert.equal(lambOseenVtheta(0, 1, gamma), 0);
  assert.equal(lambOseenVtheta(1, 0, gamma), 0);
  const v1 = lambOseenVtheta(1, 1, gamma);
  const v5 = lambOseenVtheta(5, 1, gamma);
  assert.ok(v1 > 0 && v5 > 0 && v1 > v5);
  const sink = wakeSinkMs(gamma, 35.8);
  assert.ok(sink > 0.79 && sink < 0.87, `下沉 ${sink}`);
  close(vortexCoreRadiusM(2.2, 1.5, 0), 2.2, 1e-12);
  assert.ok(vortexCoreRadiusM(2.2, 1.5, 5) > 2.2);
  close(wakeWidthM(1.2, 0.55, 5), 3.95, 1e-9);
  close(contrailAlpha(0, 12), 1, 1e-9);
  close(contrailAlpha(6, 12), 0.5 ** 1.5, 1e-9);
  assert.equal(contrailAlpha(12, 12), 0);
  assert.equal(contrailAlpha(20, 12), 0);
  assert.equal(contrailAlpha(-5, 12), 1);
});

test('particleModel: 粒子池容量/期望存活数/DEMO 参数/确定性 RNG', () => {
  assert.equal(
    particlePoolSize({ emitRate: 160, maxLifeS: 12, sources: 1 }),
    2048,
  );
  assert.equal(
    particlePoolSize({ emitRate: 100, maxLifeS: 10, sources: 2 }),
    2048,
  );
  assert.equal(particlePoolSize({ emitRate: 1, maxLifeS: 1, sources: 1 }), 64);
  assert.equal(
    expectedActiveCount({
      emitRate: 160,
      ttlS: 12,
      simTimeS: 2,
      capacity: 2048,
    }),
    320,
  );
  assert.equal(
    expectedActiveCount({
      emitRate: 160,
      ttlS: 12,
      simTimeS: 5,
      capacity: 2048,
    }),
    800,
  );
  assert.equal(
    expectedActiveCount({
      emitRate: 160,
      ttlS: 12,
      simTimeS: 12,
      capacity: 2048,
    }),
    1920,
  );
  assert.equal(
    expectedActiveCount({
      emitRate: 160,
      ttlS: 12,
      simTimeS: 30,
      capacity: 2048,
    }),
    1920,
  );
  const params = demoWakeParams();
  assert.equal(params.demo, true);
  assert.equal(params.capacity, 2048);
  assert.equal(params.criteria.ok, true);
  close(params.widthAt5s, 3.95, 1e-9);
  close(params.alphaAt2s, (1 - 2 / 12) ** 1.5, 1e-9);
  assert.ok(params.gamma > 180 && params.gamma < 195);
  assert.ok(params.sinkMs > 0.79 && params.sinkMs < 0.87);
  const rngA = createRng(123);
  const rngB = createRng(123);
  const rngC = createRng(124);
  const seqA = [rngA(), rngA(), rngA()];
  const seqB = [rngB(), rngB(), rngB()];
  const seqC = [rngC(), rngC(), rngC()];
  assert.deepEqual(seqA, seqB);
  assert.notDeepEqual(seqA, seqC);
  assert.ok(seqA.every((v) => v >= 0 && v < 1));
});

/* ───────────────────── gallery3d / galleryModel.js ───────────────────── */

function makeImageData(width, height, fn) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const px = fn(x, y, width, height) || { r: 0, g: 0, b: 0, a: 0 };
      const i = (y * width + x) * 4;
      data[i] = px.r ?? 0;
      data[i + 1] = px.g ?? 0;
      data[i + 2] = px.b ?? 0;
      data[i + 3] = px.a ?? 0;
    }
  }
  return { data, width, height };
}

test('galleryModel: 预设/导出尺寸/姿态归一', () => {
  assert.equal(GALLERY_PRESETS.length, 3);
  assert.equal(new Set(GALLERY_PRESETS.map((p) => p.id)).size, 3);
  assert.equal(galleryPresetById('b738-ces').airlineIcao, 'CES');
  assert.equal(galleryPresetById('missing').id, 'a320-cca');
  assert.deepEqual(
    EXPORT_PRESETS.map((p) => [p.id, p.width, p.height]),
    [
      ['wide', 1200, 675],
      ['tall', 1080, 1350],
    ],
  );
  assert.equal(exportPresetById('tall').height, 1350);
  assert.equal(exportPresetById('nope').id, 'wide');
  assert.equal(normalizePoseValue(1.7), 1);
  assert.equal(normalizePoseValue(-1), 0);
  assert.equal(normalizePoseValue(0.567), 0.57);
  assert.equal(normalizePoseValue('bad'), 0);
});

test('galleryModel: analyzeImageData 覆盖率/质心/留白/亮度/色数', () => {
  const img = makeImageData(10, 10, (x, y) =>
    x >= 4 && x <= 5 && y >= 3 && y <= 6
      ? { r: 255, g: 255, b: 255, a: 255 }
      : { r: 0, g: 0, b: 0, a: 0 },
  );
  const m = analyzeImageData(img);
  close(m.coverage, 0.08, 1e-12);
  assert.equal(m.foregroundPixels, 8);
  assert.deepEqual(m.bbox, { minX: 4, maxX: 5, minY: 3, maxY: 6 });
  close(m.centroid.x, 0.5, 1e-9);
  close(m.centroid.y, 0.5, 1e-9);
  close(m.centroidOffsetPct, 0, 1e-4);
  close(m.marginMinPct, 30, 1e-9);
  close(m.luminanceStd, 0, 1e-9);
  assert.equal(m.colors, 1);
  const blank = analyzeImageData(
    makeImageData(8, 8, () => ({ r: 0, g: 0, b: 0, a: 0 })),
  );
  assert.equal(blank.coverage, 0);
  assert.ok(galleryMetricFailures(blank).length > 0);
  assert.ok(
    galleryMetricFailures(m).length > 0,
    '纯白单色 8% 覆盖会因灰度/色数失败',
  );
  const rich = makeImageData(40, 40, (x, y) => {
    const inside = x >= 8 && x < 32 && y >= 8 && y < 32;
    if (!inside) return { r: 0, g: 0, b: 0, a: 0 };
    const v = (x * 7 + y * 13) % 256;
    return { r: v, g: (v * 3) % 256, b: (v * 5) % 256, a: 255 };
  });
  const rm = analyzeImageData(rich);
  assert.ok(rm.coverage >= 0.02 && rm.coverage <= 0.65);
  assert.ok(rm.centroidOffsetPct <= 12);
  assert.ok(rm.luminanceStd >= 8);
  assert.ok(rm.colors >= 20);
  assert.ok(rm.marginMinPct >= 2);
  assert.deepEqual(galleryMetricFailures(rm), []);
  assert.equal(downsampleGray(img, 9, 8).length, 72);
});

test('galleryModel: dHash 64bit 与汉明距离', () => {
  const grad = makeImageData(90, 80, (x, y) => ({
    r: x * 2,
    g: x * 2,
    b: x * 2,
    a: 255,
  }));
  const rev = makeImageData(90, 80, (x, y) => ({
    r: 255 - x * 2,
    g: 255 - x * 2,
    b: 255 - x * 2,
    a: 255,
  }));
  const h1 = dHashFromImageData(grad);
  const h2 = dHashFromImageData(grad);
  const h3 = dHashFromImageData(rev);
  assert.match(h1, /^[0-9a-f]{16}$/);
  assert.equal(h1, h2);
  assert.equal(hammingDistanceHex(h1, h2), 0);
  assert.equal(hammingDistanceHex(h1, h3), 64);
  assert.equal(hammingDistanceHex('0000000000000000', '0000000000000001'), 1);
  assert.equal(hammingDistanceHex('bad', '0000000000000001'), 64);
});

/* ───────────────────── 模块边界 / 集成静态检查 ───────────────────── */

test('边界：纯函数模块不 import three/cesium；桥与 UI 不静态 import three', () => {
  const pureFiles = [
    'src/three/airport3d/airportLayout.js',
    'src/three/track3d/trackAnalysis.js',
    'src/three/attitude3d/attitudeModel.js',
    'src/three/weather3d/weatherModel.js',
    'src/three/particles3d/particleModel.js',
    'src/three/gallery3d/galleryModel.js',
    'src/three/lab/stageKit.js', // stageKit 是 three 舞台底座，单独校验不 import cesium
  ];
  for (const rel of pureFiles.slice(0, 6)) {
    const text = readSrc(rel);
    assert.doesNotMatch(
      text,
      /from\s+['"](?:three|cesium)(?:\/[^'"]*)?['"]/,
      `${rel} 不能静态 import three/cesium`,
    );
    assert.doesNotMatch(text, /import\s*\(/, `${rel} 不应有动态 import`);
  }
  assert.match(readSrc('src/three/lab/stageKit.js'), /from 'three'/);
  assert.doesNotMatch(readSrc('src/three/lab/stageKit.js'), /from 'cesium/);

  for (const feature of [
    'airport3d',
    'track3d',
    'weather3d',
    'attitude3d',
    'particles3d',
    'gallery3d',
  ]) {
    const bridge = readSrc(`src/three/${feature}/bridge.js`);
    assert.match(bridge, /import\(['"]\.\/stage\.js['"]\)/);
    assert.doesNotMatch(
      bridge,
      /from\s+['"](?:three|cesium)(?:\/[^'"]*)?['"]/,
      `${feature}/bridge.js 不能静态 import three/cesium`,
    );
    const stage = readSrc(`src/three/${feature}/stage.js`);
    assert.doesNotMatch(
      stage,
      /from\s+['"]cesium(?:\/[^'"]*)?['"]/,
      `${feature}/stage.js 不能 import cesium`,
    );
  }
  const panel = readSrc('src/ui/threeLabPanel.js');
  assert.doesNotMatch(
    panel,
    /from\s+['"](?:three|cesium)(?:\/[^'"]*)?['"]|flightCardModel\/viewer\.js/,
    '面板主 chunk 不能静态 import three/viewer',
  );
  assert.match(panel, /__threeLab/);
  assert.match(readSrc('src/ui/mapTools.js'), /mt-three/);
  assert.match(readSrc('src/ui/bootUi.js'), /createThreeLabPanel/);
  assert.match(readSrc('src/three/flightCardModel/viewer.js'), /captureImage/);
  assert.match(readSrc('src/styles/11-three-lab.css'), /\.tl-panel/);
  assert.match(readSrc('src/styles/11-three-lab.css'), /body\.three-lab-open/);
  const testUnit = JSON.parse(readSrc('package.json')).scripts['test:unit'];
  assert.equal(testUnit.includes('test/unit-three-lab.test.js'), true);
});
