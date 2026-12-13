/**
 * 本轮质量设置 + 天地图数据源的纯逻辑单测。不创建 Viewer/WebGL：
 * schema 的默认值、范围、依赖、格式化、localStorage 适配，以及天地图
 * WMTS provider 的图层/坐标系/默认源选择。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_BASEMAP_MODE,
  BASEMAP_MODES,
  TIANDITU_LAYER,
  TIANDITU_ANNOTATION_LAYER,
  TIANDITU_WMTS_LAYER,
  TIANDITU_WMTS_ANNOTATION_LAYER,
  TIANDITU_TILE_MATRIX_SET,
  TIANDITU_MAXIMUM_LEVEL,
  createTiandituImagery,
  createTiandituLayers,
  resolveBaseImagery,
} from '../src/maps/imagery.js';
import {
  QUALITY_SECTIONS,
  QUALITY_STORAGE_KEY,
  QUALITY_ROW_BY_KEY,
  dependencyLabel,
  formatRange,
  formatValue,
  normalizeQualitySettings,
  qualityDefaults,
  rowEnabled,
} from '../src/quality/schema.js';
import {
  isQualityCustomized,
  loadQualitySettings,
  readQualityPayload,
  saveQualitySettings,
} from '../src/quality/store.js';
import {
  dynamicShadowDistance,
  meanSolarTimeHours,
  shadowPolicy,
  solarElevationDeg,
} from '../src/quality/sunMath.js';
import { parseTiandituTile } from '../server/providers/imagery/tianditu.js';

function memoryStorage() {
  const data = new Map();
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
  };
}

test('画质：11 个分组且 id 与需求分组一一对应', () => {
  assert.equal(QUALITY_SECTIONS.length, 11);
  assert.deepEqual(
    QUALITY_SECTIONS.map((section) => section.id),
    [
      'basic',
      'shadows',
      'texture',
      'atmosphere',
      'terrain',
      'tiles',
      'post',
      'render',
      'scene',
      'lines',
      'ocean',
    ],
  );
  for (const section of QUALITY_SECTIONS) {
    assert.ok(section.rows.length > 0, section.id);
    for (const row of section.rows) {
      assert.equal(typeof row.zh, 'string');
      assert.equal(typeof row.en, 'string');
      assert.equal(typeof row.hintZh, 'string');
      assert.equal(typeof row.hintEn, 'string');
      assert.ok(['switch', 'slider', 'wheel', 'info'].includes(row.type));
    }
  }
});

test('画质：RTX 3060 默认 4× MSAA / SSE 1，低档默认关闭 MSAA / SSE 4', () => {
  const rtx = qualityDefaults({
    id: 'rtx3060',
    rtx3060: true,
    gpuTier: 'high',
  });
  assert.equal(rtx.antiAliasing, 'msaa4');
  assert.equal(rtx.globeSse, 1);
  assert.equal(rtx.tileCacheSize, 100);
  assert.equal(rtx.targetFrameRate, 60);
  assert.equal(rtx.shadowsEnabled, true);
  assert.equal(rtx.terrainLighting, true);
  assert.equal(rtx.sunLighting, true);
  assert.equal(rtx.sunTimeMode, 'auto');
  assert.equal(rtx.toneMapping, 'ACES');
  assert.equal(rtx.gamma, 2.2);

  const low = qualityDefaults({ rtx3060: false, gpuTier: 'low' });
  assert.equal(low.antiAliasing, 'off');
  assert.equal(low.globeSse, 4);
  assert.equal(low.shadowsEnabled, false);
  assert.equal(low.terrainLighting, true);
});

test('画质：滑块归一化会吸附步长并限制范围，非法开关/轮盘回默认', () => {
  const profile = { rtx3060: true };
  const defaults = qualityDefaults(profile);
  const out = normalizeQualitySettings(
    {
      ...defaults,
      tileCacheSize: 1234,
      resolutionScale: 9,
      targetFrameRate: 144,
      hdr: 'yes',
      toneMapping: 'NOT_A_MODE',
      shadowsEnabled: true,
    },
    profile,
  );
  assert.equal(out.tileCacheSize, 1250);
  assert.equal(out.resolutionScale, 2);
  assert.equal(out.targetFrameRate, 60);
  assert.equal(out.hdr, false);
  assert.equal(out.toneMapping, 'ACES');
  assert.equal(out.shadowsEnabled, true);

  const low = normalizeQualitySettings(
    { ...defaults, resolutionScale: 0.01, tileCacheSize: 1 },
    profile,
  );
  assert.equal(low.resolutionScale, 0.5);
  assert.equal(low.tileCacheSize, 50);
});

test('画质：依赖禁用覆盖阴影、HDR、tileset 与点云子项', () => {
  const defaults = qualityDefaults({ rtx3060: true });
  const shadowsOff = { ...defaults, shadowsEnabled: false };
  for (const key of [
    'shadowMapSize',
    'softShadows',
    'shadowMaximumDistance',
    'shadowDarkness',
  ]) {
    assert.equal(
      rowEnabled(QUALITY_ROW_BY_KEY.get(key), shadowsOff),
      false,
      key,
    );
  }
  assert.equal(
    rowEnabled(QUALITY_ROW_BY_KEY.get('shadowMapSize'), {
      ...defaults,
      shadowsEnabled: true,
    }),
    true,
  );

  assert.equal(
    rowEnabled(QUALITY_ROW_BY_KEY.get('toneMapping'), {
      ...defaults,
      hdr: false,
    }),
    false,
  );
  assert.equal(
    rowEnabled(QUALITY_ROW_BY_KEY.get('gamma'), { ...defaults, hdr: false }),
    false,
  );
  assert.equal(
    rowEnabled(QUALITY_ROW_BY_KEY.get('gamma'), { ...defaults, hdr: true }),
    true,
  );
  assert.equal(
    rowEnabled(QUALITY_ROW_BY_KEY.get('vertexShadowDarkness'), {
      ...defaults,
      terrainLighting: false,
    }),
    false,
  );
  assert.equal(
    rowEnabled(QUALITY_ROW_BY_KEY.get('cullWithChildrenBounds'), {
      ...defaults,
      skipLevelOfDetail: false,
    }),
    false,
  );
  assert.equal(
    rowEnabled(QUALITY_ROW_BY_KEY.get('pointCloudEdlStrength'), {
      ...defaults,
      pointCloudAttenuation: false,
    }),
    false,
  );
});

test('画质：默认值/范围/依赖文案可用于 UI 标注', () => {
  const row = QUALITY_ROW_BY_KEY.get('shadowMapSize');
  assert.equal(formatRange(row, 'zh'), '512 px / 1024 px / 2048 px / 4096 px');
  assert.equal(formatValue(row, 1024, 'zh'), '1024 px');
  assert.equal(dependencyLabel(row, 'zh'), '阴影开关 = 开启');
  assert.equal(
    formatRange(QUALITY_ROW_BY_KEY.get('resolutionScale'), 'zh'),
    '0.5–2×',
  );
  assert.equal(
    formatRange(QUALITY_ROW_BY_KEY.get('shadowsEnabled'), 'zh'),
    '开 / 关',
  );
});

test('画质：localStorage 版本校验、清洗与恢复默认', () => {
  const storage = memoryStorage();
  const profile = { rtx3060: true };
  assert.equal(readQualityPayload(storage), null);
  const saved = saveQualitySettings(
    { ...qualityDefaults(profile), hdr: true, shadowsEnabled: true },
    { storage, profile },
  );
  assert.equal(saved, true);
  const payload = readQualityPayload(storage);
  assert.equal(payload.version, 1);
  assert.equal(payload.settings.hdr, true);
  assert.equal(payload.settings.shadowsEnabled, true);
  const loaded = loadQualitySettings({ profile, storage });
  assert.equal(loaded.hdr, true);
  assert.equal(loaded.shadowsEnabled, true);
  assert.equal(
    isQualityCustomized({ profile, storage }),
    true,
    '非默认设置应标记为自定义',
  );

  saveQualitySettings(qualityDefaults(profile), { storage, profile });
  assert.equal(
    isQualityCustomized({ profile, storage }),
    false,
    '仅保存默认值不应阻止 FPS 自动档',
  );

  storage.setItem(
    QUALITY_STORAGE_KEY,
    JSON.stringify({ version: 2, settings: { hdr: true } }),
  );
  assert.equal(readQualityPayload(storage), null);
  assert.equal(loadQualitySettings({ profile, storage }).hdr, false);
});

test('太阳：夏至正午与极夜高度角符合物理基线', () => {
  const summerNoon = new Date(Date.UTC(2026, 5, 21, 12, 0, 0));
  const tropic = solarElevationDeg(summerNoon, 23.44, 0);
  assert.ok(tropic > 88 && tropic <= 90, `tropic=${tropic}`);
  const southPole = solarElevationDeg(summerNoon, -90, 0);
  assert.ok(Math.abs(southPole + 23.44) < 1.2, `south=${southPole}`);
  assert.ok(Number.isFinite(meanSolarTimeHours(summerNoon, 15)));
  assert.ok(
    Math.abs(meanSolarTimeHours(summerNoon, 15) - 13) < 1e-9,
    '15°E mean solar clock should be UTC+1h',
  );
  assert.equal(solarElevationDeg('not-a-date', 0, 0), NaN);
});

test('太阳：阴影策略按夜间、地形光照与相机高度自动启停', () => {
  const base = {
    shadowsEnabled: true,
    terrainLighting: true,
    cameraHeightMeters: 1000,
  };
  assert.equal(shadowPolicy({ ...base, sunElevationDeg: -8 }).enabled, false);
  assert.equal(shadowPolicy({ ...base, sunElevationDeg: -8 }).reason, 'night');
  assert.equal(shadowPolicy({ ...base, sunElevationDeg: 3 }).enabled, true);
  assert.equal(
    shadowPolicy({ ...base, shadowsEnabled: false, sunElevationDeg: 30 })
      .enabled,
    false,
  );
  assert.equal(
    shadowPolicy({
      ...base,
      terrainLighting: false,
      sunElevationDeg: 30,
    }).enabled,
    false,
  );
  assert.equal(
    shadowPolicy({
      ...base,
      cameraHeightMeters: 200_000,
      sunElevationDeg: 30,
    }).enabled,
    false,
  );
  assert.equal(shadowPolicy({ ...base, sunElevationDeg: NaN }).enabled, false);
});

test('太阳：阴影贴图距离随相机高度收敛', () => {
  assert.equal(dynamicShadowDistance(50000, 836), 8000);
  assert.equal(dynamicShadowDistance(50000, 2470), 8000);
  assert.equal(dynamicShadowDistance(50000, 12000), 30000);
  assert.equal(dynamicShadowDistance(50000, 120000), 50000);
  assert.equal(dynamicShadowDistance(20000, 12000), 20000);
});

test('太阳：太阳时间模式与手动滑杆依赖', () => {
  const profile = { rtx3060: true, gpuTier: 'high' };
  const defaults = qualityDefaults(profile);
  assert.equal(defaults.sunTimeMode, 'auto');
  assert.equal(rowEnabled(QUALITY_ROW_BY_KEY.get('sunTime'), defaults), false);
  assert.equal(
    rowEnabled(QUALITY_ROW_BY_KEY.get('sunTime'), {
      ...defaults,
      sunTimeMode: 'manual',
    }),
    true,
  );
  assert.equal(
    normalizeQualitySettings({ sunTimeMode: 'nonsense' }, profile).sunTimeMode,
    'auto',
  );
});

test('画质：旧版三个光照默认全部为关时迁移到新默认', () => {
  const storage = memoryStorage();
  const profile = { rtx3060: true, gpuTier: 'high' };
  storage.setItem(
    QUALITY_STORAGE_KEY,
    JSON.stringify({
      version: 1,
      settings: {
        ...qualityDefaults({ rtx3060: false, gpuTier: 'low' }),
        shadowsEnabled: false,
        terrainLighting: false,
        sunLighting: false,
      },
    }),
  );
  const loaded = loadQualitySettings({ profile, storage });
  assert.equal(loaded.shadowsEnabled, true);
  assert.equal(loaded.terrainLighting, true);
  assert.equal(loaded.sunLighting, true);
  assert.equal(loaded.sunTimeMode, 'auto');
});

test('底图：天地图标识、图层、矩阵集与默认源', () => {
  assert.equal(DEFAULT_BASEMAP_MODE, 'esri');
  assert.deepEqual(BASEMAP_MODES, ['tianditu', 'auto', 'amap', 'esri']);
  assert.equal(TIANDITU_LAYER, 'img_c');
  assert.equal(TIANDITU_ANNOTATION_LAYER, 'cia_c');
  assert.equal(TIANDITU_WMTS_LAYER, 'img');
  assert.equal(TIANDITU_WMTS_ANNOTATION_LAYER, 'cia');
  assert.equal(TIANDITU_TILE_MATRIX_SET, 'c');
  assert.equal(TIANDITU_MAXIMUM_LEVEL, 17);
});

test('天地图：无 tk 不发瓦片请求，有 tk 生成基底+注记两层', () => {
  assert.throws(() => createTiandituImagery(''), /requires a tk key/);
  const layers = createTiandituLayers('demo-tk');
  assert.equal(layers.length, 2);
  assert.deepEqual(
    layers.map((layer) => layer.role),
    ['base', 'labels'],
  );
  assert.equal(
    layers[0].provider.tilingScheme.constructor.name,
    'GeographicTilingScheme',
  );
  assert.equal(layers[0].provider.maximumLevel, 17);
  assert.match(
    layers[0].provider.url,
    /^\/api\/imagery\/tianditu\/img\/\{TILEMATRIX\}\/\{y\}\/\{x\}\.jpg$/,
  );
  assert.match(
    layers[1].provider.url,
    /^\/api\/imagery\/tianditu\/cia\/\{TILEMATRIX\}\/\{y\}\/\{x\}\.jpg$/,
  );
});

test('天地图代理：1-based TileMatrix 与 c 矩阵集 Row/Col 范围校验', () => {
  assert.deepEqual(parseTiandituTile('/img/1/0/0.jpg'), {
    layer: 'img',
    matrix: 1,
    row: 0,
    col: 0,
  });
  assert.deepEqual(parseTiandituTile('/cia/6/8/52.jpg'), {
    layer: 'cia',
    matrix: 6,
    row: 8,
    col: 52,
  });
  assert.equal(parseTiandituTile('/img/0/0/0.jpg'), null);
  assert.equal(parseTiandituTile('/img/1/1/0.jpg'), null);
  assert.equal(parseTiandituTile('/img/2/0/4.jpg'), null);
  assert.equal(parseTiandituTile('/img/19/0/0.jpg'), null);
  assert.equal(parseTiandituTile('/../img/1/0/0.jpg'), null);
  assert.equal(parseTiandituTile('/img/6/8/52.png'), null);
});

test('底图：默认源为 Esri，无 key 仍可用，显式 GIBS 保留', async () => {
  const withTk = await resolveBaseImagery({
    tiandituKey: 'demo-tk',
    amapKey: 'demo-amap',
  });
  assert.equal(withTk.initialSource, 'esri');
  assert.deepEqual(withTk.sources, ['tianditu', 'amap', 'esri']);
  assert.equal(withTk.switchable, true);
  assert.equal(
    withTk.layers.filter((layer) => layer.source === 'tianditu').length,
    2,
  );

  const withoutTianditu = await resolveBaseImagery({ amapKey: 'demo-amap' });
  assert.equal(withoutTianditu.initialSource, 'esri');
  assert.deepEqual(withoutTianditu.sources, ['amap', 'esri']);

  const noKeys = await resolveBaseImagery({});
  assert.equal(noKeys.initialSource, 'esri');
  assert.deepEqual(noKeys.sources, ['esri']);

  const gibs = await resolveBaseImagery({ prefer: 'gibs' });
  assert.equal(gibs.initialSource, 'gibs');
  assert.deepEqual(gibs.sources, ['gibs']);
});

test('底图：手动天地图仍优先天地图，自动模式仍按原规则选高德', async () => {
  const manual = await resolveBaseImagery({
    prefer: 'tianditu',
    tiandituKey: 'demo-tk',
    amapKey: 'demo-amap',
  });
  assert.equal(manual.initialSource, 'tianditu');

  const auto = await resolveBaseImagery({
    prefer: 'auto',
    tiandituKey: 'demo-tk',
    amapKey: 'demo-amap',
  });
  assert.equal(auto.initialSource, 'amap');
});
