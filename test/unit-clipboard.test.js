import test from 'node:test';
import assert from 'node:assert/strict';
import { copyText } from '../src/ui/clipboard.js';

function makeDoc({ execResult = true, throwExec = false } = {}) {
  const removed = [];
  const area = {
    value: '',
    style: {},
    attrs: {},
    focused: false,
    selected: false,
    range: null,
    parent: null,
    setAttribute(k, v) {
      this.attrs[k] = v;
    },
    focus() {
      this.focused = true;
    },
    select() {
      this.selected = true;
    },
    setSelectionRange(a, b) {
      this.range = [a, b];
    },
    remove() {
      removed.push(this);
      this.parent = null;
    },
  };
  const dialog = {
    children: [],
    appendChild(node) {
      node.parent = dialog;
      dialog.children.push(node);
      return node;
    },
  };
  const active = {
    closest(sel) {
      return sel.includes('dialog') ? dialog : null;
    },
  };
  const doc = {
    activeElement: active,
    body: dialog,
    createElement(tag) {
      assert.equal(tag, 'textarea');
      return area;
    },
    execCommand(cmd) {
      assert.equal(cmd, 'copy');
      if (throwExec) throw new Error('denied');
      return execResult;
    },
  };
  return { doc, area, dialog, removed };
}

test('copyText prefers navigator.clipboard and writes exact text', async () => {
  let written = '';
  const { doc, removed } = makeDoc();
  const ok = await copyText('https://example.test/?a=1', doc, {
    async writeText(text) {
      written = text;
    },
  });
  assert.equal(ok, true);
  assert.equal(written, 'https://example.test/?a=1');
  assert.equal(removed.length, 0);
});

test('copyText falls back to a readonly 16px textarea inside the active dialog', async () => {
  const { doc, area, dialog, removed } = makeDoc();
  const ok = await copyText('https://example.test/replay', doc, {
    async writeText() {
      throw new Error('denied');
    },
  });
  assert.equal(ok, true);
  assert.equal(dialog.children.length, 1);
  assert.equal(area.value, 'https://example.test/replay');
  assert.equal(area.attrs.readonly, '');
  assert.equal(area.style.fontSize, '16px');
  assert.equal(area.focused, true);
  assert.equal(area.selected, true);
  assert.deepEqual(area.range, [0, 'https://example.test/replay'.length]);
  assert.equal(area.parent, null);
  assert.equal(removed.length, 1);
});

test('copyText reports false and still removes textarea when execCommand fails', async () => {
  const { doc, area } = makeDoc({ throwExec: true });
  const ok = await copyText('text', doc, {});
  assert.equal(ok, false);
  assert.equal(area.parent, null);
});