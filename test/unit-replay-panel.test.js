import test from 'node:test';
import assert from 'node:assert/strict';
import { createReplayPanel } from '../src/ui/replayPanel.js';

function createFakeElement(tag = 'div') {
  const listeners = new Map();
  const attrs = new Map();
  const classes = new Set();
  const el = {
    tagName: String(tag).toUpperCase(),
    id: '',
    className: '',
    textContent: '',
    value: '',
    hidden: false,
    disabled: false,
    title: '',
    type: '',
    dataset: {},
    style: {},
    children: [],
    classList: {
      add: (...c) => c.forEach((x) => classes.add(x)),
      remove: (...c) => c.forEach((x) => classes.delete(x)),
      toggle: (c, force) => {
        if (force === undefined) {
          if (classes.has(c)) classes.delete(c);
          else classes.add(c);
        } else if (force) classes.add(c);
        else classes.delete(c);
      },
      contains: (c) => classes.has(c),
    },
    append(...nodes) {
      this.children.push(...nodes);
    },
    appendChild(node) {
      this.children.push(node);
      return node;
    },
    replaceChildren(...nodes) {
      this.children = [...nodes];
    },
    setAttribute(k, v) {
      attrs.set(k, String(v));
    },
    getAttribute(k) {
      return attrs.has(k) ? attrs.get(k) : null;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    focus() {},
    click() {
      for (const fn of listeners.get('click') ?? [])
        fn({ currentTarget: this });
    },
  };
  return el;
}

function createFakeDoc() {
  const byId = new Map();
  return {
    body: createFakeElement('body'),
    createElement(tag) {
      const el = createFakeElement(tag);
      const originalSetId = Object.getOwnPropertyDescriptor(el, 'id');
      let id = '';
      Object.defineProperty(el, 'id', {
        get: () => id,
        set: (v) => {
          id = String(v);
          byId.set(id, el);
        },
      });
      void originalSetId;
      return el;
    },
    createElementNS(_ns, tag) {
      return createFakeElement(tag);
    },
    getElementById(id) {
      return byId.get(id) ?? null;
    },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('replayPanel: close 后在途 load 晚到不会重新创建 marker（R5-01）', async () => {
  const doc = createFakeDoc();
  const entities = new Map();
  const viewer = {
    camera: { setView() {} },
    entities: {
      add(e) {
        entities.set(e.id, e);
        return e;
      },
      remove(e) {
        entities.delete(e.id);
      },
    },
  };
  const pending = deferred();
  let series = null;
  const panel = createReplayPanel({
    doc,
    viewer,
    flights: { trackById: () => true },
    history: {
      load: () => pending.promise,
      series: () => series,
    },
    getMode: () => 'live',
    getTrackedId: () => null,
    t: (s) => s,
  });
  assert.ok(panel.element);
  panel.openWithTarget('a1d001', 6);
  await Promise.resolve();
  panel.close();
  series = [
    { tMs: 1000, lat: 31.2, lon: 121.4, altM: 8000, speedKmh: 700 },
    { tMs: 2000, lat: 31.3, lon: 121.5, altM: 8500, speedKmh: 720 },
  ];
  pending.resolve({ ok: true });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(panel.isOpen(), false);
  assert.equal(
    entities.size,
    0,
    'closed panel must not re-add cd-replay-marker',
  );
});

test('replayPanel: 成功载入启用分享，失败/加载中禁用分享（R4-08）', async () => {
  const doc = createFakeDoc();
  const entities = new Map();
  const viewer = {
    camera: { setView() {} },
    entities: {
      add: (e) => (entities.set(e.id, e), e),
      remove: (e) => entities.delete(e.id),
    },
  };
  const pending = deferred();
  let series = null;
  const history = { load: () => pending.promise, series: () => series };
  const panel = createReplayPanel({
    doc,
    viewer,
    flights: {},
    history,
    getMode: () => 'live',
    getTrackedId: () => null,
    t: (s) => s,
  });
  const share = panel.element.children
    .flatMap((c) => c.children ?? [])
    .find((c) => c.id === 'rp-share');
  assert.ok(share, 'share button exists');
  panel.openWithTarget('a1d001', 6);
  assert.equal(share.disabled, true, 'disabled while loading');
  series = [
    { tMs: 1000, lat: 31.2, lon: 121.4, altM: 8000, speedKmh: 700 },
    { tMs: 2000, lat: 31.3, lon: 121.5, altM: 8500, speedKmh: 720 },
  ];
  pending.resolve({ ok: true });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(share.disabled, false, 'enabled after successful load');
  assert.equal(entities.has('cd-replay-marker'), true);

  // 同一面板再次加载失败：旧航迹与 marker 必须清掉，分享再次禁用（R5-03）
  const nextLoad = { ok: false, reason: 'empty' };
  history.load = () => Promise.resolve(nextLoad);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false });
  try {
    panel.element.children
      .flatMap((c) => c.children ?? [])
      .find((c) => c.id === 'rp-reload')
      .click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(
      share.disabled,
      true,
      'disabled when load falls back and fails',
    );
    assert.equal(
      entities.has('cd-replay-marker'),
      false,
      'stale marker cleared',
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function findDeep(el, id) {
  if (!el) return null;
  if (el.id === id) return el;
  for (const child of el.children ?? []) {
    const hit = findDeep(child, id);
    if (hit) return hit;
  }
  return null;
}

function makePanel(overrides = {}) {
  const doc = createFakeDoc();
  const entities = new Map();
  const viewer = {
    camera: { setView() {} },
    entities: {
      add: (e) => (entities.set(e.id, e), e),
      remove: (e) => entities.delete(e.id),
    },
  };
  const history = {
    load: () => Promise.resolve({ ok: false, reason: 'empty' }),
    series: () => null,
  };
  const panel = createReplayPanel({
    doc,
    viewer,
    flights: {},
    history,
    getMode: () => 'live',
    getTrackedId: () => null,
    t: (s) => s,
    ...overrides,
  });
  return { panel, doc, entities, viewer, history };
}

const sample = (lat0 = 31.2) => [
  { tMs: 1000, lat: lat0, lon: 121.4, altM: 8000, speedKmh: 700 },
  { tMs: 2000, lat: lat0 + 0.1, lon: 121.5, altM: 8500, speedKmh: 720 },
];

test('replayPanel: 200 空航迹与 502/504/网络失败给出不同文案（R6-01）', async () => {
  const { panel, doc } = makePanel();
  const error = doc.getElementById('rp-error');
  const reload = doc.getElementById('rp-reload');
  const share = doc.getElementById('rp-share');
  const originalFetch = globalThis.fetch;
  const originalTimeout = AbortSignal.timeout;
  AbortSignal.timeout = () => undefined;
  try {
    panel.openWithTarget('a1d001', 6);
    await new Promise((r) => setTimeout(r, 10));

    const cases = [
      [
        { ok: true, json: async () => ({ path: [] }) },
        'No track history for this aircraft',
      ],
      [{ ok: false, status: 504 }, 'Track history query failed. Try again.'],
      [{ ok: false, status: 502 }, 'Track history query failed. Try again.'],
      [
        { ok: true, json: async () => ({ ok: false }) },
        'Track history query failed. Try again.',
      ],
      [
        {
          ok: true,
          json: async () => {
            throw new SyntaxError('html portal');
          },
        },
        'Track history query failed. Try again.',
      ],
      [
        () => Promise.reject(new TypeError('network down')),
        'Track history query failed. Try again.',
      ],
    ];
    for (const [response, expected] of cases) {
      globalThis.fetch =
        typeof response === 'function' ? response : async () => response;
      reload.click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(error.hidden, false);
      assert.equal(error.textContent, expected);
      assert.equal(share.disabled, true);
      assert.equal(share.title, 'No usable track to share yet');
    }
  } finally {
    globalThis.fetch = originalFetch;
    AbortSignal.timeout = originalTimeout;
  }
});

test('replayPanel: 成功载入后分享 title 恢复，旧请求晚到失败不覆盖新目标（R6-04/R6-06）', async () => {
  const doc = createFakeDoc();
  const entities = new Map();
  const viewer = {
    camera: { setView() {} },
    entities: {
      add: (e) => (entities.set(e.id, e), e),
      remove: (e) => entities.delete(e.id),
    },
  };
  const pending = [deferred(), deferred()];
  let call = 0;
  const loaded = new Set();
  const panel = createReplayPanel({
    doc,
    viewer,
    flights: {},
    history: {
      load: (id) => {
        const p = pending[call++];
        return p.promise.then((result) => {
          if (result?.ok) loaded.add(id);
          return result;
        });
      },
      series: (id) =>
        loaded.has(id) ? sample(id === 'a1d002' ? 40 : 31) : null,
    },
    getMode: () => 'live',
    getTrackedId: () => null,
    t: (s) => s,
  });
  const error = findDeep(panel.element, 'rp-error');
  const share = findDeep(panel.element, 'rp-share');
  panel.openWithTarget('a1d001', 6);
  await new Promise((r) => setTimeout(r, 0));
  panel.openWithTarget('a1d002', 6);
  await new Promise((r) => setTimeout(r, 0));
  // A（慢请求）晚到失败，此时 B 仍在加载：不得写入错误或恢复分享。
  pending[0].resolve({ ok: false, reason: 'empty' });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(
    error.hidden,
    true,
    'stale failure must not overwrite loading state',
  );
  assert.equal(share.disabled, true);
  // B 成功：分享启用且 title 还原。
  pending[1].resolve({ ok: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(error.hidden, true);
  assert.equal(share.disabled, false);
  assert.equal(share.title, 'Copy replay link');
  assert.equal(findDeep(panel.element, 'rp-target-name').textContent, 'A1D002');
  panel.close();
});

test('replayPanel: 播放中 close 会停止推进并复位按钮（R6-04）', async () => {
  const doc = createFakeDoc();
  const entities = new Map();
  const viewer = {
    camera: { setView() {} },
    entities: {
      add: (e) => (entities.set(e.id, e), e),
      remove: (e) => entities.delete(e.id),
    },
  };
  const originalRaf = globalThis.requestAnimationFrame;
  const originalCancel = globalThis.cancelAnimationFrame;
  let rafSeq = 0;
  const cancelled = new Set();
  globalThis.requestAnimationFrame = () => ++rafSeq;
  globalThis.cancelAnimationFrame = (id) => cancelled.add(id);
  try {
    const panel = createReplayPanel({
      doc,
      viewer,
      flights: {},
      history: { load: async () => ({ ok: true }), series: () => sample() },
      getMode: () => 'live',
      getTrackedId: () => null,
      t: (s) => s,
    });
    panel.openWithTarget('a1d001', 6);
    await new Promise((r) => setTimeout(r, 20));
    const play = findDeep(panel.element, 'rp-play');
    play.click();
    assert.equal(play.getAttribute('aria-pressed'), 'true');
    assert.ok(rafSeq > 0);
    panel.close();
    assert.equal(play.getAttribute('aria-pressed'), 'false');
    assert.equal(play.textContent, 'Play');
    assert.ok(cancelled.size > 0, 'pending animation frame cancelled');
  } finally {
    globalThis.requestAnimationFrame = originalRaf;
    globalThis.cancelAnimationFrame = originalCancel;
  }
});
