/**
 * 启动 / 画质 / 设置持久化跨模块集成测试（无 WebGL / 无 jsdom）。
 * 覆盖：启动 GPU 与 GCJ 决策不再读取自动降档旧键；3D 建筑档位与开关
 * 跨“存储→控制器→面板渲染”贯通；画质设置保存/加载/恢复默认往返；
 * 配置快照面板必须暴露用户可见档位与帧率/显存预算。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveBootGcjMode,
  resolveBootGpuTier,
} from '../src/boot/bootConfig.js';
import {
  clearStoredCityBuildingsEnabled,
  clearStoredCityBuildingsTier,
  readStoredCityBuildingsEnabled,
  readStoredCityBuildingsTier,
  writeStoredCityBuildingsEnabled,
  writeStoredCityBuildingsTier,
} from '../src/maps/buildings.js';
import { qualityDefaults, qualitySummary } from '../src/quality/schema.js';
import {
  isQualityCustomized,
  loadQualitySettings,
  saveQualitySettings,
} from '../src/quality/store.js';
import { createCityBuildingsController } from '../src/adapter/cesium/cityBuildings.js';
import { buildSettingsPanelHtml } from '../src/ui/dockExtras/panel.js';
import { createPanelUpdates } from '../src/ui/dockExtras/updates.js';

const interpolate = (text, values = {}) =>
  String(text).replace(/\{(\w+)\}/g, (_, key) =>
    values[key] === undefined ? `{${key}}` : String(values[key]),
  );

function memoryStorage() {
  const map = new Map();
  return {
    map,
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
  };
}

function makeViewer(terrainMode = 'reearth') {
  const primitives = [];
  return {
    primitives,
    scene: {
      primitives: {
        add(ts) {
          primitives.push(ts);
          return ts;
        },
        remove(ts) {
          const i = primitives.indexOf(ts);
          if (i >= 0) primitives.splice(i, 1);
          return i >= 0;
        },
        contains(ts) {
          return primitives.includes(ts);
        },
      },
      requestRender() {},
    },
    isDestroyed: () => false,
    __terrain: {
      state: { mode: terrainMode },
      subscribe: () => () => {},
    },
  };
}

test('启动集成：GPU 档位只由探测/?gpu= 决定，RTX 3060 固定 high', () => {
  const rtx = resolveBootGpuTier({
    search: '',
    profile: { name: 'NVIDIA GeForce RTX 3060', tier: 'medium' },
  });
  assert.deepEqual(rtx, {
    gpuOverride: null,
    isRtx3060: true,
    gpuTier: 'high',
  });

  assert.equal(
    resolveBootGpuTier({
      search: '',
      profile: { name: 'Intel UHD', tier: 'low' },
    }).gpuTier,
    'low',
  );
  assert.equal(
    resolveBootGpuTier({
      search: '?gpu=high',
      profile: { name: 'Intel UHD', tier: 'low' },
    }).gpuTier,
    'high',
  );
  assert.equal(
    resolveBootGpuTier({
      search: '?gpu=ultra',
      profile: { name: 'Intel UHD', tier: 'medium' },
    }).gpuTier,
    'medium',
  );
});

test('启动集成：旧 gev:gpu-tier=low 不再影响启动档位与画质默认值', () => {
  const storage = memoryStorage();
  storage.setItem('gev:gpu-tier', 'low');
  const profile = { name: 'NVIDIA GeForce RTX 3060', tier: 'high' };
  const boot = resolveBootGpuTier({ search: '', profile });
  assert.equal(boot.gpuTier, 'high');
  const qualityProfile = {
    id: 'rtx3060',
    rtx3060: boot.isRtx3060,
    gpuTier: boot.gpuTier,
  };
  const defaults = qualityDefaults(qualityProfile);
  assert.equal(defaults.globeSse, 1);
  assert.equal(defaults.antiAliasing, 'msaa4');
  assert.equal(defaults.resolutionScale, 1);
  assert.equal(
    loadQualitySettings({ profile: qualityProfile, storage }).globeSse,
    1,
  );
});

test('启动集成：GCJ 模式支持显式参数与持久化，隐私模式安全降级', () => {
  const storage = memoryStorage();
  assert.equal(resolveBootGcjMode({ search: '', storage }), false);
  storage.setItem('gev:gcj', '1');
  assert.equal(resolveBootGcjMode({ search: '', storage }), true);
  assert.equal(
    resolveBootGcjMode({ search: '?gcj=0', storage: memoryStorage() }),
    false,
  );
  assert.equal(resolveBootGcjMode({ search: '?gcj=1', storage: null }), true);
  const broken = {
    getItem() {
      throw new Error('denied');
    },
  };
  assert.equal(resolveBootGcjMode({ search: '', storage: broken }), false);
});

test('设置持久化集成：3D 建筑开关/档位经存储恢复到控制器并传入请求预算', async () => {
  const storage = memoryStorage();
  writeStoredCityBuildingsEnabled(true, storage);
  writeStoredCityBuildingsTier('detail', storage);

  const calls = [];
  const viewer = makeViewer();
  const controller = createCityBuildingsController(viewer, {
    tier: readStoredCityBuildingsTier(storage) || undefined,
    fromUrl: (url, opts) => {
      calls.push({ url, opts });
      return Promise.resolve({ show: false, isDestroyed: () => false });
    },
    requestRender: () => {},
  });
  assert.equal(readStoredCityBuildingsEnabled(storage), true);
  assert.equal(controller.state.tier, 'detail');
  if (readStoredCityBuildingsEnabled(storage) === true) {
    await controller.setEnabled(true);
  }
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].opts, {
    maximumScreenSpaceError: 8,
    cacheBytes: 512 * 1024 * 1024,
    maximumCacheOverflowBytes: 128 * 1024 * 1024,
    preloadWhenHidden: false,
  });
  assert.equal(controller.state.visible, true);
  assert.equal(controller.state.budget.targetFps, 60);

  clearStoredCityBuildingsEnabled(storage);
  clearStoredCityBuildingsTier(storage);
  assert.equal(readStoredCityBuildingsEnabled(storage), null);
  assert.equal(readStoredCityBuildingsTier(storage), null);
  const reset = createCityBuildingsController(makeViewer(), {
    tier: readStoredCityBuildingsTier(storage) || undefined,
    fromUrl: () => Promise.resolve({ show: false, isDestroyed: () => false }),
  });
  assert.equal(reset.state.enabled, false);
  assert.equal(reset.state.tier, 'balanced');
  assert.equal(reset.state.budget.maximumScreenSpaceError, 16);
});

test('设置持久化集成：画质设置保存后重载保持一致，恢复默认清除自定义标记', () => {
  const storage = memoryStorage();
  const profile = { name: 'NVIDIA GeForce RTX 3060', rtx3060: true };
  const defaults = qualityDefaults(profile);
  const saved = saveQualitySettings(
    {
      ...defaults,
      antiAliasing: 'msaa2',
      resolutionScale: 1.15,
      shadowsEnabled: false,
    },
    { storage, profile },
  );
  assert.equal(saved, true);
  const loaded = loadQualitySettings({ profile, storage });
  assert.equal(loaded.antiAliasing, 'msaa2');
  assert.equal(loaded.resolutionScale, 1.15);
  assert.equal(loaded.shadowsEnabled, false);
  assert.equal(isQualityCustomized({ profile, storage }), true);
  assert.match(qualitySummary(loaded, profile, 'zh'), /MSAA 2/);

  saveQualitySettings(defaults, { storage, profile });
  assert.equal(isQualityCustomized({ profile, storage }), false);
  assert.equal(loadQualitySettings({ profile, storage }).resolutionScale, 1);
});

test('设置界面集成：面板暴露三档 3D 建筑选项与独立预算行', () => {
  const html = buildSettingsPanelHtml(interpolate);
  assert.match(html, /name="settings-buildings-tier" value="eco"/);
  assert.match(html, /name="settings-buildings-tier" value="balanced"/);
  assert.match(html, /name="settings-buildings-tier" value="detail"/);
  assert.match(html, /sp-buildings-budget/);
  assert.match(html, /SSE 16 · cache 256\+64 MiB · target 45 fps/);
  assert.match(html, /SSE 8 · cache 512\+128 MiB · target 60 fps/);
});

test('设置界面集成：updateTerrain 同步档位选中态并展示实测帧率预算', () => {
  const radio = (value) => {
    const label = {
      classes: [],
      classList: { toggle: (c, on) => label.classes.push([c, on]) },
    };
    return {
      value,
      checked: false,
      disabled: false,
      label,
      closest: () => label,
    };
  };
  const tierRadios = [radio('eco'), radio('balanced'), radio('detail')];
  const toggleLabel = {
    classes: [],
    classList: { toggle: (c, on) => toggleLabel.classes.push([c, on]) },
  };
  const buildingsToggle = {
    checked: false,
    disabled: true,
    closest: () => toggleLabel,
  };
  const refs = {
    radios: [],
    statusEl: { textContent: '' },
    terrainRadios: [],
    terrainSum: { textContent: '' },
    terrainNote: { textContent: '' },
    terrainStatus: { textContent: '' },
    buildingsToggle,
    buildingsStatus: { textContent: '' },
    buildingsTierRadios: tierRadios,
    buildingsBudgetEl: { textContent: '' },
    qualitySum: { textContent: '' },
    qualityNote: { textContent: '' },
  };
  const viewer = {
    __cityBuildings: {
      state: {
        enabled: true,
        visible: true,
        status: 'ready',
        blockedByTerrain: false,
        tier: 'detail',
        measuredFps: 50,
      },
    },
  };
  const panel = { querySelector: () => null };
  const updates = createPanelUpdates({ panel, refs, viewer, t: interpolate });
  updates.updateTerrain();

  assert.equal(buildingsToggle.checked, true);
  assert.equal(buildingsToggle.disabled, false);
  assert.deepEqual(
    tierRadios.map((r) => [r.value, r.checked, r.disabled]),
    [
      ['eco', false, false],
      ['balanced', false, false],
      ['detail', true, false],
    ],
  );
  assert.equal(
    refs.buildingsBudgetEl.textContent,
    'Cache 512+128 MiB · target ≥ 60 fps · measured 50 fps (below target)',
  );
  assert.equal(
    refs.buildingsStatus.textContent,
    'Re:Earth Buildings · visible',
  );
});
