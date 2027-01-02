/**
 * 手机底部抽屉（flightDetailCardSheet）定位单测。
 *
 * 覆盖：localStorage 未命中不再被 Number(null)=0 钉死在 minBottom、
 * 刘海屏 safe-area（iPhone 17 Pro top 62 / bottom 34）下的最小/最大 bottom 夹取、
 * 拖动越界归位与 resize 重算。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFlightDetailCardSheet } from '../src/ui/flightDetailCardSheet.js';

function sheetHarness({ mobile = true, height = 600, innerHeight = 874, saved = null, safeTop = 0, safeBottom = 0 } = {}) {
  const storage = new Map();
  if (saved != null) storage.set('k', String(saved));
  let winListeners = {};
  let docListeners = {};
  const probeValues = { paddingTop: `${safeTop}px`, paddingBottom: `${safeBottom}px` };
  const host = {
    appended: [],
    appendChild(node) {
      host.appended.push(node);
    },
  };
  const doc = {
    body: host,
    createElement() {
      return {
        style: { cssText: '' },
        remove() {
          host.appended = host.appended.filter((n) => n !== this);
        },
      };
    },
    addEventListener(type, fn) {
      (docListeners[type] ??= []).push(fn);
    },
    removeEventListener(type, fn) {
      docListeners[type] = (docListeners[type] || []).filter((f) => f !== fn);
    },
    defaultView: {
      innerHeight,
      matchMedia: () => ({ matches: mobile }),
      getComputedStyle() {
        return probeValues;
      },
      addEventListener(type, fn) {
        (winListeners[type] ??= []).push(fn);
      },
      removeEventListener(type, fn) {
        winListeners[type] = (winListeners[type] || []).filter((f) => f !== fn);
      },
    },
  };
  const headListeners = {};
  const head = {
    addEventListener(type, fn) {
      (headListeners[type] ??= []).push(fn);
    },
  };
  const classSet = new Set();
  const root = {
    style: { bottom: '' },
    hidden: false,
    classList: {
      add: (c) => classSet.add(c),
      remove: (c) => classSet.delete(c),
      contains: (c) => classSet.has(c),
    },
    getBoundingClientRect: () => ({ height, bottom: innerHeight - 88, top: innerHeight - 88 - height }),
    querySelector: (sel) => (sel === '.fd-head' ? head : null),
    setPointerCapture() {},
  };
  const sheet = createFlightDetailCardSheet({
    doc,
    root,
    getStorage: () => ({
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
    }),
    storageKey: 'k',
    minBottom: 88,
  });
  const fireDoc = (type, event) => (docListeners[type] || []).forEach((fn) => fn(event));
  const fireWin = (type, event) => (winListeners[type] || []).forEach((fn) => fn(event));
  const fireHead = (type, event) => (headListeners[type] || []).forEach((fn) => fn(event));
  return { sheet, root, storage, probeValues, fireDoc, fireWin, fireHead, setInnerHeight: (v) => { doc.defaultView.innerHeight = v; } };
}

test('详情卡抽屉：无存档时首次定位落在 88px 而不是被 Number(null)=0 钉死', () => {
  const h = sheetHarness();
  h.sheet.applyPosition();
  // 没有存档时 applyPosition 显式写入 88px，不会让 CSS 148px 定位把卡片抬高
  assert.equal(h.root.style.bottom, '88px');
});

test('详情卡抽屉：iPhone 17 Pro 安全区 minBottom=88+34，maxBottom 扣除 safe-top', () => {
  const h = sheetHarness({ safeTop: 62, safeBottom: 34, height: 600, innerHeight: 874 });
  h.sheet.applyPosition();
  assert.equal(h.root.style.bottom, '122px');
  // 存了旧的低位 88：夹到安全区后的最小值 122
  assert.equal(h.storage.get('k'), undefined);
  assert.ok(h.root.getBoundingClientRect());
});

test('详情卡抽屉：有存档时夹在 [minBottom+safe-bottom, vh-h-8-safe-top] 区间', () => {
  const low = sheetHarness({ saved: 10, safeTop: 62, safeBottom: 34, height: 600, innerHeight: 874 });
  low.sheet.applyPosition();
  assert.equal(low.root.style.bottom, '122px'); // max(122, 10)

  const high = sheetHarness({ saved: 300, safeTop: 62, safeBottom: 34, height: 600, innerHeight: 874 });
  high.sheet.applyPosition();
  // maxBottom = 874 - 600 - 8 - 62 = 204
  assert.equal(high.root.style.bottom, '204px');

  const mid = sheetHarness({ saved: 160, safeTop: 62, safeBottom: 34, height: 600, innerHeight: 874 });
  mid.sheet.applyPosition();
  assert.equal(mid.root.style.bottom, '160px');
});

test('详情卡抽屉：拖动越过安全区时夹回 min/max，松手保存夹取后的值', () => {
  const h = sheetHarness({ safeTop: 62, safeBottom: 34, height: 600, innerHeight: 874 });
  h.sheet.applyPosition();
  const start = { button: 0, pointerId: 3, clientY: 500, target: { closest: () => null }, preventDefault() {} };
  h.fireHead('pointerdown', start);
  assert.equal(h.root.classList.contains('is-dragging'), true);
  // 向上拖 1000px → 试图超过顶端，应夹在 maxBottom=204
  h.fireDoc('pointermove', { pointerId: 3, clientY: -500 });
  assert.equal(h.root.style.bottom, '204px');
  // 向下拖 1000px → 试图沉到底，应夹在 122
  h.fireDoc('pointermove', { pointerId: 3, clientY: 1500 });
  assert.equal(h.root.style.bottom, '122px');
  h.fireDoc('pointerup', { pointerId: 3 });
  assert.equal(h.root.classList.contains('is-dragging'), false);
  assert.equal(h.storage.get('k'), '122');
});

test('详情卡抽屉：桌面宽度不接管 inline bottom；resize 后按新安全区重算', () => {
  const desktop = sheetHarness({ mobile: false, saved: 200 });
  desktop.root.style.bottom = '88px';
  desktop.sheet.applyPosition();
  assert.equal(desktop.root.style.bottom, '');

  const h = sheetHarness({ safeTop: 0, safeBottom: 0, height: 600, innerHeight: 884 });
  h.sheet.applyPosition();
  assert.equal(h.root.style.bottom, '88px');
  // 旋转/进入刘海屏场景：resize 后读取新的 safe-bottom
  h.probeValues.paddingTop = '62px';
  h.probeValues.paddingBottom = '34px';
  h.setInnerHeight(874);
  h.fireWin('resize');
  assert.equal(h.root.style.bottom, '122px');
});
