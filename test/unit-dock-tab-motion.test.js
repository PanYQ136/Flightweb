/**
 * 底栏（Command Dock）按钮迷你 ↔ 展开状态机单测
 * （2026-12-29 自 test/unit-ui-state.test.js 按职责拆出）。
 *
 * 覆盖：dockTabMotion 单展开/悬停/键盘焦点/移开延时收回、measureDockTabLabel
 * 测宽与回退、command dock CSS 迷你面与展开态颜色/阴影连续插值契约。
 *
 * 单独运行：
 * node --test-concurrency=1 --import ./test/helpers/register-json-hooks.mjs --test test/unit-dock-tab-motion.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  DOCK_TAB_OPEN_ATTR,
  installDockTabMotion,
  measureDockTabLabel,
} from '../src/ui/dockTabMotion.js';
/* ── 底栏按钮迷你 ↔ 展开状态机：单展开、悬停/聚焦、移开延时收回 ── */
function dockMotionHarness() {
  const timers = [];
  const rafs = [];
  const makeLabel = (width) => ({
    scrollWidth: width,
    style: { width: '' },
    getBoundingClientRect: () => ({ width }),
  });
  const makeButton = (id, labelWidth) => {
    const label = makeLabel(labelWidth);
    const el = {
      id,
      className: 'dock-tab',
      isConnected: true,
      attrs: {},
      style: {
        props: {},
        setProperty(k, v) {
          this.props[k] = String(v);
        },
        getPropertyValue(k) {
          return this.props[k] || '';
        },
      },
      focusVisible: false,
      querySelector: (sel) => (sel === '.dock-tab-label' ? label : null),
      contains: (node) => node === el || node === label,
      closest: (sel) => (sel === '.dock-tab' ? el : null),
      matches: (sel) => sel === ':focus-visible' && el.focusVisible,
      setAttribute(k, v) {
        el.attrs[k] = String(v);
      },
      getAttribute: (k) => el.attrs[k] ?? null,
      removeAttribute(k) {
        delete el.attrs[k];
      },
    };
    return el;
  };
  const buttons = [
    makeButton('cd-btn-search', 26),
    makeButton('cd-btn-panels', 30),
  ];
  const listeners = {};
  const root = {
    contains: (node) => buttons.some((b) => b.contains(node)),
    addEventListener: (type, fn) => {
      (listeners[type] ??= []).push(fn);
    },
    removeEventListener: (type, fn) => {
      listeners[type] = (listeners[type] || []).filter((f) => f !== fn);
    },
    querySelector: (sel) => (sel === '#dock-tabs' ? {} : null),
    querySelectorAll: (sel) => (sel === '.dock-tab' ? buttons : []),
    emit: (type, event) => {
      for (const fn of [...(listeners[type] || [])]) fn({ type, ...event });
    },
  };
  const win = {
    setTimeout(fn) {
      timers.push(fn);
      return timers.length;
    },
    clearTimeout() {},
    requestAnimationFrame(fn) {
      rafs.push(fn);
      return rafs.length;
    },
    cancelAnimationFrame() {},
    addEventListener() {},
    removeEventListener() {},
  };
  const doc = {
    activeElement: null,
    querySelector: (sel) => (sel === '#command-dock' ? root : null),
    addEventListener() {},
    defaultView: win,
  };
  return {
    buttons,
    root,
    doc,
    motion: installDockTabMotion(doc),
    flushTimers: () => {
      while (timers.length) timers.shift()();
    },
    flushRafs: () => {
      while (rafs.length) rafs.shift()();
    },
  };
}

