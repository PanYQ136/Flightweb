/**
 * 代码审查整改批次（ui/app/state/quality/data）新增单测：
 *  - E-5：innerHTML 动态插值转义（esc / 设置面板模板 / 机场面板 body）。
 *  - E-7：layerState 死码清理后解码行为不变（未知图层 token 整体拒绝、
 *    未知选项 token 跳过、legacy token 账本永久契约、models3d absentValue）。
 *  - D-4/D-5：共享 toast / 按钮工厂行为契约。
 *  - D-14/E-3：createFlightsApp 拆分后 switchTo/switchFeed 骨架语义不变。
 *
 * 单独运行：
 * node --test-concurrency=1 --import ./test/helpers/register-json-hooks.mjs --test test/unit-ui-state.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { esc } from '../src/ui/escape.js';
import { buildSettingsPanelHtml } from '../src/ui/dockExtras/panel.js';
import {
  buildAirportBodyHtml,
  buildAirportView,
} from '../src/ui/airportDetail.js';
import { createToolbarButton } from '../src/ui/button.js';
import {
  createMapControlsToast,
  notifyMapControlsToast,
  MAP_CONTROLS_TOAST_ID,
} from '../src/ui/toast.js';
import {
  decodeLayerStateParams,
  encodeLayerStateParams,
  LEGACY_LAYER_STATE_TOKENS,
  LAYER_STATE_TOKEN_RESERVATIONS,
  parseLayerStateTokenReservations,
  validateLayerStateAllocations,
  isExplicitLayerStateOrigin,
} from '../src/state/layerState.js';
import { scenarioAttitude } from '../src/sources/demo/scenarioAttitude.js';

/* ── 轻量 fake DOM（仅覆盖 toast/button 用到的表面）────────────── */
function fakeClassList(log = []) {
  const set = new Set();
  return {
    add: (c) => {
      log.push(['add', c]);
      set.add(c);
    },
    remove: (c) => {
      log.push(['remove', c]);
      set.delete(c);
    },
    contains: (c) => set.has(c),
    toggle: (c, force) => {
      const on = force === undefined ? !set.has(c) : force;
      if (on) set.add(c);
      else set.delete(c);
      return on;
    },
  };
}
function fakeElement(tagName, log = []) {
  return {
    tagName,
    id: '',
    type: '',
    className: '',
    textContent: '',
    title: '',
    hidden: false,
    removed: false,
    attrs: {},
    style: {},
    listeners: {},
    classList: fakeClassList(log),
    reflowReads: 0,
    get offsetWidth() {
      this.reflowReads += 1;
      return 1;
    },
    setAttribute(k, v) {
      this.attrs[k] = String(v);
    },
    getAttribute(k) {
      return this.attrs[k] ?? null;
    },
    addEventListener(type, fn) {
      (this.listeners[type] ??= []).push(fn);
    },
    removeEventListener(type, fn) {
      this.listeners[type] = (this.listeners[type] || []).filter(
        (f) => f !== fn,
      );
    },
    appendChild() {},
    remove() {
      this.removed = true;
    },
  };
}

/* ── E-5：转义 ─────────────────────────────────────────────────── */
test('E-5 esc：HTML 特殊字符全转义，null/undefined 安全', () => {
  assert.equal(
    esc('<img src=x onerror="alert(1)">&\''),
    '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;&amp;&#39;',
  );
  assert.equal(esc(null), '');
  assert.equal(esc(undefined), '');
  assert.equal(esc(123), '123');
  assert.equal(esc('北京首都 ZBAA'), '北京首都 ZBAA');
});

test('E-5 设置面板模板：恶意文案不得以原始 HTML 进入 innerHTML', () => {
  const evil = '<script>alert(1)</script>';
  const html = buildSettingsPanelHtml(() => evil);
  assert.ok(!html.includes('<script>'), 'raw <script> must not survive');
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  // 静态结构保留（外观不变）。
  assert.ok(html.includes('id="sp-main-page"'));
  assert.ok(html.includes('id="quality-settings-host"'));
  assert.ok(html.includes('name="settings-basemap"'));
});

