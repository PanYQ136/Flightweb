import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AIRCRAFT_LIGHTS,
  AIRFRAME_BOUNDS,
  anchorsForFamily,
  genericLightAnchors,
} from '../src/layers/flights/aircraftLightAnchors.js';
import {
  isNearModel,
  landingLightsFor,
  lightOn,
} from '../src/layers/flights/aircraftLightRig.js';
import {
  familyFromModelUrl,
  normalizeFamilyKey,
} from '../src/layers/flights/aircraftLightRig.js';

// sf34 的 CSL 帧轴特殊（x 展向 / y 垂向 / z 前向），不与 FSLTL 成品 bounds
// 共用校验；其余族必须把灯点夹回真实机体范围。
const SKIP = new Set(['sf34']);

test('fighter asset resolves to the f15 light table', () => {
  assert.equal(familyFromModelUrl('/models/f15.glb'), 'f15');
  const anchors = anchorsForFamily('f15');
  assert.equal(anchors.length, 11);
  const left = anchors.find((def) => def.id === 'nav-left');
  const right = anchors.find((def) => def.id === 'nav-right');
  assert.ok(Math.abs(left.p[0] + 13.05 * 0.49) < 0.02);
  assert.ok(Math.abs(right.p[0] - 13.05 * 0.49) < 0.02);
});

test('military families use real wingspan anchors, not generic sphere', () => {
  for (const [family, span, length, height] of [
    ['f16', 9.96, 15.0, 5.6],
    ['f22', 13.56, 18.9, 5.08],
    ['su27', 14.7, 21.94, 5.93],
    ['b52', 56.4, 48.5, 12.4],
    ['mq9', 20.1, 11.7, 3.8],
  ]) {
    const anchors = anchorsForFamily(family);
    assert.equal(anchors.length, 11, `${family} light count`);
    const left = anchors.find((def) => def.id === 'nav-left');
    const right = anchors.find((def) => def.id === 'nav-right');
    assert.ok(Math.abs(left.p[0] + span * 0.49) < 0.02, `${family} left`);
    assert.ok(Math.abs(right.p[0] - span * 0.49) < 0.02, `${family} right`);
    const tail = anchors.find((def) => def.id === 'nav-tail');
    assert.ok(Math.abs(tail.p[2] + length * 0.47) < 0.05, `${family} tail z`);
    assert.ok(
      tail.p[1] > 0 && tail.p[1] < height * 0.98,
      `${family} tail y`,
    );
  }
});

test('every old CSL filename resolves to its own 11-light table', () => {
  const stems = [
    'a318',
    'a320csl',
    'a342',
    'a345',
    'a35k',
    'at42',
    'at72',
    'b463',
    'b737csl',
    'b74f',
    'b773',
    'be20',
    'c150',
    'c172csl',
    'c421',
    'crj2',
    'dc10',
    'e135',
    'e195',
    'f100',
    'f28',
    'f50',
    'f70',
    'h25b',
    'js41',
    'lj45',
    'md11',
    'md83',
    'md90',
    'sb20',
  ];
  for (const stem of stems) {
    const family = familyFromModelUrl(`/models/csl/types/${stem}.glb`);
    assert.ok(family, `${stem} unresolved`);
    const anchors = anchorsForFamily(family);
    assert.equal(anchors?.length, 11, `${stem} -> ${family} light count`);
  }
});

test('corrected anchors stay inside every airframe', () => {
  for (const family of Object.keys(AIRCRAFT_LIGHTS)) {
    const bounds = AIRFRAME_BOUNDS[family];
    if (!bounds || SKIP.has(family)) continue;
    const anchors = anchorsForFamily(family);
    for (const def of anchors) {
      const [x, y, z] = def.p;
      assert.ok(
        y >= bounds.bottom - 0.2 && y <= bounds.top + 0.2,
        `${family}/${def.id} y=${y} outside`,
      );
      assert.ok(
        z >= bounds.tail - 0.2 && z <= bounds.nose + 0.2,
        `${family}/${def.id} z=${z} outside`,
      );
      assert.ok(Number.isFinite(x), `${family}/${def.id} x invalid`);
    }
  }
});