test('dockTabMotion: hover expands one tab, adjacent switch keeps only one open', () => {
  const h = dockMotionHarness();
  const [a, b] = h.buttons;
  const openCount = () =>
    h.buttons.filter((btn) => btn.getAttribute(DOCK_TAB_OPEN_ATTR) === 'true')
      .length;
  assert.equal(a.style.getPropertyValue('--dock-label-w'), '26px');

  h.root.emit('pointerover', { target: a, pointerType: 'mouse' });
  assert.equal(openCount(), 1);
  assert.equal(a.getAttribute(DOCK_TAB_OPEN_ATTR), 'true');
  assert.equal(b.getAttribute(DOCK_TAB_OPEN_ATTR), null);

  h.root.emit('pointerover', { target: b, pointerType: 'mouse' });
  assert.equal(openCount(), 1);
  assert.equal(a.getAttribute(DOCK_TAB_OPEN_ATTR), null);
  assert.equal(b.getAttribute(DOCK_TAB_OPEN_ATTR), 'true');
  assert.equal(b.style.getPropertyValue('--dock-label-w'), '30px');

  // 移出按钮不立即收起，260ms 宽限后回收；期间重新进入会取消定时器。
  h.root.emit('pointerout', {
    target: b,
    pointerType: 'mouse',
    relatedTarget: null,
  });
  assert.equal(b.getAttribute(DOCK_TAB_OPEN_ATTR), 'true');
  h.root.emit('pointerover', { target: a, pointerType: 'mouse' });
  h.flushTimers();
  assert.equal(openCount(), 1);
  assert.equal(a.getAttribute(DOCK_TAB_OPEN_ATTR), 'true');

  h.root.emit('pointerout', {
    target: a,
    pointerType: 'mouse',
    relatedTarget: null,
  });
  h.flushTimers();
  assert.equal(openCount(), 0);
  h.motion.dispose();
});

test('dockTabMotion: touch hover ignored, keyboard focus expands, blur collapses', () => {
  const h = dockMotionHarness();
  const [a, b] = h.buttons;
  h.root.emit('pointerover', { target: a, pointerType: 'touch' });
  assert.equal(a.getAttribute(DOCK_TAB_OPEN_ATTR), null);

  // 鼠标点击获得的焦点（非 focus-visible）不展开。
  h.doc.activeElement = a;
  a.focusVisible = false;
  h.root.emit('focusin', { target: a });
  h.flushRafs();
  assert.equal(a.getAttribute(DOCK_TAB_OPEN_ATTR), null);

  // 键盘 Tab 焦点（focus-visible）展开当前按钮，失焦后延时收起。
  h.doc.activeElement = b;
  b.focusVisible = true;
  h.root.emit('focusin', { target: b });
  assert.equal(b.getAttribute(DOCK_TAB_OPEN_ATTR), 'true');
  h.doc.activeElement = null;
  h.root.emit('focusout', { target: b, relatedTarget: null });
  h.flushTimers();
  assert.equal(b.getAttribute(DOCK_TAB_OPEN_ATTR), null);
  h.motion.dispose();
});

test('dockTabMotion: pointer entering dock panel keeps tab expanded', () => {
  const h = dockMotionHarness();
  const [a] = h.buttons;
  h.root.emit('pointerover', { target: a, pointerType: 'mouse' });
  assert.equal(a.getAttribute(DOCK_TAB_OPEN_ATTR), 'true');
  const panelChild = {
    closest: (sel) => (sel.includes('.cd-search') ? {} : null),
  };
  const contains = h.root.contains;
  h.root.contains = (node) => node === panelChild || contains(node);
  h.root.emit('pointerout', {
    target: a,
    pointerType: 'mouse',
    relatedTarget: panelChild,
  });
  h.flushTimers();
  assert.equal(a.getAttribute(DOCK_TAB_OPEN_ATTR), 'true');
  h.motion.dispose();
});

test('measureDockTabLabel falls back when scrollWidth is zero', () => {
  const label = {
    scrollWidth: 0,
    style: { width: '' },
    getBoundingClientRect: () => ({ width: 37.2 }),
  };
  const props = {};
  const btn = {
    querySelector: () => label,
    style: {
      setProperty: (k, v) => {
        props[k] = v;
      },
    },
  };
  assert.equal(measureDockTabLabel(btn), 38);
  assert.equal(props['--dock-label-w'], '38px');
  assert.equal(label.style.width, '');
});