test('E-5 机场面板 body：跑道/METAR/呼号等外部数据全部转义，数值字段不受影响', () => {
  const v = buildAirportView('ZBAA', {
    info: {
      nameEn: 'Beijing Capital',
      lat: 40.079,
      lon: 116.603,
      runways: '<img src=x onerror=alert(1)>',
      frequencies: [{ type: '<b>TWR</b>', mhz: 118.1 }],
    },
    metar: { raw: '<script>bad()</script>', category: '<i>IFR</i>' },
    nearby: [{ callsign: '<img onerror=x>', distance: 12000, altitudeM: 9000 }],
  });
  const html = buildAirportBodyHtml(v, (k) => k);
  assert.ok(!html.includes('<img src=x'), 'runway injection must be escaped');
  assert.ok(!html.includes('<script>'), 'METAR injection must be escaped');
  assert.ok(!html.includes('<b>TWR</b>'), 'frequency type must be escaped');
  assert.ok(!html.includes('<i>IFR</i>'), 'METAR category must be escaped');
  assert.ok(!html.includes('<img onerror=x>'), 'callsign must be escaped');
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(html.includes('&lt;script&gt;bad()&lt;/script&gt;'));
  assert.ok(html.includes('&lt;b&gt;TWR&lt;/b&gt; 118.100'));
  assert.ok(html.includes('&lt;i&gt;IFR&lt;/i&gt;'));
  // 数值格式化与静态结构不变。
  assert.ok(html.includes('40.079, 116.603'));
  assert.ok(html.includes('12 km'));
  assert.ok(html.includes('9000 m'));
  assert.ok(html.includes('ad-credit'));
});

/* ── E-7：解码行为不变 ─────────────────────────────────────────── */
const dec = (qs) => decodeLayerStateParams(new URLSearchParams(qs));

test('E-7 未知图层 token 仍整体拒绝（不得改成静默跳过）', () => {
  assert.equal(dec('v=2&l=f.zz'), null);
  assert.equal(dec('v=2&l=f..k'), null);
  assert.equal(dec('v=2&l=f.f'), null, 'duplicate members rejected');
  assert.equal(dec('v=2&l=f&l=k'), null, 'repeated l fields rejected');
  assert.equal(dec('v=1&l=f'), null, 'version gate intact');
  assert.equal(dec('l=f'), null);
});

test('E-7 未知选项 token 仍被跳过，其余选项照常解码', () => {
  const state = dec('v=2&l=f&lo=f.z.1_f.e.1');
  assert.ok(state, 'unknown option token must not reject the payload');
  assert.deepEqual(state.enabledLayerIds, ['flights']);
  assert.equal(state.options.flights.models3d, true);
});

test('E-7 已移除图层的 legacy token 仍可解码（military=m 永久保留）', () => {
  const state = dec('v=2&l=m');
  assert.ok(state);
  assert.deepEqual(state.enabledLayerIds, ['military']);
  assert.equal(LEGACY_LAYER_STATE_TOKENS.military, 'm');
  assert.equal(LEGACY_LAYER_STATE_TOKENS.flights, 'f');
  assert.ok(Object.isFrozen(LEGACY_LAYER_STATE_TOKENS));
});

test('E-7 models3d absentValue 语义不变：省略=旧默认 OFF，显式 1=ON', () => {
  assert.equal(dec('v=2&l=f').options.flights.models3d, false);
  assert.equal(dec('v=2&l=f&lo=f.e.1').options.flights.models3d, true);
  assert.equal(dec('v=2&l=f&lo=f.e.0').options.flights.models3d, false);
});

test('E-7 encode/decode 往返一致（含跟踪 ID 与多图层）', () => {
  const original = dec('v=2&l=f.k&lo=f.e.1_f.m.a_f.t.abc123_k.m.i');
  assert.ok(original);
  const params = encodeLayerStateParams(new URLSearchParams('v=2'), original);
  const roundTrip = decodeLayerStateParams(params);
  assert.deepEqual(roundTrip, original);
  assert.equal(roundTrip.options.flights.selectedFlightsTrackingId, 'abc123');
});

