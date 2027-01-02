import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_FIT_MARGIN,
  DEFAULT_FOV_DEG,
  dprCapFor,
  fitDistance,
  fitView,
  horizontalFovDeg,
  pickPixelRatio,
  pixelsPerMeter,
  resolveDisplayScale,
  scaleErrorRatio,
} from '../src/three/flightCardModel/fit.js';
import {
  buildPoseRetargetMap,
  parseAnimNodeName,
  retargetPoseAnimation,
  samplePoseTrack,
  sampleRetargetedPose,
} from '../src/three/flightCardModel/retarget.js';
import {
  disposeEnvironment,
  disposeObject3D,
  disposeRenderer,
} from '../src/three/flightCardModel/dispose.js';
import { buildRetargetMap } from '../src/layers/flights/aircraftPoseCore.js';
import {
  flapsTargetFor,
  gearTargetFor,
} from '../src/layers/flights/trackedPose.js';
import {
  classifyPoseAnims,
  flightPoseTargets,
  flapsPoseTarget,
  gearPoseTarget,
} from '../src/three/flightCardModel/poses.js';
import {
  cardModelSpecFor,
  createFlightCardModelStage,
} from '../src/three/flightCardModel/stage.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readSrc = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');
const close = (actual, expected, eps = 1e-6) =>
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${actual} 与期望 ${expected} 相差超过 ${eps}`,
  );

/* ───────────────────────── fit.js ───────────────────────── */

test('fit: live-in-2027 的球适配公式在 r=1/fov=30° 时得 3.8637', () => {
  close(fitDistance(1, 30, 1, 1), 1 / Math.sin((15 * Math.PI) / 180), 1e-9);
});

test('fit: A320 包围球（20 m, 35°, 1:1, 1.15）适配距离 76.49 m', () => {
  const d = fitDistance(20, DEFAULT_FOV_DEG, 1, DEFAULT_FIT_MARGIN);
  close(d, (20 * 1.15) / Math.sin((17.5 * Math.PI) / 180), 1e-9);
  close(d, 76.4867, 0.01);
});

test('fit: 窄画幅（aspect<1）由水平 FOV 限制距离', () => {
  const vFov = 35;
  const aspect = 0.5;
  const hFov = horizontalFovDeg(vFov, aspect);
  assert.ok(hFov < vFov, 'aspect 0.5 时水平 FOV 应小于竖直 FOV');
  const expected = (1.15 * 10) / Math.sin((hFov * Math.PI) / 360);
  close(fitDistance(10, vFov, aspect, 1.15), expected, 1e-9);
  // 宽画幅时水平 FOV 更大 → 仍由竖直 FOV 限制
  assert.ok(horizontalFovDeg(vFov, 2) > vFov);
  close(
    fitDistance(10, vFov, 2, 1.15),
    (1.15 * 10) / Math.sin((17.5 * Math.PI) / 180),
    1e-9,
  );
});

test('fit: fitView 的 near/far 与手册一致（d/100 与 10d）', () => {
  const fit = fitView({ radiusM: 20, fovDeg: 35, aspect: 1, margin: 1.15 });
  assert.equal(fit.fovDeg, 35);
  assert.equal(fit.aspect, 1);
  close(fit.near, Math.max(0.01, fit.distance / 100), 1e-12);
  close(fit.far, fit.distance * 10, 1e-9);
  // 非法半径给出安全默认值
  const empty = fitView({ radiusM: 0 });
  assert.equal(empty.distance, 0);
  assert.equal(empty.near, 0.1);
  assert.equal(empty.far, 1000);
});

test('fit: pixelsPerMeter 与 360px / 76.49m / 35° 算例一致（≈7.46 px/m）', () => {
  const d = fitDistance(20, 35, 1, 1.15);
  const expected = 360 / (2 * d * Math.tan((17.5 * Math.PI) / 180));
  close(pixelsPerMeter(360, d, 35), expected, 1e-9);
  close(pixelsPerMeter(360, d, 35), 7.4639, 0.001);
  assert.equal(pixelsPerMeter(0, 10, 35), 0);
  assert.equal(pixelsPerMeter(360, 0, 35), 0);
});

test('fit: DPR 上限规则（≤4GB 或 ≤4 核 → 1.5，否则 2）', () => {
  assert.equal(dprCapFor({ deviceMemory: 8, hardwareConcurrency: 8 }), 2);
  assert.equal(dprCapFor({ deviceMemory: 4, hardwareConcurrency: 8 }), 1.5);
  assert.equal(dprCapFor({ deviceMemory: 8, hardwareConcurrency: 4 }), 1.5);
  assert.equal(dprCapFor({}), 2);
  assert.equal(pickPixelRatio(3, 2), 2);
  assert.equal(pickPixelRatio(1.25, 2), 1.25);
  assert.equal(pickPixelRatio(Number.NaN, 2), 1);
});

test('fit: resolveDisplayScale 与 trackedModelDisplayScale 同口径', () => {
  assert.equal(resolveDisplayScale(1), 1);
  assert.equal(resolveDisplayScale(1.7), 1.7);
  assert.equal(resolveDisplayScale(0), 1);
  assert.equal(resolveDisplayScale(-2), 1);
  assert.equal(resolveDisplayScale(Number.NaN), 1);
  assert.equal(resolveDisplayScale(undefined), 1);
});

test('fit: scaleErrorRatio 按 x=length / y=height / z=span 校验', () => {
  const exact = scaleErrorRatio(
    { x: 37.57, y: 11.76, z: 35.8 },
    { lengthM: 37.57, heightM: 11.76, spanM: 35.8 },
  );
  assert.deepEqual(exact, { length: 0, height: 0, span: 0, max: 0 });
  const off = scaleErrorRatio(
    { x: 40, y: 10, z: 35.8 },
    { lengthM: 37.57, heightM: 11.76 },
  );
  assert.ok(off.length > 0.06 && off.length < 0.065);
  close(off.height, 1.76 / 11.76, 1e-9);
  assert.equal(off.span, null);
  // 最大误差取三轴中最坏的一项（height 的 14.97% > length 的 6.47%）
  assert.equal(off.max, off.height);
  const missing = scaleErrorRatio(null, { lengthM: 37.57 });
  assert.deepEqual(missing, {
    length: null,
    height: null,
    span: null,
    max: null,
  });
});

/* ─────────────────────── retarget.js ─────────────────────── */

test('retarget: parseAnimNodeName 的语义/基名/变体号/节点号', () => {
  assert.deepEqual(parseAnimNodeName('node39_anim_c_gear'), {
    semantic: 'c_gear',
    base: 'c_gear',
    variant: null,
    num: 39,
  });
  assert.deepEqual(
    parseAnimNodeName(
      'node22_anim_custom_anim_TRAILING_EDGE_FLAPS_LEFT_PERCENT_12',
    ),
    {
      semantic: 'custom_anim_TRAILING_EDGE_FLAPS_LEFT_PERCENT_12',
      base: 'custom_anim_TRAILING_EDGE_FLAPS_LEFT_PERCENT',
      variant: 12,
      num: 22,
    },
  );
  assert.deepEqual(
    parseAnimNodeName('node65_anim_custom_anim_GEAR_ANIMATION_POSITION_1_00'),
    {
      semantic: 'custom_anim_GEAR_ANIMATION_POSITION_1_00',
      base: 'custom_anim_GEAR_ANIMATION_POSITION_1',
      variant: 0,
      num: 65,
    },
  );
  assert.deepEqual(parseAnimNodeName('plain'), {
    semantic: 'plain',
    base: 'plain',
    variant: null,
    num: 0,
  });
});

function fakeCesiumModel(names) {
  return {
    sceneGraph: { _runtimeNodes: names.map((name) => ({ _name: name })) },
    getNode: () => null,
  };
}

test('retarget: 同名节点优先锁定，不按编号改名（与 aircraftPoseCore 同规则）', () => {
  const runtimeNames = [
    'node70_anim_custom_anim_GEAR_ANIMATION_POSITION_1_04.001',
    'node71_anim_custom_anim_GEAR_ANIMATION_POSITION_1_04.001',
  ];
  const poses = {
    anims: {
      GEAR_left: {
        nodes: {
          'node71_anim_custom_anim_GEAR_ANIMATION_POSITION_1_04.001': {},
        },
      },
    },
  };
  const ours = buildPoseRetargetMap(runtimeNames, poses);
  const theirs = buildRetargetMap(fakeCesiumModel(runtimeNames), poses);
  assert.equal(
    ours.get('node71_anim_custom_anim_GEAR_ANIMATION_POSITION_1_04.001'),
    'node71_anim_custom_anim_GEAR_ANIMATION_POSITION_1_04.001',
  );
  assert.deepEqual([...ours.entries()].sort(), [...theirs.entries()].sort());
});

test('retarget: 改名节点按语义基名与变体号顺序配对', () => {
  const runtimeNames = [
    'node39_anim_custom_anim_TRAILING_EDGE_FLAPS_LEFT_11',
    'node40_anim_custom_anim_TRAILING_EDGE_FLAPS_LEFT_12',
  ];
  const poses = {
    anims: {
      FLAPS: {
        nodes: {
          node11_anim_custom_anim_TRAILING_EDGE_FLAPS_LEFT_11: {},
          node12_anim_custom_anim_TRAILING_EDGE_FLAPS_LEFT_12: {},
        },
      },
    },
  };
  const ours = buildPoseRetargetMap(runtimeNames, poses);
  const theirs = buildRetargetMap(fakeCesiumModel(runtimeNames), poses);
  assert.equal(
    ours.get('node11_anim_custom_anim_TRAILING_EDGE_FLAPS_LEFT_11'),
    'node39_anim_custom_anim_TRAILING_EDGE_FLAPS_LEFT_11',
  );
  assert.equal(
    ours.get('node12_anim_custom_anim_TRAILING_EDGE_FLAPS_LEFT_12'),
    'node40_anim_custom_anim_TRAILING_EDGE_FLAPS_LEFT_12',
  );
  assert.deepEqual([...ours.entries()].sort(), [...theirs.entries()].sort());
});

test('retarget: 一个成品节点不会被两个源节点重复认领', () => {
  const runtimeNames = [
    'node1_anim_custom_anim_SPOILERS_LEFT_04',
    'node2_anim_custom_anim_SPOILERS_LEFT_04',
  ];
  const poses = {
    anims: {
      LEFT: { nodes: { node1_anim_custom_anim_SPOILERS_LEFT_04: {} } },
      RIGHT: { nodes: { node2_anim_custom_anim_SPOILERS_LEFT_04: {} } },
    },
  };
  const ours = buildPoseRetargetMap(runtimeNames, poses);
  const theirs = buildRetargetMap(fakeCesiumModel(runtimeNames), poses);
  assert.equal(new Set([...ours.values()]).size, 2);
  assert.deepEqual([...ours.entries()].sort(), [...theirs.entries()].sort());
});

test('retarget: 混合（同名+改号+未匹配）时与 Cesium 版逐条一致', () => {
  const runtimeNames = [
    'node100_anim_l_gear',
    'node50_anim_custom_anim_FLAPS_LEFT_12',
    'node51_anim_custom_anim_FLAPS_LEFT_13',
    'node60_anim_unused_part',
  ];
  const poses = {
    anims: {
      GEAR: { nodes: { node100_anim_l_gear: {} } },
      FLAPS: {
        nodes: {
          node11_anim_custom_anim_FLAPS_LEFT_11: {},
          node12_anim_custom_anim_FLAPS_LEFT_12: {},
          node99_anim_custom_anim_NO_SUCH_BASE_01: {},
        },
      },
    },
  };
  const ours = buildPoseRetargetMap(runtimeNames, poses);
  const theirs = buildRetargetMap(fakeCesiumModel(runtimeNames), poses);
  assert.deepEqual([...ours.entries()].sort(), [...theirs.entries()].sort());
  assert.equal(ours.get('node100_anim_l_gear'), 'node100_anim_l_gear');
  assert.equal(
    ours.get('node11_anim_custom_anim_FLAPS_LEFT_11'),
    'node50_anim_custom_anim_FLAPS_LEFT_12',
  );
  assert.equal(
    ours.get('node12_anim_custom_anim_FLAPS_LEFT_12'),
    'node51_anim_custom_anim_FLAPS_LEFT_13',
  );
  assert.equal(ours.has('node99_anim_custom_anim_NO_SUCH_BASE_01'), false);
  assert.equal(buildPoseRetargetMap([], poses).size, 0);
  assert.equal(buildPoseRetargetMap(null, poses).size, 0);
});

test('retarget: samplePoseTrack 的 slerp / 线性 / STEP / 端点夹取', () => {
  // 绕 Z 轴 0→90°，中点应得 45°
  const rot = {
    keys: [
      [0, 0, 0, 0, 1],
      [2, 0, 0, Math.SQRT1_2, Math.SQRT1_2],
    ],
    interp: 'LINEAR',
  };
  const mid = samplePoseTrack(rot, 1, true);
  close(mid[2], Math.sin(Math.PI / 8), 1e-9);
  close(mid[3], Math.cos(Math.PI / 8), 1e-9);
  assert.deepEqual(samplePoseTrack(rot, -5, true), [0, 0, 0, 1]);
  const end = samplePoseTrack(rot, 99, true);
  close(end[2], Math.SQRT1_2, 1e-12);

  const pos = {
    keys: [
      [0.041667, 0, 0, 0],
      [1.041667, 10, 0, 0],
    ],
    interp: 'LINEAR',
  };
  const pMid = samplePoseTrack(pos, 0.541667, false);
  close(pMid[0], 5, 1e-9);
  assert.equal(pMid[1], 0);
  const stepped = {
    keys: [
      [0, 1, 1, 1],
      [10, 9, 9, 9],
    ],
    interp: 'STEP',
  };
  assert.deepEqual(samplePoseTrack(stepped, 9.9, false), [1, 1, 1]);
  assert.equal(samplePoseTrack(null, 1, false), null);
  assert.equal(samplePoseTrack({ keys: [] }, 1, true), null);
});

test('retarget: retargetPoseAnimation + sampleRetargetedPose 写回 TRS', () => {
  const runtimeNames = [
    'node39_anim_custom_anim_TRAILING_EDGE_FLAPS_LEFT_11',
    'node40_anim_custom_anim_TRAILING_EDGE_FLAPS_LEFT_12',
  ];
  const poses = {
    anims: {
      FLAPS: {
        tmax: 10,
        nodes: {
          node11_anim_custom_anim_TRAILING_EDGE_FLAPS_LEFT_11: {
            rest: { t: [0, 0, 0], r: [0, 0, 0, 1], s: [1, 1, 1] },
            tracks: {
              rotation: {
                keys: [
                  [0, 0, 0, 0, 1],
                  [10, 0, 0, 1, 0],
                ],
                interp: 'LINEAR',
              },
            },
          },
          node12_anim_custom_anim_TRAILING_EDGE_FLAPS_LEFT_12: {
            rest: { t: [1, 2, 3], r: [0, 0, 0, 1], s: [1, 1, 1] },
            tracks: {
              translation: {
                keys: [
                  [0, 1, 2, 3],
                  [10, 3, 2, 1],
                ],
                interp: 'LINEAR',
              },
            },
          },
          node88_anim_NO_RUNTIME_NODE_01: {},
        },
      },
    },
  };
  const plan = retargetPoseAnimation(runtimeNames, poses, 'FLAPS');
  assert.equal(plan.tmax, 10);
  assert.equal(plan.nodes.length, 2);
  assert.equal(plan.unmapped.length, 1);
  const values = sampleRetargetedPose(plan, 0.5);
  assert.equal(values.length, 2);
  const first = values.find(
    (v) => v.runtime === 'node39_anim_custom_anim_TRAILING_EDGE_FLAPS_LEFT_11',
  );
  close(first.quaternion[2], Math.SQRT1_2, 1e-9);
  close(first.quaternion[3], Math.SQRT1_2, 1e-9);
  const second = values.find(
    (v) => v.runtime === 'node40_anim_custom_anim_TRAILING_EDGE_FLAPS_LEFT_12',
  );
  assert.deepEqual(second.position, [2, 2, 2]);
  assert.deepEqual(second.scale, [1, 1, 1]);
  // 无 rotation 轨道的节点保留 rest 四元数；无 translation 轨道保留 rest 位置
  assert.deepEqual(first.position, [0, 0, 0]);
  assert.equal(retargetPoseAnimation(runtimeNames, poses, 'NOPE'), null);
  assert.equal(retargetPoseAnimation(runtimeNames, null, 'FLAPS'), null);
  assert.deepEqual(sampleRetargetedPose(null, 1), []);
});

/* ──────────────────────── dispose.js ─────────────────────── */

test('dispose: disposeObject3D 释放几何/材质/贴图并去重计数', () => {
  const calls = { geo: 0, mat: 0, tex: 0 };
  const tex = { isTexture: true, dispose: () => (calls.tex += 1) };
  const matA = { map: tex, roughnessMap: tex, dispose: () => (calls.mat += 1) };
  const matB = { normalMap: tex, dispose: () => (calls.mat += 1) };
  const geoA = { dispose: () => (calls.geo += 1) };
  const geoB = { dispose: () => (calls.geo += 1) };
  const meshA = { geometry: geoA, material: matA, children: [] };
  const meshB = { geometry: geoB, material: [matA, matB], children: [] };
  const group = { children: [meshA, meshB] };
  const summary = disposeObject3D(group);
  assert.deepEqual(summary, { geometries: 2, materials: 2, textures: 1 });
  assert.deepEqual(calls, { geo: 2, mat: 2, tex: 1 });
  // 幂等：同一批对象再释放一次，不重复计数也不抛错
  assert.deepEqual(disposeObject3D(group), {
    geometries: 0,
    materials: 0,
    textures: 0,
  });
  assert.deepEqual(disposeObject3D(null), {
    geometries: 0,
    materials: 0,
    textures: 0,
  });
});

test('dispose: disposeRenderer 归还上下文；disposeEnvironment 释放三项', () => {
  let disposed = 0;
  let lost = 0;
  const fakeRenderer = {
    dispose: () => (disposed += 1),
    forceContextLoss: () => (lost += 1),
  };
  assert.deepEqual(disposeRenderer(fakeRenderer), {
    disposed: true,
    contextReleased: true,
  });
  assert.equal(disposed, 1);
  assert.equal(lost, 1);
  assert.deepEqual(disposeRenderer(null), {
    disposed: false,
    contextReleased: false,
  });
  let env = 0;
  const fake = () => ({ dispose: () => (env += 1) });
  const envSummary = disposeEnvironment({
    pmremGenerator: fake(),
    renderTarget: fake(),
    roomEnvironment: fake(),
  });
  assert.deepEqual(envSummary, {
    renderTarget: true,
    roomEnvironment: true,
    pmremGenerator: true,
  });
  assert.equal(env, 3);
});

/* ──────────────────── stage.js（卡片桥接层）──────────────────── */

const loadNoFsltl = async () => ({ fsltlCardSpecFor: () => null });

function makeFakeViewerFactory() {
  const calls = {
    created: 0,
    loads: [],
    disposed: 0,
    pauses: 0,
    resumes: 0,
    options: null,
    failWith: null,
    failUrls: new Set(),
    poseAnims: [],
    poseCalls: [],
    poseCallsByUrl: new Map(),
  };
  const factory = (options) => {
    calls.created += 1;
    calls.options = options;
    let viewerState = 'idle';
    return {
      async loadModel(source) {
        calls.loads.push(source);
        if (calls.failWith || calls.failUrls.has(source.url)) {
          viewerState = 'error';
          throw calls.failWith || new Error(`GLB 404: ${source.url}`);
        }
        viewerState = 'ready';
        return {
          radiusM: 1,
          bounds: { x: 1, y: 1, z: 1 },
          url: source.url,
        };
      },
      getPoseAnimNames() {
        return calls.loads.length ? calls.poseAnims : [];
      },
      applyPose(name, value) {
        calls.poseCalls.push({ name, value });
        return { applied: 1 };
      },
      resume() {
        calls.resumes += 1;
      },
      pause() {
        calls.pauses += 1;
      },
      dispose() {
        calls.disposed += 1;
        viewerState = 'disposed';
        return { geometries: 1, materials: 1, textures: 1 };
      },
      getStats() {
        return { state: viewerState };
      },
      get state() {
        return viewerState;
      },
    };
  };
  return { calls, factory };
}

test('stage: cardModelSpecFor 按 photoFamily 取 MODEL_ASSETS 底模，未知家族回退 a320', () => {
  assert.deepEqual(cardModelSpecFor({ photoFamily: 'a320' }), {
    family: 'a320',
    url: '/models/a320.glb',
    baseUrl: '/models/a320.glb',
    livery: false,
    scale: 1,
    label: 'Airbus A320',
    meta: { typeCode: null, airlineIcao: null, registration: null },
    pose: {
      onGround: false,
      altitudeM: null,
      verticalRateMps: null,
      speedKt: null,
    },
  });
  const b738 = cardModelSpecFor({ photoFamily: 'b738' });
  assert.equal(b738.family, 'b738');
  assert.equal(b738.url, '/models/csl/types/b738.glb');
  assert.equal(b738.baseUrl, '/models/csl/types/b738.glb');
  assert.equal(b738.livery, false);
  assert.equal(b738.scale, 1);
  for (const bad of [
    null,
    undefined,
    {},
    { photoFamily: '' },
    { photoFamily: 'no_such_family' },
  ]) {
    const spec = cardModelSpecFor(bad);
    assert.equal(spec.family, 'a320');
    assert.equal(spec.url, '/models/a320.glb');
    assert.equal(spec.scale, 1);
  }
});

test('stage: cardModelSpecFor 汇总 meta 与姿态输入（供 FSLTL 姿态联动使用）', () => {
  const spec = cardModelSpecFor({
    photoFamily: 'a320csl',
    typeCode: 'A320',
    airlineIcao: ' cca ',
    registration: 'B-1234',
    onGround: false,
    altitudeM: 9500,
    verticalRateMps: 0.5,
    speedKt: 447,
  });
  assert.deepEqual(spec.meta, {
    typeCode: 'A320',
    airlineIcao: 'CCA',
    registration: 'B-1234',
  });
  assert.deepEqual(spec.pose, {
    onGround: false,
    altitudeM: 9500,
    verticalRateMps: 0.5,
    speedKt: 447,
  });
});

test('stage: cardModelSpecFor 同航司有涂装 GLB 时用涂装，缺涂装/无 UV/无航司回退底模', () => {
  const cca = cardModelSpecFor({ photoFamily: 'a320csl', airlineIcao: 'CCA' });
  assert.equal(cca.family, 'a320csl');
  assert.equal(cca.url, '/models/liveries/a320csl/CCA.glb');
  assert.equal(cca.baseUrl, '/models/csl/types/a320csl.glb');
  assert.equal(cca.livery, true);
  assert.equal(cca.scale, 1);

  // 航司码大小写/空白归一
  const ces = cardModelSpecFor({ photoFamily: 'b738', airlineIcao: ' ces ' });
  assert.equal(ces.url, '/models/liveries/b738/CES.glb');
  assert.equal(ces.livery, true);

  // 清单里没有该家族 + 航司组合（a320csl 无 CSN 涂装）→ 底模
  const noPaint = cardModelSpecFor({ photoFamily: 'a320csl', airlineIcao: 'CSN' });
  assert.equal(noPaint.url, '/models/csl/types/a320csl.glb');
  assert.equal(noPaint.livery, false);

  // 选中态标了无贴图 → 即使有涂装文件也不发
  const noUvDetail = cardModelSpecFor({
    photoFamily: 'a320csl',
    airlineIcao: 'CCA',
    paintNoUv: true,
  });
  assert.equal(noUvDetail.url, '/models/csl/types/a320csl.glb');
  assert.equal(noUvDetail.livery, false);

  // 无 UV 家族本身就不发涂装（b787 家族底模 b789.glb）
  const noUvFamily = cardModelSpecFor({ photoFamily: 'b787', airlineIcao: 'CCA' });
  assert.equal(noUvFamily.url, '/models/b789.glb');
  assert.equal(noUvFamily.livery, false);
});

test('stage: 首次 show 才懒加载 viewer；同 URL 幂等；换机型重载；dispose 幂等', async () => {
  const { calls, factory } = makeFakeViewerFactory();
  let viewerImports = 0;
  const states = [];
  const stage = createFlightCardModelStage({
    container: {},
    loadViewer: async () => {
      viewerImports += 1;
      return { createFlightCardModelViewer: factory };
    },
    loadFsltl: loadNoFsltl,
    onState: (state) => states.push(state),
  });
  assert.equal(
    viewerImports,
    0,
    'createFlightCardModelStage 不能提前 import three',
  );
  assert.equal(stage.getState(), 'idle');

  const a320 = cardModelSpecFor({ photoFamily: 'a320' });
  const first = await stage.show(a320);
  assert.ok(first);
  assert.equal(viewerImports, 1);
  assert.equal(calls.created, 1);
  assert.equal(calls.options.reducedMotion, false);
  assert.deepEqual(calls.loads, [
    { url: '/models/a320.glb', scale: 1, poses: null, textureUrl: null },
  ]);
  assert.deepEqual(states, ['loading', 'ready']);
  assert.equal(stage.getState(), 'ready');

  // 同 URL+scale 再 show：不重复下载、不重复 loadModel，只 resume
  const resumesBefore = calls.resumes;
  const second = await stage.show(a320);
  assert.ok(second);
  assert.equal(calls.loads.length, 1);
  assert.equal(viewerImports, 1);
  assert.equal(calls.resumes, resumesBefore + 1);

  stage.hide();
  assert.equal(calls.pauses, 1);

  // 换机型：复用已有 viewer，只重新 loadModel
  const b738 = await stage.show(cardModelSpecFor({ photoFamily: 'b738' }));
  assert.ok(b738);
  assert.equal(calls.loads.length, 2);
  assert.equal(calls.loads[1].url, '/models/csl/types/b738.glb');
  assert.equal(viewerImports, 1);
  assert.equal(stage.getState(), 'ready');

  const d1 = stage.dispose();
  const d2 = stage.dispose();
  assert.deepEqual(d1, { geometries: 1, materials: 1, textures: 1 });
  assert.equal(d1, d2);
  assert.equal(calls.disposed, 1);
  assert.equal(stage.getState(), 'disposed');
  assert.equal(await stage.show(a320), null);
  assert.equal(calls.loads.length, 2);
});

test('stage: viewer 已创建但加载前 hide → 取消本次加载，下次 show 重新加载', async () => {
  const { calls, factory } = makeFakeViewerFactory();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const stage = createFlightCardModelStage({
    container: {},
    loadViewer: () => gate,
  });
  const pending = stage.show({ url: '/models/a320.glb', scale: 1 });
  stage.hide();
  release({ createFlightCardModelViewer: factory });
  assert.equal(await pending, null);
  assert.equal(calls.created, 0);
  assert.equal(calls.loads.length, 0);
  assert.equal(stage.getState(), 'idle');

  const retry = await stage.show({ url: '/models/a320.glb', scale: 1 });
  assert.ok(retry);
  assert.equal(calls.created, 1);
  assert.equal(calls.loads.length, 1);
  assert.equal(stage.getState(), 'ready');
  stage.dispose();
});

test('stage: 加载失败进入 error 并暴露原因，不抛异常；之后重试可恢复', async () => {
  const { calls, factory } = makeFakeViewerFactory();
  const states = [];
  const stage = createFlightCardModelStage({
    container: {},
    loadViewer: async () => ({ createFlightCardModelViewer: factory }),
    onState: (state) => states.push(state),
  });
  calls.failWith = new Error('GLB 404');
  const failed = await stage.show({ url: '/models/missing.glb', scale: 1 });
  assert.equal(failed, null);
  assert.equal(stage.getState(), 'error');
  assert.deepEqual(states, ['loading', 'error']);
  assert.match(stage.getStats().error, /GLB 404/);

  calls.failWith = null;
  const ok = await stage.show({ url: '/models/a320.glb', scale: 1 });
  assert.ok(ok);
  assert.equal(stage.getState(), 'ready');
  assert.equal(stage.getStats().error, null);
  stage.dispose();
});

test('stage: 涂装 GLB 加载失败自动回退同家族底模并 ready；两块都失败才 error', async () => {
  const { calls, factory } = makeFakeViewerFactory();
  const states = [];
  const stage = createFlightCardModelStage({
    container: {},
    loadViewer: async () => ({ createFlightCardModelViewer: factory }),
    loadFsltl: loadNoFsltl,
    onState: (state, info) =>
      states.push({ state, url: info?.url || null }),
  });
  const spec = cardModelSpecFor({ photoFamily: 'a320csl', airlineIcao: 'CCA' });
  assert.equal(spec.url, '/models/liveries/a320csl/CCA.glb');
  assert.equal(spec.baseUrl, '/models/csl/types/a320csl.glb');
  calls.failUrls.add(spec.url);
  const summary = await stage.show(spec);
  assert.ok(summary);
  assert.deepEqual(
    calls.loads.map((l) => l.url),
    ['/models/liveries/a320csl/CCA.glb', '/models/csl/types/a320csl.glb'],
  );
  assert.deepEqual(states, [
    { state: 'loading', url: '/models/liveries/a320csl/CCA.glb' },
    { state: 'loading', url: '/models/csl/types/a320csl.glb' },
    { state: 'ready', url: '/models/csl/types/a320csl.glb' },
  ]);
  assert.equal(stage.getState(), 'ready');
  assert.equal(stage.getStats().error, null);
  stage.dispose();

  // 涂装与底模都失败：error + 暴露最后一次原因
  const second = makeFakeViewerFactory();
  const failStates = [];
  const stage2 = createFlightCardModelStage({
    container: {},
    loadViewer: async () => ({ createFlightCardModelViewer: second.factory }),
    loadFsltl: loadNoFsltl,
    onState: (state) => failStates.push(state),
  });
  second.calls.failUrls.add(spec.url);
  second.calls.failUrls.add(spec.baseUrl);
  assert.equal(await stage2.show(spec), null);
  assert.equal(stage2.getState(), 'error');
  assert.deepEqual(failStates, ['loading', 'loading', 'error']);
  assert.match(stage2.getStats().error, /a320csl\.glb/);
  stage2.dispose();
});

test('stage: viewer 模块加载失败（WebGL 不可用）→ error；后续 show 可重新尝试', async () => {
  const { calls, factory } = makeFakeViewerFactory();
  let imports = 0;
  const states = [];
  const stage = createFlightCardModelStage({
    container: {},
    loadViewer: async () => {
      imports += 1;
      if (imports === 1) throw new Error('WebGL unavailable');
      return { createFlightCardModelViewer: factory };
    },
    onState: (state) => states.push(state),
  });
  assert.equal(await stage.show({ url: '/models/a320.glb', scale: 1 }), null);
  assert.equal(stage.getState(), 'error');
  assert.deepEqual(states, ['error']);
  assert.match(stage.getStats().error, /WebGL unavailable/);

  const ok = await stage.show({ url: '/models/a320.glb', scale: 1 });
  assert.ok(ok);
  assert.equal(imports, 2);
  assert.equal(calls.created, 1);
  assert.equal(stage.getState(), 'ready');
  stage.dispose();
});

test('stage: 宿主 onState 回调抛错不影响状态机', async () => {
  const { factory } = makeFakeViewerFactory();
  const stage = createFlightCardModelStage({
    container: {},
    loadViewer: async () => ({ createFlightCardModelViewer: factory }),
    onState: () => {
      throw new Error('host callback failed');
    },
  });
  const summary = await stage.show({ url: '/models/a320.glb', scale: 1 });
  assert.ok(summary);
  assert.equal(stage.getState(), 'ready');
  stage.dispose();
});

test('poses: 通道分组与 trackedPose 的起落架/襟翼公式逐值一致', () => {
  const groups = classifyPoseAnims([
    'l_gear',
    'r_gear',
    'c_gear',
    'GEAR_STEER',
    'custom_anim_GEAR_ANIMATION_POSITION_0_00',
    'custom_anim_TRAILING_EDGE_FLAPS_LEFT_PERCENT_12_pivot',
    'LEADING_EDGE_FLAPS_LEFT_PERCENT_01',
    'SLATS_LEFT',
    'SIM_ON_GROUND_03',
    'N1_blur_left',
  ]);
  assert.deepEqual(groups.gear, [
    'l_gear',
    'r_gear',
    'c_gear',
    'custom_anim_GEAR_ANIMATION_POSITION_0_00',
  ]);
  assert.deepEqual(groups.flaps, [
    'custom_anim_TRAILING_EDGE_FLAPS_LEFT_PERCENT_12_pivot',
  ]);
  assert.deepEqual(groups.slats, [
    'LEADING_EDGE_FLAPS_LEFT_PERCENT_01',
    'SLATS_LEFT',
  ]);

  const cases = [
    {
      grounded: false,
      altitudeM: 9500,
      verticalRateMps: 0.5,
      groundSpeedMs: 230,
      currentGear: 0,
    },
    {
      grounded: false,
      altitudeM: 1400,
      verticalRateMps: -3,
      groundSpeedMs: 120,
      currentGear: 0,
    },
    {
      grounded: false,
      altitudeM: 2000,
      verticalRateMps: 0,
      groundSpeedMs: 150,
      currentGear: 1,
    },
    {
      grounded: false,
      altitudeM: 2300,
      verticalRateMps: 0,
      groundSpeedMs: 150,
      currentGear: 1,
    },
    {
      grounded: true,
      altitudeM: 0,
      verticalRateMps: 0,
      groundSpeedMs: 0,
      currentGear: 0,
    },
    {
      grounded: false,
      altitudeM: 800,
      verticalRateMps: -4,
      groundSpeedMs: 100,
      currentGear: 0,
    },
  ];
  for (const c of cases) {
    assert.equal(gearPoseTarget(c), gearTargetFor(c), JSON.stringify(c));
    assert.equal(
      flapsPoseTarget({ grounded: c.grounded, altitudeM: c.altitudeM }),
      flapsTargetFor({ grounded: c.grounded, altitudeM: c.altitudeM }),
      JSON.stringify(c),
    );
  }

  const cruise = flightPoseTargets({
    onGround: false,
    altitudeM: 9500,
    verticalRateMps: 0.5,
    speedKt: 447,
  });
  assert.deepEqual(cruise, {
    grounded: false,
    altitudeM: 9500,
    gear: 0,
    flaps: 0,
  });
  const approach = flightPoseTargets({
    onGround: false,
    altitudeM: 300,
    verticalRateMps: -4,
    speedKt: 140,
  });
  assert.equal(approach.grounded, false);
  assert.equal(approach.gear, 1);
  assert.equal(approach.flaps, 0.3);
  const ground = flightPoseTargets({
    onGround: true,
    altitudeM: 0,
    verticalRateMps: 0,
    speedKt: 5,
  });
  assert.equal(ground.grounded, true);
  assert.equal(ground.gear, 1);
  assert.equal(ground.flaps, 0.6);
});

test('fsltlSpec: 常见机型解析到官方底模/航司图集/姿态表；未知机型返回 null', async () => {
  const { fsltlCardSpecFor, resolveCardNearFamily } = await import(
    '../src/three/flightCardModel/fsltlSpec.js'
  );
  assert.equal(resolveCardNearFamily({ typeCode: 'A320' }), 'a320');
  assert.equal(resolveCardNearFamily({ photoFamily: 'b738' }), 'b738');
  assert.equal(resolveCardNearFamily({ photoFamily: 'b787' }), 'b789');
  assert.equal(
    resolveCardNearFamily({ typeCode: 'ZZZZ', photoFamily: 'no_such' }),
    null,
  );

  const a320 = fsltlCardSpecFor({
    typeCode: 'A320',
    photoFamily: 'a320csl',
    airlineIcao: 'cca',
  });
  assert.deepEqual(a320, {
    nearFamily: 'a320',
    url: '/models/fsltl/official/A320.glb',
    posesUrl: '/models/fsltl/a320/a320.poses.json',
    textureUrl: '/models/fsltl/tex/a320_CCA.webp',
  });

  const b738 = fsltlCardSpecFor({
    typeCode: 'B738',
    photoFamily: 'b738',
    airlineIcao: 'CES',
    registration: 'B-5678',
  });
  assert.equal(b738.url, '/models/fsltl/official/B738.glb');
  assert.equal(b738.posesUrl, '/models/fsltl/b738/b738.poses.json');
  assert.equal(b738.textureUrl, '/models/fsltl/tex/b738_CES.webp');

  assert.equal(fsltlCardSpecFor({ typeCode: 'ZZZZ' }), null);
});

test('stage: FSLTL 候选优先加载（官方底模+poses+图集），按飞行阶段驱动起落架/襟翼且同机不重载', async () => {
  const { calls, factory } = makeFakeViewerFactory();
  calls.poseAnims = [
    'l_gear',
    'c_gear',
    'GEAR_STEER',
    'custom_anim_TRAILING_EDGE_FLAPS_LEFT_PERCENT_12_pivot',
    'LEADING_EDGE_FLAPS_LEFT_1',
    'SIM_ON_GROUND_03',
  ];
  const states = [];
  const poses = [];
  let posesLoaded = 0;
  const stage = createFlightCardModelStage({
    container: {},
    loadViewer: async () => ({ createFlightCardModelViewer: factory }),
    loadFsltl: async () => ({
      fsltlCardSpecFor: () => ({
        nearFamily: 'a320',
        url: '/models/fsltl/official/A320.glb',
        posesUrl: '/models/fsltl/a320/a320.poses.json',
        textureUrl: '/models/fsltl/tex/a320_CCA.webp',
      }),
    }),
    loadPoses: async (url) => {
      posesLoaded += 1;
      assert.equal(url, '/models/fsltl/a320/a320.poses.json');
      return { anims: { l_gear: {}, c_gear: {}, GEAR_STEER: {} } };
    },
    onState: (state, info) =>
      states.push({ state, url: info?.url || null }),
    onPose: (pose) => poses.push(pose),
  });

  const cruise = cardModelSpecFor({
    photoFamily: 'a320csl',
    typeCode: 'A320',
    airlineIcao: 'CCA',
    registration: 'B-1234',
    onGround: false,
    altitudeM: 9500,
    verticalRateMps: 0.5,
    speedKt: 447,
  });
  const summary = await stage.show(cruise);
  assert.ok(summary);
  assert.deepEqual(
    calls.loads.map((l) => l.url),
    ['/models/fsltl/official/A320.glb'],
  );
  assert.equal(calls.loads[0].textureUrl, '/models/fsltl/tex/a320_CCA.webp');
  assert.equal(calls.loads[0].scale, 1);
  assert.ok(calls.loads[0].poses, 'FSLTL 候选必须带 poses 对象');
  assert.equal(posesLoaded, 1);
  assert.deepEqual(states, [
    { state: 'loading', url: '/models/fsltl/official/A320.glb' },
    { state: 'ready', url: '/models/fsltl/official/A320.glb' },
  ]);
  // 巡航：gear=0、flaps=0；GEAR_STEER / SIM_ON_GROUND 不驱动
  const names = calls.poseCalls.map((c) => c.name);
  assert.ok(!names.includes('GEAR_STEER'));
  assert.ok(!names.includes('SIM_ON_GROUND_03'));
  assert.deepEqual(
    calls.poseCalls.filter((c) => c.name === 'l_gear').map((c) => c.value),
    [0],
  );
  assert.deepEqual(
    calls.poseCalls
      .filter((c) => c.name.includes('FLAPS'))
      .map((c) => c.value),
    [0, 0],
  );
  assert.deepEqual(poses.at(-1), { gear: 0, flaps: 0, anims: 4 });
  assert.equal(stage.getState(), 'ready');

  // 同一架飞机进入进近：不重新下载模型/姿态表，只重算姿态（gear=1, flaps=0.3）
  calls.poseCalls.length = 0;
  const approach = cardModelSpecFor({
    photoFamily: 'a320csl',
    typeCode: 'A320',
    airlineIcao: 'CCA',
    registration: 'B-1234',
    onGround: false,
    altitudeM: 300,
    verticalRateMps: -4,
    speedKt: 140,
  });
  const again = await stage.show(approach);
  assert.ok(again);
  assert.equal(calls.loads.length, 1);
  assert.equal(posesLoaded, 1);
  assert.deepEqual(poses.at(-1), { gear: 1, flaps: 0.3, anims: 4 });
  assert.ok(
    calls.poseCalls
      .filter((c) => c.name.includes('gear') && !c.name.includes('STEER'))
      .every((c) => c.value === 1),
  );
  assert.ok(
    calls.poseCalls
      .filter((c) => c.name.includes('FLAPS'))
      .every((c) => c.value === 0.3),
  );
  stage.dispose();
});

test('stage: FSLTL 姿态表拉取失败 → 回退旧涂装 GLB 且不抛异常', async () => {
  const { calls, factory } = makeFakeViewerFactory();
  const states = [];
  const stage = createFlightCardModelStage({
    container: {},
    loadViewer: async () => ({ createFlightCardModelViewer: factory }),
    loadFsltl: async () => ({
      fsltlCardSpecFor: () => ({
        nearFamily: 'a320',
        url: '/models/fsltl/official/A320.glb',
        posesUrl: '/models/fsltl/a320/a320.poses.json',
        textureUrl: null,
      }),
    }),
    loadPoses: async () => {
      throw new Error('poses 404');
    },
    onState: (state, info) =>
      states.push({ state, url: info?.url || null }),
  });
  const spec = cardModelSpecFor({
    photoFamily: 'a320csl',
    typeCode: 'A320',
    airlineIcao: 'CCA',
  });
  const summary = await stage.show(spec);
  assert.ok(summary);
  assert.deepEqual(
    calls.loads.map((l) => l.url),
    ['/models/liveries/a320csl/CCA.glb'],
  );
  assert.equal(calls.loads[0].poses, null);
  assert.equal(calls.loads[0].textureUrl, null);
  assert.deepEqual(states, [
    { state: 'loading', url: '/models/fsltl/official/A320.glb' },
    { state: 'loading', url: '/models/liveries/a320csl/CCA.glb' },
    { state: 'ready', url: '/models/liveries/a320csl/CCA.glb' },
  ]);
  assert.equal(stage.getState(), 'ready');
  stage.dispose();
});

/* ───────────────────── 模块边界护栏 ───────────────────── */

test('边界：纯函数模块与 stage 不静态 import three/cesium；viewer 只 import three 不 import cesium', () => {
  for (const file of [
    'fit.js',
    'retarget.js',
    'dispose.js',
    'poses.js',
    'fsltlSpec.js',
    'stage.js',
  ]) {
    const text = readSrc(`src/three/flightCardModel/${file}`);
    assert.doesNotMatch(
      text,
      /from\s+['"](?:three|cesium)(?:\/[^'"]*)?['"]/,
      `${file} 不能静态 import three/cesium`,
    );
  }
  const stage = readSrc('src/three/flightCardModel/stage.js');
  assert.match(stage, /import\(['"]\.\/viewer\.js['"]\)/);
  const card = readSrc('src/ui/flightDetailCard.js');
  assert.match(card, /flightCardModel\/stage\.js/);
  assert.doesNotMatch(
    card,
    /from\s+['"]three(?:\/[^'"]*)?['"]|flightCardModel\/viewer\.js/,
    '详情卡主 chunk 不能直接静态 import three / viewer.js',
  );
  const viewer = readSrc('src/three/flightCardModel/viewer.js');
  assert.match(viewer, /from\s+['"]three['"]/);
  assert.doesNotMatch(viewer, /from\s+['"]cesium/);
  assert.match(viewer, /three\/addons\/loaders\/GLTFLoader\.js/);
  assert.match(viewer, /three\/addons\/controls\/OrbitControls\.js/);
});