test('measureDockTabLabel measures full width with an offscreen clone', () => {
  const label = {
    scrollWidth: 26,
    style: { width: '' },
    getBoundingClientRect: () => ({ width: 26 }),
  };
  const props = {};
  let appendedClone = null;
  let removedClone = null;
  const cloneAttrs = {};
  const clone = {
    style: {},
    setAttribute: (k, v) => {
      cloneAttrs[k] = String(v);
    },
    removeAttribute: (k) => {
      delete cloneAttrs[k];
    },
    getBoundingClientRect: () => ({
      width: cloneAttrs['data-dock-measure'] === 'true' ? 75.6 : 36,
    }),
    remove: () => {
      removedClone = clone;
    },
  };
  const parentNode = {
    appendChild: (node) => {
      appendedClone = node;
    },
  };
  const btn = {
    attrs: { 'data-dock-open': 'true' },
    querySelector: () => label,
    style: {
      setProperty: (k, v) => {
        props[k] = v;
      },
    },
    removeAttribute: (k) => {
      delete btn.attrs[k];
    },
    cloneNode: () => clone,
    parentNode,
  };
  assert.equal(measureDockTabLabel(btn), 26);
  assert.equal(props['--dock-label-w'], '26px');
  assert.equal(props['--dock-full-w'], '75.60px');
  assert.equal(appendedClone, clone);
  assert.equal(removedClone, clone);
  assert.equal(cloneAttrs['data-dock-open'], undefined);
  assert.equal(cloneAttrs['data-dock-measure'], 'true');
});

test('command dock CSS: mini surface and open state share continuously interpolable colors/shadows', () => {
  const css = readFileSync(
    new URL('../src/styles/03-lightbox-tools.css', import.meta.url),
    'utf8',
  );
  const bodies = (selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(
      `(?:^|\\n)${escaped}\\s*\\{([\\s\\S]*?)\\n\\}`,
      'g',
    );
    return [...css.matchAll(re)].map((m) => m[1]);
  };
  const [dock] = bodies('#command-dock');
  assert.match(dock, /--dock-grow-ease:\s*cubic-bezier\(0\.22,\s*1,\s*0\.36,\s*1\)/);

  const [base] = bodies('#command-dock .dock-tab');
  assert.ok(base, 'mini dock-tab rule exists');
  assert.match(base, /background-color:\s*rgba\(255,\s*255,\s*255,\s*0\.035\)/);
  assert.doesNotMatch(base, /linear-gradient/);
  assert.match(base, /0 10px 24px rgba\(0,\s*0,\s*0,\s*0\)/);
  assert.match(base, /0 2px 6px rgba\(0,\s*0,\s*0,\s*0\)/);
  assert.match(base, /inset 0 1px 0 rgba\(255,\s*255,\s*255,\s*0\.035\)/);
  assert.match(
    base,
    /background-color var\(--gev-panel-duration,\s*350ms\) var\(--dock-grow-ease\)/,
  );
  assert.match(
    base,
    /box-shadow var\(--gev-panel-duration,\s*350ms\) var\(--dock-grow-ease\)/,
  );
  assert.match(
    base,
    /width var\(--gev-panel-duration,\s*350ms\) var\(--dock-grow-ease\)/,
  );

  const openBodies = bodies("#command-dock .dock-tab[data-dock-open='true']");
  assert.equal(openBodies.length, 2, 'open geometry + surface rules exist');
  assert.doesNotMatch(openBodies.join('\n'), /linear-gradient/);
  assert.match(openBodies[0], /height:\s*var\(--dock-open-h\)/);
  assert.match(openBodies[1], /background-color:\s*rgba\(19,\s*27,\s*37,\s*0\.97\)/);
  assert.match(openBodies[1], /0 10px 24px rgba\(0,\s*0,\s*0,\s*0\.44\)/);
  assert.match(openBodies[1], /0 2px 6px rgba\(0,\s*0,\s*0,\s*0\.3\)/);
  assert.match(openBodies[1], /inset 0 1px 0 rgba\(255,\s*255,\s*255,\s*0\.1\)/);

  const [openActive] = bodies(
    "#command-dock .dock-tab[data-dock-open='true'].is-active,\n#command-dock .dock-tab[data-dock-open='true'][aria-expanded='true']",
  );
  assert.ok(openActive, 'open active rule exists');
  assert.match(openActive, /background-color:\s*rgba\(34,\s*86,\s*146,\s*0\.98\)/);
  assert.match(openActive, /inset 0 1px 0 rgba\(255,\s*255,\s*255,\s*0\.12\)/);

  const [label] = bodies('#command-dock .dock-tab-label');
  assert.match(label, /opacity:\s*0;/);
  const openLabel = bodies(
    "#command-dock .dock-tab[data-dock-open='true'] .dock-tab-label",
  )[0];
  assert.match(openLabel, /opacity:\s*1;/);
});