test('E-7 token 账本校验逻辑保留：legacy 改动/缺失必须抛错', () => {
  const rows = Object.entries(LAYER_STATE_TOKEN_RESERVATIONS);
  assert.ok(parseLayerStateTokenReservations(rows));
  const tampered = rows.map(([id, token]) =>
    id === 'flights' ? [id, 'zz'] : [id, token],
  );
  assert.throws(() => parseLayerStateTokenReservations(tampered), /immutable/);
  const missing = rows.filter(([id]) => id !== 'military');
  assert.throws(() => parseLayerStateTokenReservations(missing), /military/);
  assert.equal(
    validateLayerStateAllocations({ ...LAYER_STATE_TOKEN_RESERVATIONS }),
    true,
  );
  assert.throws(
    () =>
      validateLayerStateAllocations({
        ...LAYER_STATE_TOKEN_RESERVATIONS,
        flights: 'z',
      }),
    /changed or removed/,
  );
});

test('E-7 isExplicitLayerStateOrigin 活代码语义保留', () => {
  assert.equal(isExplicitLayerStateOrigin('user'), true);
  assert.equal(isExplicitLayerStateOrigin('voice'), true);
  assert.equal(isExplicitLayerStateOrigin('tool'), true);
  assert.equal(isExplicitLayerStateOrigin('share-restore'), false);
  assert.equal(isExplicitLayerStateOrigin(undefined), false);
});

/* ── D-4/D-5：共享助手行为契约 ─────────────────────────────────── */
test('D-5 按钮工厂：属性写入与原四份副本一致', () => {
  const doc = { createElement: (tag) => fakeElement(tag) };
  const b = createToolbarButton({
    doc,
    id: 'mc-north',
    className: 'mc-btn',
    text: 'North up',
    label: 'North up',
  });
  assert.equal(b.id, 'mc-north');
  assert.equal(b.type, 'button');
  assert.equal(b.className, 'mc-btn');
  assert.equal(b.textContent, 'North up');
  assert.equal(b.title, 'North up');
  assert.equal(b.getAttribute('aria-label'), 'North up');
  const glyph = createToolbarButton({
    doc,
    id: 'cd-btn-search',
    className: 'cd-btn',
    text: '⌕',
    label: 'Search aircraft',
  });
  assert.equal(glyph.textContent, '⌕');
  assert.equal(glyph.title, 'Search aircraft');
});

test('D-4 toast：显示序列 = 文案→显形→移除 is-on→reflow→加回 is-on', () => {
  const log = [];
  const toast = fakeElement('span', log);
  const doc = {
    getElementById: (id) => (id === MAP_CONTROLS_TOAST_ID ? toast : null),
  };
  notifyMapControlsToast('hello', doc);
  assert.equal(toast.textContent, 'hello');
  assert.equal(toast.hidden, false);
  assert.deepEqual(log, [
    ['remove', 'is-on'],
    ['add', 'is-on'],
  ]);
  assert.equal(toast.reflowReads, 1);
  // 宿主缺失时静默跳过（原各副本同语义）。
  notifyMapControlsToast('ignored', { getElementById: () => null });
});

test('D-4 toast 本体：role=status、animationend 自隐、dispose 全清', () => {
  const doc = { createElement: (tag) => fakeElement(tag) };
  const t = createMapControlsToast(doc);
  assert.equal(t.element.id, MAP_CONTROLS_TOAST_ID);
  assert.equal(t.element.getAttribute('role'), 'status');
  assert.equal(t.element.hidden, true);
  t.notify('located');
  assert.equal(t.element.hidden, false);
  assert.equal(t.element.classList.contains('is-on'), true);
  const [onEnd] = t.element.listeners.animationend;
  onEnd();
  assert.equal(t.element.hidden, true);
  assert.equal(t.element.classList.contains('is-on'), false);
  t.dispose();
  assert.equal(t.element.listeners.animationend.length, 0);
  assert.equal(t.element.removed, true);
});

