import test from 'node:test';
import assert from 'node:assert/strict';
import {
  readFileSync,
  readdirSync,
  existsSync,
  openSync,
  readSync,
  closeSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MODEL_ASSETS, AIRCRAFT_TYPES } from '../src/domain/aircraftType.js';
import { AIRLINES } from '../src/domain/airlineRegistry.js';
import { isNoUvFamily } from '../src/data/liveryRegistry.js';
import {
  FSLTL_NEAR_ENABLED,
  hasNearAssets,
  isNearTierEnabled,
  nearLiveryTexUrl,
  nearLiveryUrl,
  nearModelUrl,
  nearPosesUrl,
  liveryPosesUrl,
} from '../src/layers/flights/assets/nearAssets.js';
import OFFICIAL_BASE_TYPES from '../src/layers/flights/assets/fsltlOfficialBases.json';
import {
  registrationLookup,
  setRegistrationIndex,
} from '../src/layers/flights/assets/fsltlNearExtra.js';
import { nearModelSpec } from '../src/layers/flights/modelSpec.js';
import { waitForCesiumRuntime } from '../src/adapter/cesium/runtime.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REGISTRY = path.join(ROOT, 'data', 'model-assets.json');
const UV_AUDIT = path.join(ROOT, 'data', 'glb-uv-audit.json');
const LOGO_DIR = path.join(ROOT, 'public', 'assets', 'logos');

test('model registry JSON and generated table stay identical', () => {
  const doc = JSON.parse(readFileSync(REGISTRY, 'utf8'));
  assert.equal(doc.schemaVersion, 1);
  assert.deepEqual(MODEL_ASSETS, doc.models);
  assert.equal(Object.keys(MODEL_ASSETS).length, 94);
  assert.ok(Object.isFrozen(MODEL_ASSETS));
  assert.ok(Object.isFrozen(MODEL_ASSETS.a320));
});

const HAS_MODEL_ASSETS = existsSync(path.join(ROOT, 'public', 'models'));
const REG_INDEX_FILE = path.join(
  ROOT,
  'public',
  'models',
  'fsltl',
  'reg-index.json',
);
const HAS_REG_INDEX = existsSync(REG_INDEX_FILE);
const ABSENT_ASSET_SKIP =
  'public/models 不在源码仓库（受限模型/贴图；本地 D:\\FlightWeb 或资产包恢复后生效）';