test('tail, beacon and landing anchors use the real airframe extents', () => {
  for (const family of Object.keys(AIRFRAME_BOUNDS)) {
    if (SKIP.has(family)) continue;
    const bounds = AIRFRAME_BOUNDS[family];
    const height = bounds.top - bounds.bottom;
    const length = bounds.nose - bounds.tail;
    const anchors = anchorsForFamily(family);
    const byId = new Map(anchors.map((def) => [def.id, def]));

    const tail = byId.get('nav-tail').p;
    assert.ok(
      Math.abs(tail[1] - (bounds.bottom + height * 0.28)) < 0.6,
      `${family} tail cone y`,
    );
    assert.ok(tail[2] <= bounds.tail + length * 0.12, `${family} tail forward`);

    const beaconTail = byId.get('beacon-tail-l').p;
    assert.ok(
      beaconTail[2] <= bounds.tail + length * 0.35,
      `${family} beacon z`,
    );
    assert.ok(
      beaconTail[1] >= bounds.bottom + height * 0.82,
      `${family} beacon y (fin top)`,
    );

    const belly = byId.get('beacon-belly-l').p;
    assert.ok(belly[1] <= bounds.bottom + height * 0.3, `${family} belly`);

    const landing = byId.get('landing-left').p;
    assert.ok(landing[2] >= bounds.nose - length * 0.3, `${family} landing z`);
    assert.ok(
      landing[1] <= bounds.bottom + height * 0.35,
      `${family} landing y`,
    );
  }
});

test('navigation and strobe lights keep aviation left/right signs', () => {
  for (const family of Object.keys(AIRCRAFT_LIGHTS)) {
    if (SKIP.has(family)) continue;
    const byId = new Map(anchorsForFamily(family).map((def) => [def.id, def]));
    for (const [leftId, rightId] of [
      ['nav-left', 'nav-right'],
      ['strobe-left', 'strobe-right'],
    ]) {
      assert.ok(byId.get(leftId).p[0] < 0, `${family} ${leftId} not left`);
      assert.ok(byId.get(rightId).p[0] > 0, `${family} ${rightId} not right`);
      assert.ok(
        Math.abs(
          Math.abs(byId.get(leftId).p[0]) - Math.abs(byId.get(rightId).p[0]),
        ) < 0.6,
        `${family} ${leftId}/${rightId} asymmetric`,
      );
    }
  }
});

test('anchorsForFamily does not mutate the shared table', () => {
  const before = JSON.stringify(AIRCRAFT_LIGHTS.a306);
  anchorsForFamily('a306');
  assert.equal(JSON.stringify(AIRCRAFT_LIGHTS.a306), before);
});

test('FSLTL models are detected even when Cesium drops model.url', () => {
  for (const model of [
    { url: '/models/fsltl/a20n/a20n-wide.glb' },
    { _gevModelUrl: '/models/fsltl/a20n/a20n-wide.glb' },
    { _gevSpecKey: '/models/fsltl/b789/b789-wide.glb@1' },
  ]) {
    assert.equal(isNearModel(model), true);
  }
  assert.equal(isNearModel({ url: '/models/a320/CCA.glb' }), false);
  assert.equal(isNearModel(null), false);
});

test('legacy CSL filenames resolve to a light family', () => {
  const names = [
    'a310',
    'a330',
    'a340',
    'b717',
    'b757',
    'b767',
    'b777',
    'bae146',
    'crj',
    'dash8',
    'do328',
    'ejet',
    'erj',
    'l410',
    'sf34',
  ];
  for (const name of names) {
    const family = familyFromModelUrl(`/models/csl/${name}.glb`);
    assert.ok(family, `${name} has no family`);
    assert.ok(AIRCRAFT_LIGHTS[family], `${name} -> ${family} has no anchors`);
  }
  assert.equal(normalizeFamilyKey('A330'), 'a332');
  assert.equal(normalizeFamilyKey('B77W'), 'b772');
  assert.equal(normalizeFamilyKey('E190'), 'e190');
  assert.equal(normalizeFamilyKey('nonsense'), null);
});