/* ── D-14/E-3：切换骨架语义 ────────────────────────────────────── */
test('D-14 createFlightsApp：switchTo/switchFeed 共用骨架，guard/回滚/恢复不变', async () => {
  const prevWindow = globalThis.window;
  const prevLocation = globalThis.location;
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  globalThis.location = { search: '?demo=10&realtime=0' };
  try {
    const banners = [];
    const errors = [];
    const statusBar = {
      render() {},
      clearError() {},
      setError: (m) => errors.push(m),
      showBanner: (b) => banners.push(b),
      hideBanner() {},
      bannerVisible: () => banners.length > 0,
      onChipClick: () => () => {},
      onBannerClick: () => () => {},
      setField() {},
      setState() {},
      dispose() {},
    };
    let failNextUpdate = false;
    const flights = {
      setSource() {},
      init: async () => {},
      enable() {},
      destroy() {},
      update: async () => {
        if (failNextUpdate) {
          failNextUpdate = false;
          throw new Error('boom');
        }
      },
      getStats: () => ({ mode: 'live', count: 5, source: 'live' }),
      getTrackedSubject: () => null,
      getTrackedInfo: () => null,
      getTrackedDetail: () => null,
    };
    const { createFlightsApp } = await import('../src/app/createFlightsApp.js');
    const app = createFlightsApp({
      viewer: {},
      flights,
      createSource: () => ({}),
      configureClassification: () => {},
      statusBar,
      verifyMode: false,
    });
    await app.start();
    assert.equal(app.mode, 'demo');
    assert.equal(app.feed, 'demo');
    assert.equal(await app.switchTo('demo'), false, 'same-mode guard');
    assert.equal(await app.switchTo('live'), true);
    assert.equal(app.mode, 'live');
    assert.equal(app.switching, false);
    assert.equal(
      await app.switchFeed('adsblol'),
      true,
      'live→live feed switch',
    );
    assert.equal(app.feed, 'adsblol');
    assert.equal(await app.switchFeed('adsblol'), false, 'same-feed guard');
    // 失败路径：feed 先回滚（即使 abort 也要回滚），再恢复到先前模式。
    failNextUpdate = true;
    assert.equal(await app.switchFeed('adsbfi'), false);
    assert.equal(app.feed, 'adsblol', 'feed rolled back on failure');
    assert.equal(app.mode, 'live', 'recovered to previous mode');
    assert.equal(app.switching, false);
    assert.ok(banners.length >= 1, 'failure surfaces a banner');
    app.destroy();
  } finally {
    globalThis.window = prevWindow;
    globalThis.location = prevLocation;
  }
});

test('scenario attitude: waypoint corner produces bank, not pitch-only', () => {
  const route = {
    durationSec: 120,
    waypoints: [
      { latitude: 0, longitude: 0, altFt: 10000, speedKts: 200, phase: 'a' },
      { latitude: 0, longitude: 1, altFt: 10000, speedKts: 200, phase: 'b' },
      { latitude: 1, longitude: 1, altFt: 0, speedKts: 0, phase: 'c' },
    ],
  };
  const straight = scenarioAttitude(route, 0.1);
  assert.equal(straight.rollDeg, 0, 'straight leg stays level');
  assert.equal(straight.pitchDeg, 0, 'level leg has no pitch');

  const corner = scenarioAttitude(route, 0.5);
  assert.ok(Math.abs(corner.rollDeg) > 20, 'corner banks visibly');
  assert.ok(Math.abs(corner.turnRateDps) > 1, 'corner turn rate is alive');

  const ground = scenarioAttitude(route, 1);
  assert.equal(ground.pitchDeg, 0, 'ground contact is level');
  assert.equal(ground.rollDeg, 0, 'ground contact does not bank');
});
