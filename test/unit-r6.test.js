/**
 * R6 单测：选中态涂装旁路（selectedPaintModelSpec）与 P1-11 未选中保护共存。
 * 真断言：近似机型选中取家族涂装且标 approximate；未选中仍中性底漆；
 * 无 UV 家族选中也不套涂装；几何/锚点与未选中规格完全一致。
 * 另含补全队列：被跟踪目标的 priority 请求应把已在队中的 ambient 任务提到队首。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  civilAircraftModelSpec,
  nearModelSpec,
  selectedPaintModelSpec,
} from '../src/layers/flights/modelSpec.js';
import {
  isNoUvFamily,
  setLiveryAssetsAbsent,
} from '../src/data/liveryRegistry.js';
import {
  airlineFromCallsign,
  airlineLiveryCode,
} from '../src/domain/airlineRegistry.js';
import { createEnrichmentQueue } from '../src/layers/flights/state/enrichmentQueue.js';
import { createEnrichment } from '../src/layers/flights/enrichment.js';

const APPROX = { klass: 'airliner', typeCode: 'C919', airlineIcao: 'CCA' };
// B789 now resolves to the exact FR24 787-9 hull, which has TEXCOORD_0.
// Keep this no-UV fixture on a type that still falls back to the b787 base hull.
const NOUV = { klass: 'widebody', typeCode: 'B78X', airlineIcao: 'CCA' };

test('R22 近景底模无该航司整机涂装时保留近景几何', () => {
  const far = civilAircraftModelSpec({
    klass: 'airliner',
    typeCode: 'B738',
    airlineIcao: 'AAL',
  });
  assert.equal(far.livery, true);
  const near = nearModelSpec(far, {
    klass: 'airliner',
    typeCode: 'B738',
    airlineIcao: 'AAL',
  });
  // 近景没有 AAL 的 baked GLB，但官方底模 + FSLTL 贴图仍在近景渲染，
  // 不能因为远景有整机涂装就退回远景（会丢失起落架/襟翼节点）。
  // 近景底模必须用与 FSLTL 外部贴图 UV 同源的官方底模（wide 底模会整机发白）。
  assert.ok(near);
  assert.equal(near.url, '/models/fsltl/official/B738.glb');
  assert.equal(near.baseUrl, '/models/fsltl/official/B738.glb');
  assert.equal(near.liveryTex, '/models/fsltl/tex/b738_AAL.webp');
  assert.equal(near.livery, true);
});

test('R23 整机 FSLTL 涂装优先于远景静态壳', () => {
  // SVA 在远景老树里有 b789/SVA.glb（单节点静态壳），FSLTL 侧也有
  // b789/liveries/SVA.glb（352 节点 + 姿态通道）。近景必须选后者，
  // 否则起落架/襟翼没有可驱动节点。
  const meta = { klass: 'widebody', typeCode: 'B789', airlineIcao: 'SVA' };
  const far = civilAircraftModelSpec(meta);
  assert.equal(far.livery, true);
  const near = nearModelSpec(far, meta);
  assert.ok(near);
  assert.equal(near.url, '/models/fsltl/b789/liveries/SVA.glb');
  assert.equal(near.livery, true);
  assert.equal(near.blendAmount, 0);
});

test('R6 未选中近似机型保持 P1-11 中性底漆', () => {
  const spec = civilAircraftModelSpec(APPROX);
  assert.equal(spec.exact, false);
  assert.equal(spec.livery, false);
  assert.equal(spec.url, spec.baseUrl);
});

test('R22 未选中同厂近似机型取同航司家族涂装', () => {
  const spec = civilAircraftModelSpec({
    klass: 'airliner',
    typeCode: 'A20N',
    airlineIcao: 'CCA',
  });
  assert.equal(spec.exact, false);
  assert.equal(spec.approximate, true);
  assert.equal(spec.livery, true);
  assert.ok(spec.url.includes('/liveries/'));
  assert.ok(spec.url.endsWith('/CCA.glb'));
});

test('R6 选中近似机型取同家族涂装并标 approximate', () => {
  const sel = selectedPaintModelSpec(APPROX);
  const base = civilAircraftModelSpec(APPROX);
  assert.equal(sel.exact, false);
  assert.equal(sel.approximate, true);
  assert.equal(sel.livery, true);
  assert.ok(sel.url.includes('/liveries/'));
  assert.ok(sel.url.includes('/CCA.glb'));
  assert.notEqual(sel.url, base.url);
  // 几何/锚点/腹部高度与未选中规格同源，不得因旁路改变。
  assert.equal(sel.bellyM, base.bellyM);
  assert.equal(sel.nativeRadiusM, base.nativeRadiusM);
  assert.deepEqual(sel.visualCenterNative, base.visualCenterNative);
  assert.deepEqual(sel.trailAnchorNative, base.trailAnchorNative);
});

test('R6 无 UV 家族选中仍底漆 + noUv 标记', () => {
  const sel = selectedPaintModelSpec(NOUV);
  assert.equal(isNoUvFamily(sel.modelKey), true);
  assert.equal(sel.noUv, true);
  assert.equal(sel.livery, false);
  assert.equal(sel.url, sel.baseUrl);
});

test('R6 选中但航司无资产：中性底漆，不借别家航司', () => {
  // 默认不允许 guess：ZZZ 没有任何同航司涂装时，保持中性机体，绝不把
  // 别的航司的尾翼颜色贴到这架飞机上。
  const sel = selectedPaintModelSpec({ ...APPROX, airlineIcao: 'ZZZ' });
  assert.equal(sel.livery, false);
  assert.equal(sel.liveryGuess, false);
  assert.equal(sel.selectedBase, true);
  assert.equal(sel.url, sel.baseUrl);
});

test('R6 显式 allowGuess 才保留同家族示意涂装', () => {
  // 旧 C2 路径保留为显式 opt-in，不再作为默认兜底。
  const sel = selectedPaintModelSpec(
    { ...APPROX, airlineIcao: 'ZZZ' },
    { allowGuess: true },
  );
  assert.equal(sel.livery, true);
  assert.equal(sel.liveryGuess, true);
  assert.ok(sel.url.includes('/liveries/'));
});

test('R6 运行态：QXE 呼号前缀直接命中 Horizon 自有 CRJ7 涂装', () => {
  assert.equal(airlineFromCallsign('QXE123')?.icao, 'QXE');
  assert.equal(airlineLiveryCode('QXE123'), 'QXE');
  const sel = selectedPaintModelSpec({
    klass: 'airliner',
    typeCode: 'CRJ7',
    callsign: 'QXE123',
  });
  assert.equal(sel.modelKey, 'crj7');
  assert.match(sel.url, /\/liveries\/crj7\/QXE\.glb$/);
  assert.equal(sel.liveryGuess, false);
});

test('R6 运行态：两字码 IATA 呼号 CA1234 解析为 CCA', () => {
  assert.equal(airlineFromCallsign('CA1234')?.icao, 'CCA');
  assert.equal(airlineLiveryCode('CA1234'), 'CCA');
});

test('R6 运行态：未知三字码不再涂成别家航司', () => {
  const sel = selectedPaintModelSpec({
    klass: 'airliner',
    typeCode: 'CRJ7',
    callsign: 'ZZZ123',
  });
  assert.equal(sel.modelKey, 'crj7');
  assert.equal(sel.livery, false);
  assert.equal(sel.liveryGuess, false);
  assert.equal(sel.url, sel.baseUrl);
});

test('R6/C2 资产树整株缺失：底漆白模兜底，不编造涂装 URL', () => {
  // 保留旧断言真正要守的不变量：无资产可用时不得编造 URL。
  setLiveryAssetsAbsent(true);
  try {
    const sel = selectedPaintModelSpec({ ...APPROX, airlineIcao: 'ZZZ' });
    assert.equal(sel.livery, false);
    assert.equal(sel.selectedBase, true);
    assert.equal(sel.approximate, true);
    assert.equal(sel.url, sel.baseUrl);
  } finally {
    setLiveryAssetsAbsent(false);
  }
});

test('R6 精确机型选中与未选中 URL 一致（旁路不改变精确决策）', () => {
  const meta = { klass: 'airliner', typeCode: 'A320', airlineIcao: 'CCA' };
  const sel = selectedPaintModelSpec(meta);
  const base = civilAircraftModelSpec(meta);
  assert.equal(base.exact, true);
  assert.equal(sel.approximate, false);
  assert.equal(sel.url, base.url);
});

test('A35K 使用专用 A350-1000 机体与 Qatar 涂装', () => {
  const base = civilAircraftModelSpec({
    klass: 'widebody',
    typeCode: 'A35K',
    airlineIcao: null,
  });
  assert.equal(base.exact, true);
  assert.equal(base.modelKey, 'a35k');
  assert.equal(base.baseUrl, '/models/csl/types/a35k.glb');
  assert.equal(base.bellyM, 7.6537);
  assert.equal(base.nativeRadiusM, 49.7141);
  assert.deepEqual(base.trailAnchorNative, [36.31751, -4.43747, 0]);

  const qtr = civilAircraftModelSpec({
    klass: 'widebody',
    typeCode: 'A35K',
    airlineIcao: 'QTR',
  });
  assert.equal(qtr.livery, true);
  assert.equal(qtr.url, '/models/liveries/a35k/QTR.glb');

  const selected = selectedPaintModelSpec({
    klass: 'widebody',
    typeCode: 'A35K',
    airlineIcao: 'QTR',
  });
  assert.equal(selected.url, '/models/liveries/a35k/QTR.glb');
  assert.equal(selected.liveryGuess, false);
  assert.equal(selected.selectedBase, false);
});

test('R6 被跟踪目标的补全提升到队首', () => {
  const q = createEnrichmentQueue({ ambientBudget: 10 });
  q.queue.push(
    { key: 'ambient-a' },
    { key: 'tracked-t' },
    { key: 'ambient-b' },
  );

  q.promote('tracked-t');
  assert.deepEqual(
    q.queue.map((job) => job.key),
    ['tracked-t', 'ambient-a', 'ambient-b'],
  );

  // 已在队首、或 key 不存在时保持原顺序；active 任务不在 queue 里也不应报错。
  q.promote('tracked-t');
  q.promote('missing');
  assert.deepEqual(
    q.queue.map((job) => job.key),
    ['tracked-t', 'ambient-a', 'ambient-b'],
  );
});

test('R6 已入队 ambient 任务收到 priority 请求会被提升并带 icao24', () => {
  const q = createEnrichmentQueue({ ambientBudget: 10 });
  const controller = new AbortController();
  const flightState = {
    lifetime: { signal: controller.signal },
    enrichment: q,
    store: { records: { data: new Map() }, feed: { _source: {} } },
    tracking: { icao: 'abc123' },
  };
  const enr = createEnrichment({
    flightState,
    services: {},
    parts: {},
    layer: {},
    resolveAsset: () => {},
  });

  // 占满 4 个 in-flight 槽，保证任务留在队列里可被检查，不触发真实请求。
  q.active = 4;
  enr._enqueueEnrich('t:abc123', { kind: 'type' }, () => {}, false, 'abc123');
  enr._enqueueEnrich('r:CCA6978', { kind: 'route' }, () => {}, false, 'abc123');
  enr._enqueueEnrich('t:abc123', { kind: 'type' }, () => {}, true, 'abc123');

  assert.deepEqual(
    q.queue.map((job) => job.key),
    ['t:abc123', 'r:CCA6978'],
  );
  assert.equal(q.queue[0].icao24, 'abc123');
});