test(
  'every registry model resolves to a real GLB with a valid header',
  { skip: HAS_MODEL_ASSETS ? false : ABSENT_ASSET_SKIP },
  () => {
    const doc = JSON.parse(readFileSync(REGISTRY, 'utf8'));
    for (const [key, model] of Object.entries(doc.models)) {
      const file = path.join(ROOT, 'public', model.url.replace(/^\//, ''));
      assert.ok(existsSync(file), `${key} missing ${model.url}`);
      const size = statSync(file).size;
      assert.ok(size > 1024, `${key} file too small (${size}B)`);
      const fd = openSync(file, 'r');
      try {
        const head = Buffer.alloc(12);
        readSync(fd, head, 0, 12, 0);
        assert.equal(head.toString('ascii', 0, 4), 'glTF', `${key} bad magic`);
        assert.equal(head.readUInt32LE(4), 2, `${key} bad glTF version`);
        assert.equal(
          head.readUInt32LE(8),
          size,
          `${key} header length mismatch`,
        );
      } finally {
        closeSync(fd);
      }
    }
  },
);

test('exact type flags never point at an inherited family base', () => {
  const types = Object.entries(AIRCRAFT_TYPES);
  assert.equal(types.length, 252);
  for (const [code, type] of types) {
    if (!type.exact) continue;
    assert.equal(
      type.geometrySource,
      'dedicated',
      `${code} is exact without a dedicated geometry source`,
    );
    assert.ok(
      type.model && MODEL_ASSETS[type.model],
      `${code} is exact but its model asset is missing`,
    );
  }
  for (const code of ['A21N', 'B735', 'B38M', 'B78X', 'E175', 'DH8A', 'B778']) {
    assert.equal(
      AIRCRAFT_TYPES[code].exact,
      false,
      `${code} must be approximate`,
    );
  }
  assert.equal(AIRCRAFT_TYPES.B736.exact, true);
  assert.equal(AIRCRAFT_TYPES.B736.geometrySource, 'dedicated');
  for (const code of ['B741', 'B742', 'B743']) {
    assert.equal(AIRCRAFT_TYPES[code].model, 'b744');
    assert.equal(AIRCRAFT_TYPES[code].exact, false);
  }
  for (const code of ['AT72', 'AT75', 'AT76'])
    assert.equal(AIRCRAFT_TYPES[code].model, 'at72');
});

test('every textured primitive without UV is still blocked by its family', () => {
  const audit = JSON.parse(readFileSync(UV_AUDIT, 'utf8'));
  assert.equal(audit.errors.length, 0);
  for (const [family, row] of Object.entries(audit.families)) {
    if (row.unsafeFiles > 0) {
      assert.equal(
        isNoUvFamily(family),
        true,
        `${family} has ${row.unsafeFiles} unsafe livery GLBs but is not blocked`,
      );
    }
  }
});

test('every declared airline logo is published under the Vite public dir', () => {
  const files = readdirSync(LOGO_DIR).filter((name) => name.endsWith('.png'));
  assert.equal(files.length, Object.keys(AIRLINES).length);
  for (const icao of Object.keys(AIRLINES)) {
    assert.ok(
      existsSync(path.join(LOGO_DIR, `${icao}.png`)),
      `missing public logo for ${icao}`,
    );
  }
});

test('Cesium runtime gate resolves an existing global without waiting', async () => {
  const win = { Cesium: { Scene: {} } };
  assert.equal(await waitForCesiumRuntime({ win }), win.Cesium);
});

test('Cesium runtime gate rejects a missing script tag', async () => {
  await assert.rejects(
    waitForCesiumRuntime({
      win: { Cesium: null, document: { querySelector: () => null } },
    }),
    /script tag not found/,
  );
});

test('Cesium runtime gate times out without a global', async () => {
  const script = new globalThis.EventTarget();
  await assert.rejects(
    waitForCesiumRuntime({
      win: { Cesium: null, document: { querySelector: () => script } },
      timeoutMs: 40,
      intervalMs: 5,
    }),
    /did not load within/,
  );
});

test('Cesium runtime gate waits for the module boot ready event', async () => {
  const script = new globalThis.EventTarget();
  const win = Object.assign(new globalThis.EventTarget(), {
    Cesium: null,
    document: { querySelector: () => script },
  });
  const gate = waitForCesiumRuntime({ win, timeoutMs: 1000, intervalMs: 1000 });
  // A module script's load fires before its dynamic import resolves; it must
  // not reject the gate or settle it without a global.
  script.dispatchEvent(new globalThis.Event('load'));
  await Promise.resolve();
  assert.equal(win.Cesium, null);
  win.Cesium = { Scene: {} };
  win.dispatchEvent(new globalThis.Event('cesium-runtime-ready'));
  assert.equal(await gate, win.Cesium);
});

test('Cesium runtime gate rejects on the module boot error event', async () => {
  const script = new globalThis.EventTarget();
  const win = Object.assign(new globalThis.EventTarget(), {
    Cesium: null,
    document: { querySelector: () => script },
  });
  const gate = waitForCesiumRuntime({ win, timeoutMs: 1000, intervalMs: 1000 });
  win.__cesiumRuntimeError = 1;
  win.dispatchEvent(new globalThis.Event('cesium-runtime-error'));
  await assert.rejects(gate, /failed to load/);
});

test('FSLTL near assets are enabled after acceptance', () => {
  assert.equal(FSLTL_NEAR_ENABLED, true);
  assert.equal(isNearTierEnabled(), true);
  assert.equal(nearModelUrl('b789'), '/models/fsltl/b789/b789-wide.glb');
  assert.equal(
    nearLiveryUrl('b789', 'CCA'),
    '/models/fsltl/b789/liveries/CCA.glb',
  );
  // 注册号专属整机必须优先于航司通用 GLB（含 reg-index 只给通用码的情况）。
  assert.equal(
    nearLiveryUrl('b789', 'ANZ', 'ZK-ZNE'),
    '/models/fsltl/b789/liveries/ANZ_BL.glb',
  );
  assert.equal(
    nearLiveryUrl('b789', 'QFA', 'VH-ZND'),
    '/models/fsltl/b789/liveries/QFA_2.glb',
  );
  assert.equal(
    nearLiveryUrl('b789', 'QFA', 'VH-ZNJ'),
    '/models/fsltl/b789/liveries/QFA_100.glb',
  );
  assert.equal(
    nearLiveryUrl('b789', 'LOT', 'SP-LSC'),
    '/models/fsltl/b789/liveries/LOT_INDEPENDENCE.glb',
  );
  assert.equal(
    nearLiveryUrl('b789', 'RXI', 'HZ-RXAK'),
    '/models/fsltl/b789/liveries/RXI_INDIGO.glb',
  );
  assert.equal(
    nearLiveryTexUrl('b789', 'CCA'),
    '/models/fsltl/tex/b789_CCA.png',
  );
  // 变体后缀必须精确命中，不能先截断成 base 后返回 null。
  assert.equal(
    nearLiveryTexUrl('a20n', 'AAN_VA'),
    '/models/fsltl/tex/a20n_AAN_VA.webp',
  );
  assert.equal(nearPosesUrl('b789'), '/models/fsltl/b789/b789.poses.json');
  // 涂装 GLB 姿态表：B789 用 official 节点重映射表，A388 用同目录逐涂装表，
  // SU95 无逐涂装表时返回 null 以回落族级 su95.poses.json（不能拼 404）。
  assert.equal(
    liveryPosesUrl('/models/fsltl/b789/liveries/CSH.glb', 'b789'),
    '/models/fsltl/b789/b789-livery.poses.json',
  );
  assert.equal(
    liveryPosesUrl('/models/fsltl/a388/liveries/SIA.glb', 'a388'),
    '/models/fsltl/a388/liveries/SIA.poses.json',
  );
  assert.equal(
    liveryPosesUrl('/models/fsltl/su95/liveries/SDM.glb', 'su95'),
    null,
  );
});

test('near livery textures resolve registration and single-variant fallbacks', () => {
  // 注册号专属贴图：前缀/内部编号不匹配时仍应命中真实涂装，而不是白模。
  assert.equal(
    nearLiveryTexUrl('a20n', 'FFT', 'N316FR'),
    '/models/fsltl/tex/a20n_FFT_316.webp',
  );
  assert.equal(
    nearLiveryTexUrl('a21n', 'CFG', 'D-ANMW'),
    '/models/fsltl/tex/a21n_CFG_ISLAND.webp',
  );
  assert.equal(
    nearLiveryTexUrl('a21n', 'CFG', 'D-ANLA'),
    '/models/fsltl/tex/a21n_CFG_SUNSHINE.webp',
  );
  assert.equal(
    nearLiveryTexUrl('a320', 'FHY', 'TC-FHI'),
    '/models/fsltl/tex/a320_FHY_FHI.webp',
  );
  assert.equal(
    nearLiveryTexUrl('b737', 'SWA', 'N955WN'),
    '/models/fsltl/tex/b737_SWA_ARIZONA_ONE.webp',
  );
  // 同一注册号有历史/现役两套时，按当前航司码选择对应贴图。
  assert.equal(
    nearLiveryTexUrl('b738', 'NOZ', 'LN-NIB'),
    '/models/fsltl/tex/b738_NOZ_HANSSEN.webp',
  );
  assert.equal(
    nearLiveryTexUrl('b738', 'NAN', 'LN-NIB'),
    '/models/fsltl/tex/b738_NAN_HANSSEN_VTSM.webp',
  );
  // 只有带后缀的单张贴图时不再返回 null；SWA 无注册号默认标准涂装而非彩绘。
  assert.equal(
    nearLiveryTexUrl('a319', 'SAS'),
    '/models/fsltl/tex/a319_SAS_OC.webp',
  );
  assert.equal(
    nearLiveryTexUrl('a21n', 'RZO'),
    '/models/fsltl/tex/a21n_RZO_TSF.webp',
  );
  assert.equal(
    nearLiveryTexUrl('a320', 'BAW'),
    '/models/fsltl/tex/a320_BAW_IAE.webp',
  );
  assert.equal(
    nearLiveryTexUrl('b737', 'SWA'),
    '/models/fsltl/tex/b737_SWA_BW.webp',
  );
  assert.equal(
    nearLiveryTexUrl('crj7', 'EDV'),
    '/models/fsltl/tex/crj7_DAL.webp',
  );
  assert.equal(
    nearLiveryTexUrl('e170', 'AFR'),
    '/models/fsltl/tex/e170_HOP.webp',
  );
  assert.equal(
    nearLiveryTexUrl('e75l', 'QXE'),
    '/models/fsltl/tex/e75l_ASA.webp',
  );
  // 777F 在航班数据里也标 B77L，B77L 家族需回退查找 b77lf_* 货机贴图。
  assert.equal(
    nearLiveryTexUrl('b77l', 'MQC_VA'),
    '/models/fsltl/tex/b77lf_MQC_VA.webp',
  );
  assert.equal(
    nearLiveryTexUrl('b77l', 'SVA'),
    '/models/fsltl/tex/b77lf_SVA.webp',
  );
});

test('SF34 uses shader livery path with official base and airline texture', () => {
  const spec = nearModelSpec(
    { geometryKey: 'a320', modelKey: 'a320', livery: true },
    { typeCode: 'SF34', airlineIcao: 'CAY', callsign: 'CAY123' },
  );
  assert.equal(spec.nearFamily, 'sf34');
  assert.equal(spec.liveryMode, 'shader');
  assert.equal(spec.url, '/models/fsltl/official/SF34.glb');
  assert.equal(spec.liveryTex, '/models/fsltl/tex/sf34_CAY.webp');
});

test('all 63 official FSLTL base types are registered near families', () => {
  assert.equal(OFFICIAL_BASE_TYPES.length, 63);
  for (const code of OFFICIAL_BASE_TYPES) {
    assert.equal(
      hasNearAssets(code.toLowerCase()),
      true,
      `${code} has no near family`,
    );
  }
  // 14 个原先未接的 family 必须有底模和姿态表；DHC6/P28A/LJ25 走官方 GLB。
  for (const family of [
    'a306f',
    'a30bf',
    'a321f',
    'at75f',
    'b734f',
    'b737f',
    'b763f',
    'b77l',
    'b77wf',
    'sf34f',
    'dhc6',
    'p28a',
    'lj25',
    'e170',
  ]) {
    assert.equal(hasNearAssets(family), true, `${family} missing`);
    assert.ok(nearModelUrl(family, 'base'), `${family} missing base`);
    assert.ok(nearPosesUrl(family), `${family} missing poses`);
  }
  assert.equal(nearModelUrl('dhc6', 'base'), '/models/fsltl/official/DHC6.glb');
  assert.equal(nearPosesUrl('lj25'), '/models/fsltl/lj25.poses.json');
});

test('near spec never keeps a foreign single-node far livery shell', () => {
  // MD11F/E75L/CRJX/B77L 的远景 livery 是 A320/CRJ 单节点静态壳；近景必须
  // 用同族官方底模，哪怕暂时没有贴图，也不能让错误机型顶掉。
  const md11 = nearModelSpec(
    { geometryKey: 'a320', modelKey: 'a320', livery: true },
    { typeCode: 'MD11F', airlineIcao: 'AAL', callsign: 'AAL021' },
  );
  assert.equal(md11.nearFamily, 'md11f');
  assert.equal(md11.url, '/models/fsltl/official/MD11F.glb');

  const e75l = nearModelSpec(
    { geometryKey: 'a320', modelKey: 'a320', livery: true },
    { typeCode: 'E75L', airlineIcao: 'AAL', callsign: 'AAL035' },
  );
  assert.equal(e75l.nearFamily, 'e75l');
  assert.equal(e75l.url, '/models/fsltl/official/E75L.glb');

  const crjx = nearModelSpec(
    { geometryKey: 'crjx', modelKey: 'crjx', livery: true },
    { typeCode: 'CRJX', airlineIcao: 'ANE', callsign: 'ANE038' },
  );
  assert.equal(crjx.nearFamily, 'crjx');
  assert.equal(crjx.url, '/models/fsltl/official/CRJX.glb');

  // B77L 没有 b77l-wide，必须走官方 B77L；ACA 只有 _NC 贴图，也要命中。
  const b77l = nearModelSpec(
    { geometryKey: 'b77l', modelKey: 'b77l', livery: true },
    { typeCode: 'B77L', airlineIcao: 'ACA', callsign: 'ACA051' },
  );
  assert.equal(b77l.nearFamily, 'b77l');
  assert.equal(b77l.url, '/models/fsltl/official/B77L.glb');
  assert.equal(b77l.liveryTex, '/models/fsltl/tex/b77l_ACA_NC.webp');

  // B744 wide 蒙皮缺失，单独回退官方底模。
  const b744 = nearModelSpec(
    { geometryKey: 'b744', modelKey: 'b744', livery: false },
    { typeCode: 'B744', airlineIcao: 'DLH', callsign: 'DLH029' },
  );
  assert.equal(b744.nearFamily, 'b744');
  // B744 底模带 revision 查询参数，用于穿透近景模型缓存；路径必须仍是官方底模。
  assert.match(
    b744.url,
    /^\/models\/fsltl\/official\/B744\.glb(?:\?v=[\w.-]+)?$/,
  );
  assert.equal(b744.liveryTex, '/models/fsltl/tex/b744_DLH.webp');

  // A320 wide 的机翼 UV/蒙皮在 Cesium 下会出现红色三角破面，
  // 官方底模几何和涂装正常；这是为几何正确性牺牲 B2 铰链的例外。
  const a320 = nearModelSpec(
    { geometryKey: 'a320', modelKey: 'a320', livery: false },
    { typeCode: 'A320', airlineIcao: 'AAL', callsign: 'AAL003' },
  );
  assert.equal(a320.nearFamily, 'a320');
  assert.equal(a320.url, '/models/fsltl/official/A320.glb');
  assert.equal(a320.liveryTex, '/models/fsltl/tex/a320_AAL.webp');
});

test(
  'registration participates in livery selection before airline fallback',
  { skip: HAS_REG_INDEX ? false : ABSENT_ASSET_SKIP },
  () => {
    const index = JSON.parse(
      readFileSync(
        path.join(ROOT, 'public', 'models', 'fsltl', 'reg-index.json'),
        'utf8',
      ),
    );
    setRegistrationIndex(index);
    assert.equal(Object.keys(index.regs).length, 40832);
    assert.equal(index.special['B-306N'], 'A359:CSC_PANDA');
    assert.equal(index.special['B-5159'], 'B738F:CXA_AIR-ROAD');
    // special 的合并键要能按单个注册号命中，并在 regs 缺失时反推出机型和航司。
    assert.equal(registrationLookup('D-ANMW')?.special, 'A21N:CFG');
    assert.equal(registrationLookup('D-ANMW')?.airline, 'CFG');
    assert.equal(registrationLookup('D-ANMW')?.type, 'A21N');
    setRegistrationIndex({
      regs: {},
      special: { 'D-TEST、D-TEST2': 'A21N:CFG' },
    });
    assert.deepEqual(registrationLookup('D-TEST2'), {
      airline: 'CFG',
      type: 'A21N',
      special: 'A21N:CFG',
    });
    setRegistrationIndex(index);
    const a359 = nearModelSpec(
      { geometryKey: 'a359', modelKey: 'a359' },
      { registration: 'B-306N', typeCode: '', callsign: '' },
    );
    assert.equal(a359.nearFamily, 'a359');
    assert.equal(a359.url, '/models/fsltl/baked/A359_CSC_PANDA.glb');
    assert.equal(a359.livery, true);
    // 即使 meta 里已有呼号推导的航司码，注册号仍要能命中特殊涂装。
    const a359Explicit = nearModelSpec(
      { geometryKey: 'a359', modelKey: 'a359' },
      {
        registration: 'B-306N',
        typeCode: 'A359',
        airlineIcao: 'CCA',
        callsign: 'CCA123',
      },
    );
    assert.equal(a359Explicit.url, '/models/fsltl/baked/A359_CSC_PANDA.glb');
    const b738f = nearModelSpec(
      { geometryKey: 'b738f', modelKey: 'b738f' },
      { registration: 'B-5159', typeCode: '', callsign: '' },
    );
    assert.equal(b738f.nearFamily, 'b738f');
    assert.equal(b738f.url, '/models/fsltl/official/B738F.glb');
    assert.equal(b738f.liveryMode, 'shader');
    assert.equal(b738f.liveryTex, '/models/fsltl/tex/b738f_CXA_AIR-ROAD.webp');
    const a21nAgh = nearModelSpec(
      { geometryKey: 'a21n', modelKey: 'a21n' },
      {
        registration: '4X-AGH',
        typeCode: 'A21N',
        airlineIcao: 'AIZ',
        callsign: 'AIZ123',
      },
    );
    assert.equal(a21nAgh.url, '/models/fsltl/official/A21N.glb');
    assert.equal(a21nAgh.liveryTex, '/models/fsltl/tex/a21n_AIZ_4X-AGH.webp');
    const a21nAgk = nearModelSpec(
      { geometryKey: 'a21n', modelKey: 'a21n' },
      {
        registration: '4X-AGK',
        typeCode: 'A21N',
        airlineIcao: 'AIZ',
        callsign: 'AIZ456',
      },
    );
    assert.equal(a21nAgk.liveryTex, '/models/fsltl/tex/a21n_AIZ_4X-AGK.webp');
    const b77lfKalitta = nearModelSpec(
      { geometryKey: 'b77lf', modelKey: 'b77lf' },
      {
        registration: 'N795CK',
        typeCode: 'B77LF',
        airlineIcao: 'CKS',
        callsign: 'CKS901',
      },
    );
    assert.equal(b77lfKalitta.url, '/models/fsltl/official/B77LF.glb');
    assert.equal(
      b77lfKalitta.liveryTex,
      '/models/fsltl/tex/b77lf_CKS_KALITTA-NC.webp',
    );
    const dhc6 = nearModelSpec(
      { geometryKey: 'dhc6', modelKey: 'dhc6' },
      { typeCode: 'DHC6', airlineIcao: 'AUR', callsign: 'AUR123' },
    );
    assert.equal(dhc6.url, '/models/fsltl/official/DHC6.glb');
    assert.equal(dhc6.liveryMode, 'shader');
    assert.equal(dhc6.liveryTex, '/models/fsltl/tex/dhc6_AUR.webp');
    // 737 MAX（B38M）没有 b38m 近景目录，必须按远景家族壳 b737 进入近景，
    // 否则上海航空 CSH844 这类 MAX 8 航班会绕过 FSLTL 整机涂装。
    const max8Csh = nearModelSpec(
      { geometryKey: 'b737', modelKey: 'b737' },
      { typeCode: 'B38M', callsign: 'CSH844', airlineIcao: 'CSH' },
    );
    assert.equal(max8Csh.nearFamily, 'b737');
    assert.equal(max8Csh.url, '/models/fsltl/baked/B737_CSH.glb');
    // 显式 meta.typeCode 与 UI 标签同源：注册号索引冲突时必须优先 meta，
    // 否则会出现“标签 B77W、机体 B789”的错配。用注入索引构造真实冲突。
    const fullIndex = JSON.parse(
      readFileSync(
        path.join(ROOT, 'public', 'models', 'fsltl', 'reg-index.json'),
        'utf8',
      ),
    );
    setRegistrationIndex({ regs: { 'B-TEST': ['CCA', 'B789'] }, special: {} });
    const explicitTypeWins = nearModelSpec(
      { geometryKey: 'b77w', modelKey: 'b77w' },
      {
        registration: 'B-TEST',
        typeCode: 'B77W',
        callsign: 'CCA123',
        airlineIcao: 'CCA',
      },
    );
    assert.equal(explicitTypeWins.nearFamily, 'b77w');
    // 有同源贴图时优先官方底模 + PNG；没有贴图才回 baked。两种都必须仍是 B77W。
    assert.match(
      explicitTypeWins.url,
      /^\/models\/fsltl\/(?:official\/B77W|baked\/B77W_CCA)\.glb(?:\?v=[\w.-]+)?$/,
    );
    assert.equal(explicitTypeWins.livery, true);
    setRegistrationIndex(fullIndex);
    // 注册号反查只在 meta 没有可用机型时兜底，仍能把 737F 认出来。
    const typeFromReg = nearModelSpec(
      { geometryKey: 'a320', modelKey: 'a320' },
      { registration: 'B-5159', typeCode: '', callsign: 'CCA123' },
    );
    assert.equal(typeFromReg.nearFamily, 'b738f');
    // 索引未命中的注册号仍走航司级回退，不误伤旧路径。
    const fallback = nearModelSpec(
      { geometryKey: 'a320', modelKey: 'a320' },
      { registration: 'B-0000', typeCode: 'A320', callsign: 'CCA123' },
    );
    assert.equal(fallback.nearFamily, 'a320');
    assert.ok(fallback.liveryMode);
  },
);
