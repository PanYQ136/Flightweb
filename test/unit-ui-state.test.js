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
import { readFileSync } from 'node:fs';
import { esc } from '../src/ui/escape.js';
import { buildSettingsPanelHtml } from '../src/ui/dockExtras/panel.js';
import {
  buildAirportBodyHtml,
  buildAirportView,
  buildNotamSectionHtml,
  formatNotamTime,
  notamViewFromPayload,
  withDeadline,
} from '../src/ui/airportDetail.js';
import { beijingDateKey } from '../src/ui/flightDetailCard.js';
import { createFlightDetailCardLightbox } from '../src/ui/flightDetailCardLightbox.js';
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
import {
  CAMERA_ALTITUDE_ID,
  formatCameraAltitude,
} from '../src/ui/cameraAltitude.js';
import {
  compassDialRotationDeg,
  formatCompassHeading,
  normalizeCompassHeading,
} from '../src/ui/compassHeading.js';
import { setLocale } from '../src/i18n/index.js';
import {
  DOCK_TAB_OPEN_ATTR,
  installDockTabMotion,
  measureDockTabLabel,
} from '../src/ui/dockTabMotion.js';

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
    removeAttribute(k) {
      delete this.attrs[k];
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

/* ── 航班查询日期：与服务端同为 Asia/Shanghai ─────────────────── */
test('航班查询日期按北京时间取日，不受设备本地时区影响', () => {
  assert.equal(beijingDateKey(new Date('2026-12-13T15:30:00Z')), '2026-12-13');
  assert.equal(beijingDateKey(new Date('2026-12-13T16:30:00Z')), '2026-12-14');
  assert.equal(beijingDateKey(new Date('2026-12-13T00:00:00Z')), '2026-12-13');
});

test('withDeadline 在 AbortSignal.any 缺失时仍能响应父信号与超时', async () => {
  const origAny = AbortSignal.any;
  AbortSignal.any = undefined;
  try {
    const parent = new AbortController();
    const combined = withDeadline(parent.signal, 5000);
    assert.equal(combined.aborted, false);
    parent.abort(new Error('parent-abort'));
    assert.equal(combined.aborted, true);
    assert.equal(combined.reason?.message, 'parent-abort');

    const timed = withDeadline(undefined, 50);
    // Node's AbortSignal.timeout uses an unref'ed timer; hold the loop with a
    // normal timer before asserting.
    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.equal(timed.aborted, true);
    assert.equal(timed.reason?.name, 'TimeoutError');
  } finally {
    AbortSignal.any = origAny;
  }
});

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
  assert.ok(html.includes('id="sp-buildings-toggle"'));
  assert.ok(html.includes('sp-buildings-status'));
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

test('E-5 机场照片相册：多图生成滑动轨道、计数与转义署名', () => {
  const v = buildAirportView('ZBAA', {
    photos: [
      {
        src: '/api/airport-image?url=a.jpg',
        credit: { author: '<b>A</b>', license: 'CC BY 4.0' },
      },
      {
        src: '/api/airport-image?url=b.jpg',
        credit: { author: '<i>B</i>', license: 'CC BY-SA 4.0' },
      },
    ],
  });
  assert.equal(v.photo.src, '/api/airport-image?url=a.jpg');
  assert.equal(v.photos.length, 2);
  const html = buildAirportBodyHtml(v, (k) => k);
  assert.ok(html.includes('ad-photo has-gallery'));
  assert.ok(html.includes('ad-photo-track'));
  assert.ok(html.includes('ad-photo-prev'));
  assert.ok(html.includes('ad-photo-next'));
  assert.ok(html.includes('1 / 2'));
  assert.ok(!html.includes('<b>A</b>'), 'credit must be escaped');
  assert.ok(html.includes('&lt;b&gt;A&lt;/b&gt;'));
});

test('机场地面：X-Plane 跑道/机坪摘要进入机场卡，来源与数值转义', () => {
  const v = buildAirportView('ZBAA', {
    info: { nameEn: 'Beijing Capital', lat: 40.079, lon: 116.603 },
    ground: {
      ok: true,
      source: 'xplane-gateway',
      runways: [{ ident: '01/19' }, { ident: '<b>18L</b>/36R' }],
      counts: {
        runways: 3,
        pavements: 98,
        pavementsTotal: 100,
      },
      truncated: false,
    },
  });
  assert.equal(v.ground.source, 'xplane-gateway');
  assert.equal(v.ground.runwayIdents.length, 2);
  assert.equal(v.ground.pavementCount, 98);
  const html = buildAirportBodyHtml(v, (k) => k);
  assert.ok(html.includes('Airport ground (X-Plane Gateway)'));
  assert.ok(html.includes('01/19'));
  assert.ok(html.includes('98 pavements'));
  assert.ok(html.includes('&lt;b&gt;18L&lt;/b&gt;/36R'));
  assert.ok(!html.includes('<b>18L</b>/36R'));
  assert.ok(html.includes('Ground: X-Plane Scenery Gateway (GPL)'));
});

test('机场 NOTAM：字段转义、时间/永久标注、来源与免责声明', () => {
  assert.equal(
    formatNotamTime('PERM', (k) => k),
    'Permanent',
  );
  assert.equal(
    formatNotamTime('2026-12-12T17:00:00.000Z', (k) => k),
    '26-12-12 17:00Z',
  );
  const view = notamViewFromPayload({
    ok: true,
    source: 'faa-nms',
    scope: 'FAA NMS NOTAM repository',
    count: 1,
    truncated: false,
    fetchedAt: '2026-12-13T04:30:00.000Z',
    notams: [
      {
        id: 'NMS_ID_TEST',
        number: 'F5142/26',
        classification: '<b>INTL</b>',
        effectiveStart: '2026-12-12T17:00:00.000Z',
        effectiveEnd: 'PERM',
        text: '<script>alert(1)</script> TWY H4 CLSD',
        icaoLocation: 'ZSSS',
        affectedFir: 'ZSHA',
        selectionCode: 'QXXXX',
      },
    ],
  });
  assert.equal(view.notamStatus, 'ok');
  assert.equal(view.notamCount, 1);
  const v = buildAirportView('ZSSS', view);
  const html = buildAirportBodyHtml(v, (k) => k);
  assert.ok(html.includes('data-notam-section'));
  assert.ok(html.includes('NOTAMs'));
  assert.ok(html.includes('FAA NMS NOTAM repository'));
  assert.ok(html.includes('F5142/26'));
  assert.ok(html.includes('26-12-12 17:00Z'));
  assert.ok(html.includes('Permanent'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt; TWY H4 CLSD'));
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(html.includes('&lt;b&gt;INTL&lt;/b&gt;'));
  assert.ok(html.includes('NMS return only'));
  assert.ok(html.includes('ZSHA · QXXXX'));
  const error = notamViewFromPayload({
    ok: false,
    error: 'credentials-missing',
  });
  assert.equal(error.notamStatus, 'unconfigured');
  assert.equal(error.notams, null);
  const section = buildNotamSectionHtml(
    buildAirportView('ZSSS', error),
    (k) => k,
  );
  assert.ok(section.includes('NOTAM source unavailable'));
  assert.ok(!section.includes('NaN'));
});

test('飞机详情卡相册：多图显示计数与工具条，箭头/键盘循环切换单图隐藏控件', () => {
  const photo = fakeElement('img');
  const photoLarge = fakeElement('img');
  const photoCredit = fakeElement('a');
  const photoOpen = fakeElement('button');
  const photoCountMini = fakeElement('span');
  const photoTools = fakeElement('div');
  const photoCountHero = fakeElement('span');
  const photoPrev = fakeElement('button');
  const photoNext = fakeElement('button');
  const sub = {
    '.fd-lightbox-img': fakeElement('img'),
    '.fd-lightbox-credit': fakeElement('a'),
    '.fd-lightbox-count': fakeElement('span'),
    '.fd-lightbox-close': fakeElement('button'),
    '.fd-lightbox-prev': fakeElement('button'),
    '.fd-lightbox-next': fakeElement('button'),
  };
  const lightbox = Object.assign(fakeElement('div'), {
    hidden: true,
    querySelector: (selector) => sub[selector] || null,
  });
  const doc = Object.assign(fakeElement('document'), {
    activeElement: null,
  });
  const ctrl = createFlightDetailCardLightbox({
    doc,
    lightbox,
    photo,
    photoLarge,
    photoCredit,
    photoOpen,
    photoCountMini,
    photoTools,
    photoCountHero,
    photoPrev,
    photoNext,
    t: (k) => k,
  });
  ctrl.setEntries([
    { src: 'a.jpg', photographer: 'A', link: null, source: 'Planespotters' },
    { src: 'b.jpg', photographer: 'B', link: null, source: 'Planespotters' },
    { src: 'c.jpg', photographer: 'C', link: null, source: 'Planespotters' },
  ]);
  assert.equal(photoCountMini.textContent, '1 / 3');
  assert.equal(photoCountHero.textContent, '1 / 3');
  assert.equal(photoCountMini.hidden, false);
  assert.equal(photoTools.hidden, false);
  assert.equal(photoPrev.disabled, false);
  assert.equal(photoNext.disabled, false);
  photoNext.listeners.click[0]();
  assert.equal(photoLarge.src, 'b.jpg');
  assert.equal(photoCountMini.textContent, '2 / 3');
  photoLarge.listeners.keydown[0]({ key: 'ArrowRight', preventDefault() {} });
  assert.equal(photoLarge.src, 'c.jpg');
  assert.equal(photoCountMini.textContent, '3 / 3');
  photoLarge.listeners.keydown[0]({ key: 'ArrowRight', preventDefault() {} });
  assert.equal(photoLarge.src, 'a.jpg', 'arrow wraps around');

  ctrl.setEntries([{ src: 'only.jpg', photographer: 'Only' }]);
  assert.equal(photoCountMini.hidden, true);
  assert.equal(photoTools.hidden, true);
  assert.equal(photoPrev.disabled, true);
  assert.equal(photoNext.disabled, true);
  assert.equal(photoCountHero.textContent, '');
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

test('layerState P2：重复 lo 整包拒绝、原型键返回 null/缺省、数组入参抛 TypeError', () => {
  assert.equal(dec('v=2&l=f&lo=f.e.1&lo=f.m.a'), null, 'repeated lo rejected');
  const protoState = dec(
    'v=2&l=k.r&lo=k.o.constructor_k.m.__proto___k.u.toString_r.f.constructor',
  );
  assert.ok(protoState);
  assert.equal(
    protoState.options.wind.overlay,
    'speed',
    'constructor must not hit Object.prototype; absentValue applies',
  );
  assert.equal(protoState.options.wind.model, 'gfs');
  assert.equal(protoState.options.wind.units, 'km/h');
  assert.equal(protoState.options.radio.filter, 'all');
  assert.equal(
    dec('v=2&l=f').options.flights.models3d,
    false,
    'omitted e keeps absentValue false',
  );
  assert.equal(
    dec('v=2&l=k').options.wind.overlay,
    'speed',
    'omitted o keeps absentValue speed',
  );
  assert.throws(() => validateLayerStateAllocations([]), TypeError);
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

test('camera altitude: 读数按米/公里分档且短到能放进 50px 小卡', () => {
  setLocale('en');
  assert.equal(CAMERA_ALTITUDE_ID, 'camera-altitude');
  assert.deepEqual(formatCameraAltitude(0), { value: '0', unit: 'm' });
  assert.deepEqual(formatCameraAltitude(850), { value: '850', unit: 'm' });
  assert.deepEqual(formatCameraAltitude(9030.476869808575), {
    value: '9.03',
    unit: 'km',
  });
  assert.deepEqual(formatCameraAltitude(35000), {
    value: '35.0',
    unit: 'km',
  });
  assert.deepEqual(formatCameraAltitude(Number.NaN), {
    value: '—',
    unit: '',
  });
  assert.deepEqual(formatCameraAltitude(-1), { value: '—', unit: '' });
});

test('compass heading normalizes Cesium radians and rotates dial opposite heading', () => {
  const rad = (deg) => (deg * Math.PI) / 180;
  assert.equal(normalizeCompassHeading(0), 0);
  assert.equal(normalizeCompassHeading(rad(90)), 90);
  assert.equal(normalizeCompassHeading(rad(180)), 180);
  assert.equal(normalizeCompassHeading(rad(270)), 270);
  assert.equal(normalizeCompassHeading(Math.PI * 2), 0);
  assert.equal(normalizeCompassHeading(-Math.PI * 4), 0);
  assert.equal(Object.is(normalizeCompassHeading(-Math.PI * 4), -0), false);
  assert.equal(normalizeCompassHeading(rad(-90)), 270);
  assert.equal(normalizeCompassHeading(Number.NaN), 0);
  assert.equal(normalizeCompassHeading(Number.POSITIVE_INFINITY), 0);
  assert.equal(normalizeCompassHeading(rad(359.98)), 0);

  assert.equal(compassDialRotationDeg(0), 0);
  assert.equal(Object.is(compassDialRotationDeg(0), -0), false);
  assert.equal(compassDialRotationDeg(90), -90);
  assert.equal(compassDialRotationDeg(270), -270);
  assert.equal(compassDialRotationDeg(359.96), 0);
  assert.equal(compassDialRotationDeg(360), 0);
  assert.equal(compassDialRotationDeg(Number.NaN), 0);

  assert.equal(formatCompassHeading(0), '000°');
  assert.equal(formatCompassHeading(7), '007°');
  assert.equal(formatCompassHeading(89.6), '090°');
  assert.equal(formatCompassHeading(359.4), '359°');
  assert.equal(formatCompassHeading(359.9), '000°');
  assert.equal(formatCompassHeading(-90), '270°');
  assert.equal(formatCompassHeading(720), '000°');
  assert.equal(formatCompassHeading(Number.NaN), '000°');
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
