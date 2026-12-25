/**
 * Re:Earth Buildings 控制器单测：零首屏请求、地形联动、失败冷却、
 * 超时/取消后的晚到 tileset 销毁、无二次销毁与销毁清理。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BUILDINGS_CREDIT_TEXT,
  REEARTH_BUILDINGS_URL,
  createCityBuildingsController,
} from '../src/adapter/cesium/cityBuildings.js';
import {
  CITY_BUILDINGS_ENABLED_STORAGE_KEY,
  CITY_BUILDINGS_TIER_STORAGE_KEY,
  clearStoredCityBuildingsEnabled,
  clearStoredCityBuildingsTier,
  readStoredCityBuildingsEnabled,
  readStoredCityBuildingsTier,
  writeStoredCityBuildingsEnabled,
  writeStoredCityBuildingsTier,
} from '../src/maps/buildings.js';
import {
  BUILDINGS_TIER_IDS,
  DEFAULT_BUILDINGS_TIER,
  buildingsFpsStatus,
  buildingsTierDetail,
  getBuildingsTier,
  summarizeBuildingsBudget,
} from '../src/quality/buildingsBudget.js';

const flush = () => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tr = (text, values = {}) =>
  String(text).replace(/\{(\w+)\}/g, (_, key) =>
    values[key] === undefined ? `{${key}}` : String(values[key]),
  );

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeTileset() {
  return {
    show: false,
    destroyed: false,
    destroyCalls: 0,
    isDestroyed() {
      return this.destroyed;
    },
    destroy() {
      if (this.destroyed) throw new Error('double destroy');
      this.destroyed = true;
      this.destroyCalls += 1;
    },
  };
}

function makeViewer({ terrainMode = 'reearth' } = {}) {
  let destroyed = false;
  let terrainListener = null;
  const primitivesList = [];
  const preRenderListeners = new Set();
  const viewer = {
    primitivesList,
    emitPreRender() {
      for (const listener of [...preRenderListeners]) listener();
    },
    preRenderListenerCount() {
      return preRenderListeners.size;
    },
    renderCalls: [],
    markDestroyed() {
      destroyed = true;
    },
    isDestroyed() {
      return destroyed;
    },
    scene: {
      primitives: {
        add(ts) {
          primitivesList.push(ts);
          return ts;
        },
        remove(ts) {
          const index = primitivesList.indexOf(ts);
          if (index === -1) return false;
          primitivesList.splice(index, 1);
          ts.destroy();
          return true;
        },
        contains(ts) {
          return primitivesList.includes(ts);
        },
      },
      requestRender() {
        viewer.renderCalls.push('scene');
      },
      preRender: {
        addEventListener(listener) {
          preRenderListeners.add(listener);
          return () => preRenderListeners.delete(listener);
        },
      },
    },
    __terrain: {
      state: { mode: terrainMode },
      subscribe(listener) {
        terrainListener = listener;
        return () => {
          if (terrainListener === listener) terrainListener = null;
        };
      },
      setMode(next) {
        this.state = { ...this.state, mode: next };
        terrainListener?.({ ...this.state });
      },
    },
  };
  return viewer;
}

function makeCredit() {
  const listeners = new Map();
  const classes = new Set();
  const attrs = new Map();
  return {
    textContent: '',
    hidden: true,
    title: '',
    classList: {
      toggle(name, force) {
        if (force === undefined) {
          if (classes.has(name)) classes.delete(name);
          else classes.add(name);
        } else if (force) classes.add(name);
        else classes.delete(name);
        return classes.has(name);
      },
      contains(name) {
        return classes.has(name);
      },
    },
    setAttribute(name, value) {
      attrs.set(name, String(value));
    },
    getAttribute(name) {
      return attrs.has(name) ? attrs.get(name) : null;
    },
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
    listenerCount(type) {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

function makeHarness({ terrainMode = 'reearth', fromUrl, options = {} } = {}) {
  const viewer = makeViewer({ terrainMode });
  const credit = makeCredit();
  const renders = [];
  let now = 1000;
  const calls = [];
  const controller = createCityBuildingsController(viewer, {
    creditElement: credit,
    requestRender: (reason) => renders.push(reason),
    now: () => now,
    fromUrl:
      fromUrl ||
      ((url, opts) => {
        calls.push({ url, opts });
        return Promise.resolve(makeTileset());
      }),
    ...options,
  });
  return {
    viewer,
    credit,
    renders,
    calls,
    controller,
    advance(ms) {
      now += ms;
    },
  };
}

test('cityBuildings: 默认关闭、零首屏请求、署名隐藏', () => {
  const harness = makeHarness();
  const { viewer, credit, controller } = harness;

  assert.equal(controller.state.enabled, false);
  assert.equal(controller.state.visible, false);
  assert.equal(controller.state.status, 'idle');
  assert.equal(harness.calls.length, 0);
  assert.equal(viewer.primitivesList.length, 0);
  assert.equal(credit.hidden, true);
  assert.equal(credit.textContent, '');
  assert.deepEqual(harness.renders, []);
});

test('cityBuildings: reearth 下开启懒加载并传入 1.138 预算参数', async () => {
  const harness = makeHarness();
  const { viewer, credit, controller } = harness;

  await controller.setEnabled(true);

  assert.equal(harness.calls.length, 1);
  assert.equal(harness.calls[0].url, REEARTH_BUILDINGS_URL);
  assert.deepEqual(harness.calls[0].opts, {
    maximumScreenSpaceError: 16,
    cacheBytes: 256 * 1024 * 1024,
    maximumCacheOverflowBytes: 64 * 1024 * 1024,
    preloadWhenHidden: false,
  });
  assert.equal(controller.state.status, 'ready');
  assert.equal(controller.state.visible, true);
  assert.equal(viewer.primitivesList.length, 1);
  assert.equal(viewer.primitivesList[0].show, true);
  assert.equal(credit.hidden, false);
  assert.equal(credit.textContent, BUILDINGS_CREDIT_TEXT);
  assert.ok(harness.renders.includes('city-buildings'));
});

test('cityBuildings: 切到 local 自动隐藏并保留开启意图，切回 reearth 恢复且不重复加载', async () => {
  const harness = makeHarness();
  const { viewer, credit, controller } = harness;
  await controller.setEnabled(true);
  const ts = viewer.primitivesList[0];

  viewer.__terrain.setMode('local');
  await flush();
  assert.equal(controller.state.enabled, true);
  assert.equal(controller.state.blockedByTerrain, true);
  assert.equal(controller.state.visible, false);
  assert.equal(ts.show, false);
  assert.equal(credit.hidden, true);

  viewer.__terrain.setMode('reearth');
  await flush();
  assert.equal(controller.state.enabled, true);
  assert.equal(controller.state.blockedByTerrain, false);
  assert.equal(controller.state.visible, true);
  assert.equal(ts.show, true);
  assert.equal(credit.hidden, false);
  assert.equal(harness.calls.length, 1);
});

test('cityBuildings: 非 reearth 不自动加载，显式强制显示才加载', async () => {
  const harness = makeHarness({ terrainMode: 'local' });
  const { viewer, controller } = harness;

  await controller.setEnabled(true);
  assert.equal(harness.calls.length, 0);
  assert.equal(controller.state.blockedByTerrain, true);
  assert.equal(controller.state.visible, false);
  assert.equal(viewer.primitivesList.length, 0);

  await controller.setEnabled(true, { forceInNonReearth: true });
  assert.equal(harness.calls.length, 1);
  assert.equal(controller.state.blockedByTerrain, false);
  assert.equal(controller.state.visible, true);
  assert.equal(viewer.primitivesList.length, 1);
});

test('cityBuildings: 失败进入 60 秒冷却，冷却后重试可恢复', async () => {
  let fail = true;
  const harness = makeHarness({
    fromUrl: () => {
      harness.calls.push({ url: REEARTH_BUILDINGS_URL, opts: null });
      if (fail) return Promise.reject(new Error('boom'));
      return Promise.resolve(makeTileset());
    },
  });
  const { controller } = harness;
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    await controller.setEnabled(true);
    assert.equal(controller.state.status, 'error');
    assert.equal(controller.state.lastError, 'boom');
    assert.equal(controller.state.visible, false);
    assert.equal(harness.calls.length, 1);

    await controller.setEnabled(true);
    assert.equal(harness.calls.length, 1);

    harness.advance(60_001);
    fail = false;
    await controller.setEnabled(true);
    assert.equal(harness.calls.length, 2);
    assert.equal(controller.state.status, 'ready');
    assert.equal(controller.state.visible, true);
  } finally {
    console.warn = originalWarn;
  }
});

test('cityBuildings: fromUrl 超时后晚到 resolve 的 tileset 被销毁且不加入场景', async () => {
  const pending = deferred();
  const harness = makeHarness({
    fromUrl: () => pending.promise,
    options: { timeoutMs: 5 },
  });
  const { viewer, controller } = harness;
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    const enabling = controller.setEnabled(true);
    await sleep(25);
    assert.equal(controller.state.status, 'error');
    assert.equal(controller.state.visible, false);

    const late = makeTileset();
    pending.resolve(late);
    await enabling;
    await flush();
    assert.equal(late.destroyed, true);
    assert.equal(late.destroyCalls, 1);
    assert.equal(viewer.primitivesList.length, 0);
  } finally {
    console.warn = originalWarn;
  }
});

test('cityBuildings: loading 期间关闭 enabled，晚到 tileset 被销毁且状态回 idle', async () => {
  const pending = deferred();
  let fromUrlCalls = 0;
  const harness = makeHarness({
    fromUrl: () => {
      fromUrlCalls += 1;
      return pending.promise;
    },
  });
  const { viewer, controller } = harness;

  const enabling = controller.setEnabled(true);
  await flush();
  assert.equal(controller.state.status, 'loading');
  assert.equal(fromUrlCalls, 1);

  await controller.setEnabled(false);
  assert.equal(controller.state.enabled, false);
  assert.equal(controller.state.status, 'idle');

  const late = makeTileset();
  pending.resolve(late);
  await enabling;
  await flush();
  assert.equal(late.destroyed, true);
  assert.equal(late.destroyCalls, 1);
  assert.equal(viewer.primitivesList.length, 0);
  assert.equal(controller.state.visible, false);
});

test('cityBuildings: fromUrl 同步抛错后可正常重试', async () => {
  let throwSync = true;
  const harness = makeHarness({
    fromUrl: () => {
      harness.calls.push({ url: REEARTH_BUILDINGS_URL, opts: null });
      if (throwSync) throw new Error('sync boom');
      return Promise.resolve(makeTileset());
    },
  });
  const { controller } = harness;
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    await controller.setEnabled(true);
    assert.equal(controller.state.status, 'error');
    assert.equal(controller.state.lastError, 'sync boom');

    harness.advance(60_001);
    throwSync = false;
    await controller.setEnabled(true);
    assert.equal(harness.calls.length, 2);
    assert.equal(controller.state.status, 'ready');
    assert.equal(controller.state.visible, true);
  } finally {
    console.warn = originalWarn;
  }
});

test('cityBuildings: destroy 只销毁一次并解绑地形订阅', async () => {
  const harness = makeHarness();
  const { viewer, credit, controller } = harness;
  await controller.setEnabled(true);
  const ts = viewer.primitivesList[0];
  const renderCount = harness.renders.length;

  controller.destroy();
  assert.equal(ts.destroyCalls, 1);
  assert.equal(ts.destroyed, true);
  assert.equal(viewer.primitivesList.length, 0);
  assert.equal(controller.state.status, 'disposed');
  assert.equal(credit.hidden, true);
  assert.equal(harness.renders.length, renderCount + 1);

  controller.destroy();
  assert.equal(ts.destroyCalls, 1);

  viewer.__terrain.setMode('off');
  assert.equal(harness.renders.length, renderCount + 1);
});

test('cityBuildings: viewer 已销毁时 destroy 仍能释放 tileset', async () => {
  const harness = makeHarness();
  const { viewer, controller } = harness;
  await controller.setEnabled(true);
  const ts = viewer.primitivesList[0];

  viewer.markDestroyed();
  controller.destroy();
  assert.equal(ts.destroyed, true);
  assert.equal(ts.destroyCalls, 1);
});

test('cityBuildings: 偏好存储默认缺失返回 null，写入/清除可往返', () => {
  const map = new Map();
  const storage = {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };

  assert.equal(readStoredCityBuildingsEnabled(storage), null);
  assert.equal(writeStoredCityBuildingsEnabled(true, storage), true);
  assert.equal(map.get(CITY_BUILDINGS_ENABLED_STORAGE_KEY), '1');
  assert.equal(readStoredCityBuildingsEnabled(storage), true);

  assert.equal(writeStoredCityBuildingsEnabled(false, storage), true);
  assert.equal(readStoredCityBuildingsEnabled(storage), false);

  map.set(CITY_BUILDINGS_ENABLED_STORAGE_KEY, 'bogus');
  assert.equal(readStoredCityBuildingsEnabled(storage), null);
  assert.equal(clearStoredCityBuildingsEnabled(storage), true);
  assert.equal(readStoredCityBuildingsEnabled(storage), null);

  assert.equal(readStoredCityBuildingsTier(storage), null);
  assert.equal(writeStoredCityBuildingsTier('detail', storage), true);
  assert.equal(map.get(CITY_BUILDINGS_TIER_STORAGE_KEY), 'detail');
  assert.equal(readStoredCityBuildingsTier(storage), 'detail');
  assert.equal(writeStoredCityBuildingsTier('ultra', storage), false);
  assert.equal(map.get(CITY_BUILDINGS_TIER_STORAGE_KEY), 'detail');
  map.set(CITY_BUILDINGS_TIER_STORAGE_KEY, 'bogus');
  assert.equal(readStoredCityBuildingsTier(storage), null);
  assert.equal(clearStoredCityBuildingsTier(storage), true);
  assert.equal(map.has(CITY_BUILDINGS_TIER_STORAGE_KEY), false);
});

test('cityBuildings: 隐私存储不可用或抛错时安全降级', () => {
  const broken = {
    getItem() {
      throw new Error('denied');
    },
    setItem() {
      throw new Error('quota');
    },
    removeItem() {
      throw new Error('denied');
    },
  };
  assert.equal(readStoredCityBuildingsEnabled(broken), null);
  assert.equal(writeStoredCityBuildingsEnabled(true, broken), false);
  assert.equal(clearStoredCityBuildingsEnabled(broken), false);
  assert.equal(readStoredCityBuildingsTier(broken), null);
  assert.equal(writeStoredCityBuildingsTier('eco', broken), false);
  assert.equal(clearStoredCityBuildingsTier(broken), false);
  assert.equal(readStoredCityBuildingsEnabled(null), null);
  assert.equal(readStoredCityBuildingsTier(null), null);
});

test('buildingsBudget: 三档参数、默认档与预算/帧率状态自洽', () => {
  assert.deepEqual(BUILDINGS_TIER_IDS, ['eco', 'balanced', 'detail']);
  assert.equal(DEFAULT_BUILDINGS_TIER, 'balanced');
  const eco = getBuildingsTier('eco');
  const balanced = getBuildingsTier('balanced');
  const detail = getBuildingsTier('detail');
  assert.equal(eco.maximumScreenSpaceError, 24);
  assert.equal(eco.cacheMiB, 96);
  assert.equal(eco.overflowMiB, 16);
  assert.equal(eco.targetFps, 30);
  assert.equal(balanced.maximumScreenSpaceError, 16);
  assert.equal(balanced.cacheMiB, 256);
  assert.equal(balanced.overflowMiB, 64);
  assert.equal(balanced.targetFps, 45);
  assert.equal(detail.maximumScreenSpaceError, 8);
  assert.equal(detail.cacheMiB, 512);
  assert.equal(detail.overflowMiB, 128);
  assert.equal(detail.targetFps, 60);
  assert.equal(getBuildingsTier('bogus').id, 'balanced');

  assert.equal(buildingsFpsStatus(null, 45), 'unknown');
  assert.equal(buildingsFpsStatus(44.9, 45), 'below-target');
  assert.equal(buildingsFpsStatus(45, 45), 'on-target');
  assert.equal(
    summarizeBuildingsBudget('balanced', { measuredFps: null, t: tr }),
    'Cache 256+64 MiB · target ≥ 45 fps · measuring fps…',
  );
  assert.equal(
    summarizeBuildingsBudget('balanced', { measuredFps: 58.4, t: tr }),
    'Cache 256+64 MiB · target ≥ 45 fps · measured 58 fps (on target)',
  );
  assert.equal(
    summarizeBuildingsBudget('detail', { measuredFps: 42.2, t: tr }),
    'Cache 512+128 MiB · target ≥ 60 fps · measured 42 fps (below target)',
  );
  assert.equal(
    buildingsTierDetail('eco', tr),
    'SSE 24 · cache 96+16 MiB · target 30 fps',
  );
});

test('cityBuildings: 指定档位加载并按档位传入显存/SSE 预算', async () => {
  const harness = makeHarness({ options: { tier: 'detail' } });
  const { controller } = harness;
  assert.equal(controller.state.tier, 'detail');
  assert.deepEqual(controller.state.budget, {
    maximumScreenSpaceError: 8,
    cacheBytes: 512 * 1024 * 1024,
    maximumCacheOverflowBytes: 128 * 1024 * 1024,
    targetFps: 60,
  });

  await controller.setEnabled(true);
  assert.deepEqual(harness.calls[0].opts, {
    maximumScreenSpaceError: 8,
    cacheBytes: 512 * 1024 * 1024,
    maximumCacheOverflowBytes: 128 * 1024 * 1024,
    preloadWhenHidden: false,
  });
});

test('cityBuildings: setTier 原地更新预算不重载，非法档位忽略', async () => {
  const harness = makeHarness();
  const { viewer, controller } = harness;
  await controller.setEnabled(true);
  const ts = viewer.primitivesList[0];

  controller.setTier('detail');
  assert.equal(controller.state.tier, 'detail');
  assert.equal(controller.state.status, 'ready');
  assert.equal(ts.maximumScreenSpaceError, 8);
  assert.equal(ts.cacheBytes, 512 * 1024 * 1024);
  assert.equal(ts.maximumCacheOverflowBytes, 128 * 1024 * 1024);
  assert.equal(controller.state.budget.targetFps, 60);
  assert.equal(harness.calls.length, 1);

  controller.setTier('ultra');
  assert.equal(controller.state.tier, 'detail');
  assert.equal(harness.calls.length, 1);
});

test('cityBuildings: subscribe 收到帧率采样与切档通知，取消后退订，销毁清空', async () => {
  const harness = makeHarness();
  const { viewer, controller } = harness;
  await controller.setEnabled(true);
  const seen = [];
  const unsubscribe = controller.subscribe((state) => {
    seen.push({ fps: state.measuredFps, tier: state.tier });
  });

  viewer.emitPreRender();
  harness.advance(20);
  viewer.emitPreRender();
  // 采样在 preRender 内只记录状态，订阅通知异步合并触发，不阻塞渲染帧。
  assert.equal(seen.length, 0);
  await sleep(5);
  assert.ok(seen.length >= 1);
  assert.ok(seen.at(-1).fps > 45);
  assert.ok(seen.at(-1).fps <= 50.1);

  // 单帧超过 1s（切后台/卡顿）的停顿直接丢弃，不污染 measuredFps。
  const beforeSlow = { fps: controller.state.measuredFps, seen: seen.length };
  viewer.emitPreRender();
  harness.advance(1500);
  viewer.emitPreRender();
  await sleep(5);
  assert.equal(controller.state.measuredFps, beforeSlow.fps);
  assert.equal(seen.length, beforeSlow.seen);

  const beforeTier = seen.length;
  controller.setTier('detail');
  assert.ok(seen.length > beforeTier);
  assert.equal(seen.at(-1).tier, 'detail');

  unsubscribe();
  controller.setTier('eco');
  assert.equal(seen.length, beforeTier + 1);

  let calledAfterDestroy = 0;
  controller.subscribe(() => {
    calledAfterDestroy += 1;
  });
  controller.destroy();
  assert.equal(calledAfterDestroy, 0);
});

test('cityBuildings: 可见时采样帧率、切档/隐藏重置且销毁解绑监听', async () => {
  const harness = makeHarness();
  const { viewer, controller } = harness;
  await controller.setEnabled(true);
  assert.equal(viewer.preRenderListenerCount(), 1);

  viewer.emitPreRender();
  harness.advance(20);
  viewer.emitPreRender();
  assert.ok(controller.state.measuredFps > 45);
  assert.ok(controller.state.measuredFps <= 50.1);

  controller.setTier('eco');
  assert.equal(controller.state.measuredFps, null);

  viewer.__terrain.setMode('local');
  await flush();
  assert.equal(controller.state.measuredFps, null);
  viewer.emitPreRender();
  assert.equal(controller.state.measuredFps, null);

  controller.destroy();
  assert.equal(viewer.preRenderListenerCount(), 0);
  assert.equal(controller.state.measuredFps, null);
});

test('cityBuildings: loading 期间切档，落地 tileset 应用最新档位预算', async () => {
  const pending = deferred();
  const harness = makeHarness({ fromUrl: () => pending.promise });
  const { controller } = harness;
  const enabling = controller.setEnabled(true);
  assert.equal(controller.state.status, 'loading');
  controller.setTier('detail');
  const ts = makeTileset();
  pending.resolve(ts);
  await enabling;
  assert.equal(controller.state.status, 'ready');
  assert.equal(controller.state.tier, 'detail');
  assert.equal(ts.maximumScreenSpaceError, 8);
  assert.equal(ts.cacheBytes, 512 * 1024 * 1024);
  assert.equal(ts.maximumCacheOverflowBytes, 128 * 1024 * 1024);
});

test('cityBuildings: 署名可点击/键盘展开，隐藏时复位，销毁解绑监听', async () => {
  const harness = makeHarness();
  const { viewer, credit, controller } = harness;
  await controller.setEnabled(true);
  assert.equal(credit.title, BUILDINGS_CREDIT_TEXT);
  assert.equal(credit.getAttribute('aria-expanded'), 'false');
  credit.dispatch('click');
  assert.equal(credit.classList.contains('is-expanded'), true);
  assert.equal(credit.getAttribute('aria-expanded'), 'true');
  let prevented = 0;
  credit.dispatch('keydown', {
    key: 'Enter',
    preventDefault() {
      prevented += 1;
    },
  });
  assert.equal(prevented, 1);
  assert.equal(credit.classList.contains('is-expanded'), false);
  assert.equal(credit.getAttribute('aria-expanded'), 'false');
  credit.dispatch('keydown', {
    key: ' ',
    preventDefault() {
      prevented += 1;
    },
  });
  assert.equal(credit.classList.contains('is-expanded'), true);

  viewer.__terrain.setMode('local');
  await flush();
  assert.equal(credit.hidden, true);
  assert.equal(credit.classList.contains('is-expanded'), false);
  assert.equal(credit.getAttribute('aria-expanded'), 'false');
  assert.equal(credit.listenerCount('click'), 1);

  controller.destroy();
  assert.equal(credit.listenerCount('click'), 0);
  assert.equal(credit.listenerCount('keydown'), 0);
});

test('cityBuildings: 销毁清除待触发的帧率通知定时器', async () => {
  const harness = makeHarness();
  const { viewer, controller } = harness;
  await controller.setEnabled(true);
  let calls = 0;
  controller.subscribe(() => {
    calls += 1;
  });
  viewer.emitPreRender();
  harness.advance(20);
  viewer.emitPreRender();
  controller.destroy();
  await sleep(10);
  assert.equal(calls, 0);
});

test('cityBuildings: loading 期间切到非 reearth 地形，落地后仍隐藏且切回不重载', async () => {
  const pending = deferred();
  let calls = 0;
  const harness = makeHarness({
    fromUrl: () => {
      calls += 1;
      return pending.promise;
    },
  });
  const { viewer, credit, controller } = harness;
  const enabling = controller.setEnabled(true);
  await flush();
  assert.equal(controller.state.status, 'loading');
  viewer.__terrain.setMode('off');
  await flush();
  assert.equal(controller.state.blockedByTerrain, true);

  const ts = makeTileset();
  pending.resolve(ts);
  await enabling;
  await flush();
  assert.equal(calls, 1);
  assert.equal(viewer.primitivesList.length, 1);
  assert.equal(ts.show, false);
  assert.equal(controller.state.visible, false);
  assert.equal(controller.state.blockedByTerrain, true);
  assert.equal(credit.hidden, true);
  assert.equal(ts.destroyed, false);

  viewer.__terrain.setMode('reearth');
  await flush();
  assert.equal(calls, 1);
  assert.equal(ts.show, true);
  assert.equal(controller.state.visible, true);
  assert.equal(credit.hidden, false);
});

test('cityBuildings: loading 期间 destroy，晚到 tileset 被销毁且不加入场景', async () => {
  const pending = deferred();
  let calls = 0;
  const harness = makeHarness({
    fromUrl: () => {
      calls += 1;
      return pending.promise;
    },
  });
  const { viewer, controller } = harness;
  const enabling = controller.setEnabled(true);
  await flush();
  controller.destroy();
  const late = makeTileset();
  pending.resolve(late);
  await enabling;
  await flush();
  assert.equal(calls, 1);
  assert.equal(late.destroyed, true);
  assert.equal(viewer.primitivesList.length, 0);
  assert.equal(controller.state.status, 'disposed');
  assert.equal(controller.state.visible, false);
});

test('cityBuildings: loading 期间关闭后 reject 不记错误不进入冷却，可立即重试', async () => {
  const pending = deferred();
  let calls = 0;
  const harness = makeHarness({
    fromUrl: () => {
      calls += 1;
      return calls === 1 ? pending.promise : Promise.resolve(makeTileset());
    },
  });
  const { viewer, controller } = harness;
  const originalWarn = console.warn;
  let warns = 0;
  console.warn = () => {
    warns += 1;
  };
  try {
    const enabling = controller.setEnabled(true);
    await flush();
    await controller.setEnabled(false);
    pending.reject(new Error('late failure'));
    await enabling;
    await flush();
    assert.equal(calls, 1);
    assert.equal(controller.state.status, 'idle');
    assert.equal(controller.state.lastError, null);
    assert.equal(viewer.primitivesList.length, 0);
    assert.equal(warns, 0);

    // 若被误判进 60 秒冷却，这里不会重新发起 fromUrl。
    await controller.setEnabled(true);
    assert.equal(calls, 2);
    assert.equal(controller.state.status, 'ready');
    assert.equal(controller.state.visible, true);
  } finally {
    console.warn = originalWarn;
  }
});

test('cityBuildings: 关闭或非 reearth 地形下 setTier 只保存偏好，不偷发 fromUrl', async () => {
  const harness = makeHarness({ terrainMode: 'local' });
  const { controller } = harness;

  controller.setTier('detail');
  assert.equal(controller.state.tier, 'detail');
  assert.equal(controller.state.status, 'idle');
  assert.equal(harness.calls.length, 0);

  await controller.setEnabled(true);
  assert.equal(harness.calls.length, 0);
  controller.setTier('eco');
  assert.equal(harness.calls.length, 0);

  await controller.setEnabled(false);
  controller.setTier('detail');
  assert.equal(controller.state.tier, 'detail');
  assert.equal(harness.calls.length, 0);

  await controller.setEnabled(true, { forceInNonReearth: true });
  assert.equal(harness.calls.length, 1);
  assert.equal(harness.calls[0].opts.maximumScreenSpaceError, 8);
});