test('derived legacy anchors cover the real airframe envelope', () => {
  for (const family of ['a310', 'b757', 'bae146', 'do328', 'l410']) {
    const anchors = anchorsForFamily(family);
    assert.equal(anchors.length, 11, `${family} light count`);
    const ids = new Set(anchors.map((def) => def.id));
    assert.ok(ids.has('nav-tail'));
    assert.ok(ids.has('beacon-belly-l'));
    assert.ok(ids.has('landing-right'));
    for (const def of anchors) {
      assert.ok(Number.isFinite(def.p[0]), `${family}/${def.id} x`);
      assert.ok(Number.isFinite(def.p[1]), `${family}/${def.id} y`);
      assert.ok(Number.isFinite(def.p[2]), `${family}/${def.id} z`);
    }
  }
});

test('unknown families still get a bounded generic light rig', () => {
  const anchors = genericLightAnchors(20);
  assert.equal(anchors.length, 9, 'generic light count');
  const ids = new Set(anchors.map((def) => def.id));
  for (const id of [
    'nav-left',
    'nav-right',
    'nav-tail',
    'beacon-belly',
    'beacon-tail',
    'strobe-left',
    'strobe-right',
    'landing-left',
    'landing-right',
  ])
    assert.ok(ids.has(id), `missing ${id}`);
  for (const def of anchors) {
    // 源 glTF 坐标：x 展向、y 上、z 前。所有点必须落在包围球内，
    // 未登记族也不允许把灯甩到机身外。
    const radius = Math.hypot(...def.p);
    assert.ok(radius <= 20.01, `${def.id} r=${radius}`);
  }
  assert.ok(anchors.find((d) => d.id === 'nav-left').p[0] < 0);
  assert.ok(anchors.find((d) => d.id === 'nav-right').p[0] > 0);
  // 半径无效时明确返回 null，让调用方继续等 model.ready，而不是造一组
  // 半径为 0 的重叠灯点。
  assert.equal(genericLightAnchors(0), null);
  assert.equal(genericLightAnchors(NaN), null);
});

test('strobe is off on ground and landing lights follow approach', () => {
  // 地面：频闪关、着陆灯亮（滑行也要可见）。
  assert.equal(
    lightOn('strobe', { onGround: true, landingLights: true }),
    false,
  );
  assert.equal(
    lightOn('landing', { onGround: true, landingLights: true }),
    true,
  );
  // 巡航：频闪开、着陆灯关。
  assert.equal(
    lightOn('strobe', { onGround: false, landingLights: false }),
    true,
  );
  assert.equal(
    lightOn('landing', { onGround: false, landingLights: false }),
    false,
  );
  // 进近：频闪开、着陆灯亮。
  assert.equal(
    lightOn('strobe', { onGround: false, landingLights: true }),
    true,
  );
  assert.equal(
    lightOn('landing', { onGround: false, landingLights: true }),
    true,
  );
  // 航行灯/信标不受地面门禁影响。
  assert.equal(
    lightOn('steady', { onGround: true, landingLights: false }),
    true,
  );
  assert.equal(
    lightOn('beacon', { onGround: true, landingLights: false }),
    true,
  );
});

test('landing lights only trust finite approach altitude', () => {
  assert.equal(landingLightsFor({ onGround: true }), true);
  assert.equal(landingLightsFor({ altitude: 917 }), true);
  assert.equal(landingLightsFor({ altitude: 2999 }), true);
  assert.equal(landingLightsFor({ altitude: 3000 }), false);
  assert.equal(landingLightsFor({ altitude: 11000 }), false);
  // 缺高度的 handoff 帧不允许凭空点亮着陆灯。
  assert.equal(landingLightsFor({}), false);
  assert.equal(landingLightsFor(null), false);
  assert.equal(landingLightsFor({ altitude: Number.NaN }), false);
});
