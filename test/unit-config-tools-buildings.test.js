/**
 * R4-10：配置导入只接受严格 boolean 的 buildings 与 string 的 buildingsTier，
 * 防止 Boolean('false') === true 或非字符串档位污染控制器。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createConfigTools } from '../src/ui/dockExtras/configTools.js';

function makeEl() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type, event = {}) {
      for (const fn of [...(listeners.get(type) || [])]) fn(event);
    },
    files: [],
    value: '',
  };
}

function makeRadios(values) {
  const changed = [];
  const radios = values.map((value) => ({
    value,
    checked: false,
    dispatchEvent() {
      changed.push(value);
    },
  }));
  return { radios, changed };
}

function makeHarness() {
  const resetAllBtn = makeEl();
  const exportConfigBtn = makeEl();
  const importConfigInput = makeEl();
  const mobilePresetBtn = makeEl();
  const restoreRenderBtn = makeEl();
  const healthEl = makeEl();
  const { radios } = makeRadios(['amap', 'esri']);
  const { radios: terrainRadios } = makeRadios(['off', 'reearth', 'local']);
  const calls = { enabled: [], tier: [], notify: [] };
  const qualityCalls = [];
  const tools = createConfigTools({
    doc: { getElementById: () => null, createElement: () => ({}) },
    viewer: {
      __quality: {
        set(key, value) {
          qualityCalls.push([key, value]);
        },
      },
    },
    flights: { getStats: () => ({ count: 1, source: 'opensky' }) },
    qualityPageUi: { refresh() {}, reset() {} },
    refs: {
      resetAllBtn,
      exportConfigBtn,
      importConfigInput,
      mobilePresetBtn,
      restoreRenderBtn,
      healthEl,
    },
    radios,
    terrainRadios,
    t: (s) => s,
    notify: (s) => calls.notify.push(s),
    setBuildingsEnabled: (v) => calls.enabled.push(v),
    setBuildingsTier: (v) => calls.tier.push(v),
  });
  const importJson = async (payload) => {
    importConfigInput.files = [{ text: async () => JSON.stringify(payload) }];
    importConfigInput.dispatch('change');
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { tools, importJson, calls, qualityCalls, importConfigInput };
}

test('configTools import: buildings 只接受严格 boolean，字符串 false 不开启', async () => {
  const { tools, importJson, calls } = makeHarness();
  try {
    await importJson({ buildings: 'false' });
    assert.deepEqual(calls.enabled, []);
    assert.deepEqual(calls.tier, []);

    await importJson({ buildings: true });
    assert.deepEqual(calls.enabled, [true]);

    await importJson({ buildings: false });
    assert.deepEqual(calls.enabled, [true, false]);

    await importJson({ buildings: 1 });
    assert.deepEqual(calls.enabled, [true, false]);
  } finally {
    tools.dispose();
  }
});

test('configTools import: buildingsTier 只接受 string，交由 setBuildingsTier 归一化', async () => {
  const { tools, importJson, calls } = makeHarness();
  try {
    await importJson({ buildingsTier: 'ultra' });
    assert.deepEqual(calls.tier, ['ultra']);
    assert.deepEqual(calls.enabled, []);

    await importJson({ buildingsTier: 42 });
    assert.deepEqual(calls.tier, ['ultra']);

    await importJson({ buildingsTier: null });
    assert.deepEqual(calls.tier, ['ultra']);

    await importJson({
      buildings: true,
      buildingsTier: 'detail',
      quality: { resolutionScale: 0.9 },
    });
    assert.deepEqual(calls.tier, ['ultra', 'detail']);
    assert.deepEqual(calls.enabled, [true]);
    assert.deepEqual(calls.notify.at(-1), 'Config imported');
  } finally {
    tools.dispose();
  }
});

test('configTools dispose 解绑导入监听，损坏 JSON 提示失败且不抛错', async () => {
  const { tools, importConfigInput, importJson, calls } = makeHarness();
  importConfigInput.files = [{ text: async () => '{bad json' }];
  importConfigInput.dispatch('change');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.enabled, []);
  assert.equal(calls.notify.at(-1), 'Config import failed');

  await importJson({ buildings: true });
  assert.deepEqual(calls.enabled, [true]);
  tools.dispose();
  await importJson({ buildings: false });
  assert.deepEqual(calls.enabled, [true]);
});