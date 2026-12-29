import test from 'node:test';
import assert from 'node:assert/strict';
import { isFatalStatus } from '../src/app/failurePolicy.js';
import { ensureTimerOnce } from '../src/app/ensureTimer.js';
import {
  chipState,
  createStatusBar,
  formatUpdated,
} from '../src/ui/statusBar.js';
import { createLocaleSelector } from '../src/ui/localeSelect.js';
import { LOCALES } from '../src/i18n/locale.js';
import {
  civilAircraftModelSpec,
  basePaintModelSpec,
} from '../src/layers/flights/modelSpec.js';
import { liveryModelUrl } from '../src/data/liveryRegistry.js';
import { SNAPSHOT_STALE_MS } from '../src/layers/flights/policy.js';
import {
  MISSING_POLL_LIMIT,
  LANDED_MISSING_POLL_LIMIT,
  ERROR_BACKOFF_INTERVAL,
  POSITION_HISTORY_LIMIT,
  approxDistanceKm,
} from '../src/layers/flights/recordPolicy.js';
import { trackedLabelModelFromText } from '../src/view/trackedReadout.js';
import { createQueries } from '../src/layers/flights/queries.js';
import { normalizeOverlayEntry } from '../src/overlays/worldOverlay.js';
import { openSkySnapshot } from '../src/sources/live/aircraft.js';

test('isFatalStatus treats transport failures and 5xx as fatal', () => {
  assert.equal(isFatalStatus(null), true);
  assert.equal(isFatalStatus(undefined), true);
  assert.equal(isFatalStatus(''), true);
  assert.equal(isFatalStatus('not-a-status'), true);
  assert.equal(isFatalStatus(500), true);
  assert.equal(isFatalStatus(429), false);
  assert.equal(isFatalStatus(404), false);
  assert.equal(isFatalStatus(200), false);
});

test('chipState maps demo/stale/error/live without losing captured error', () => {
  assert.equal(chipState({ mode: 'demo' }).state, 'demo');
  assert.equal(chipState({ mode: 'live', stale: true }).state, 'stale');
  assert.equal(
    chipState({ mode: 'live', stale: true, error: 'boom' }).state,
    'error',
  );
  assert.equal(chipState({ mode: 'live' }).state, 'live');
  assert.equal(chipState({ error: 'boom' }).text, 'ERROR');
});

test('formatUpdated never fabricates a timestamp', () => {
  assert.equal(formatUpdated(null), '—');
  assert.equal(formatUpdated(0), '—');
  assert.equal(formatUpdated('nope'), '—');
  assert.match(
    formatUpdated(Date.UTC(2020, 0, 1, 0, 0, 0)),
    /\d{2}:\d{2}:\d{2}/,
  );
});

test('ensureTimerOnce never creates a second timer or starts after abort', () => {
  let created = 0;
  const createInterval = () => {
    created += 1;
    return { id: created };
  };
  const controller = new AbortController();
  const args = {
    controller,
    pump: () => {},
    refreshMs: 30_000,
    createInterval,
  };

  const first = ensureTimerOnce({ ...args, timer: null });
  assert.equal(created, 1);
  assert.equal(ensureTimerOnce({ ...args, timer: first }), first);
  assert.equal(created, 1);

  controller.abort();
  assert.equal(
    ensureTimerOnce({ ...args, timer: null }),
    null,
    'aborted controller must not create a timer',
  );
  assert.equal(
    ensureTimerOnce({ ...args, timer: null, allowed: false }),
    null,
    'disposed page must not create a timer',
  );
  assert.equal(created, 1);
});

function makeNode() {
  return {
    textContent: '',
    hidden: false,
    dataset: {},
    attributes: {},
    setAttribute(name, value) {
      this.attributes[name] = value;
    },
  };
}

test('setError clears count/tracked so the next render cannot erase ERROR silently', () => {
  const fields = new Map();
  for (const name of ['source', 'count', 'freshness', 'tracked', 'updated']) {
    fields.set(name, makeNode());
  }
  const statusNode = {
    attrs: {},
    setAttribute(name, value) {
      this.attrs[name] = value;
    },
    querySelector(selector) {
      const name = selector.match(/data-field="([^"]+)"/)?.[1];
      return name ? (fields.get(name) ?? null) : null;
    },
  };
  const chipNode = makeNode();
  const bannerNode = makeNode();
  const doc = {
    querySelector(selector) {
      if (selector === '#flight-status') return statusNode;
      if (selector === '#source-chip') return chipNode;
      if (selector === '#fallback-banner') return bannerNode;
      return null;
    },
  };
  const bar = createStatusBar({ doc });
  bar.render(
    { source: 'live', count: 12, mode: 'live', lastUpdate: 1 },
    { callsign: 'MU123' },
  );
  bar.setError('network down');
  assert.equal(fields.get('count').textContent, '0');
  assert.equal(fields.get('tracked').textContent, 'Not tracked');
  assert.equal(statusNode.attrs['data-state'], 'error');
  assert.equal(chipNode.dataset.mode, 'error');

  // An awareness-triggered render during the failure must not silently
  // overwrite the latched ERROR state with LIVE.
  bar.render(
    { source: 'live', count: 12, mode: 'live', lastUpdate: 1 },
    { callsign: 'MU123' },
  );
  assert.equal(statusNode.attrs['data-state'], 'error');
  assert.equal(chipNode.dataset.mode, 'error');
  assert.equal(fields.get('count').textContent, '0');
  assert.equal(fields.get('source').textContent, 'network down');

  // Only a real successful update clears the latch.
  bar.clearError();
  bar.render(
    { source: 'live', count: 12, mode: 'live', lastUpdate: 1 },
    { callsign: 'MU123' },
  );
  assert.equal(statusNode.attrs['data-state'], 'live');
  assert.equal(chipNode.dataset.mode, 'live');
  assert.equal(fields.get('count').textContent, '12');
  assert.equal(fields.get('tracked').textContent, 'MU123');
});

test('a catalog is fetched on demand: t() stays English until prepareLocale', async () => {
  const i18n = await import('../src/i18n/index.js');
  i18n.setLocale('zh-CN');
  assert.equal(i18n.getCatalog('zh-CN'), null);
  assert.equal(i18n.t('Settings'), 'Settings');
  assert.equal(await i18n.prepareLocale('zh-CN'), 'zh-CN');
  assert.notEqual(i18n.getCatalog('zh-CN'), null);
  assert.equal(i18n.t('Settings'), '设置');
  assert.equal(i18n.t('Search'), '搜索');
  i18n.setLocale('en');
  assert.equal(i18n.t('Settings'), 'Settings');
});

test('setLocale stays synchronous and prepareLocale loads the shipped catalog', async () => {
  const i18n = await import('../src/i18n/index.js');
  const applied = i18n.setLocale('zh-CN');
  assert.equal(applied, 'zh-CN');
  assert.equal(typeof applied, 'string');
  assert.equal(await i18n.prepareLocale('zh-CN'), 'zh-CN');
  assert.equal(i18n.t('Settings'), '设置');
  assert.equal(
    i18n.tn(3, '{count} key', 'POWER UP · {count} KEYS WAITING'),
    '增强 · 3 个密钥待配置',
  );
  assert.equal(await i18n.prepareLocale('en'), null);
  assert.equal(await i18n.prepareLocale('xx'), null);
  i18n.setLocale('en');
  assert.equal(i18n.t('Settings'), 'Settings');
});

function makeSelectDoc() {
  const options = [];
  const select = {
    value: '',
    disabled: false,
    listeners: {},
    appendChild(option) {
      options.push(option);
    },
    addEventListener(type, fn) {
      this.listeners[type] = fn;
    },
  };
  const doc = {
    querySelector(selector) {
      return selector === '#locale-select' ? select : null;
    },
    createElement(tag) {
      return { tagName: tag, textContent: '', value: '' };
    },
  };
  return { doc, select, options };
}

test('localeSelect populates every shipped locale and gates a switch until it settles', async () => {
  const { doc, select, options } = makeSelectDoc();
  const calls = [];
  const selector = createLocaleSelector({
    doc,
    onChange: async (next) => {
      calls.push(next);
    },
  });

  assert.ok(selector);
  assert.equal(options.length, LOCALES.length);
  assert.equal(options[0].value, 'en');
  assert.equal(options.at(-1).value, 'zh-CN');
  assert.equal(select.value, 'en');

  selector.choose('zh-CN');
  assert.equal(select.disabled, true, 'select locks while the switch runs');
  // A second choice during the in-flight switch must be ignored: the
  // microtask has not flushed yet and busy is still true.
  selector.choose('en');
  assert.deepEqual(calls, []);

  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(calls, ['zh-CN']);
  assert.equal(select.disabled, false);
  // onChange in this test never applied the locale, so the select snaps
  // back to the page's real locale instead of claiming a lie.
  assert.equal(select.value, 'en');
});

test('localeSelect recovers when the switch fails', async () => {
  const { doc, select } = makeSelectDoc();
  const selector = createLocaleSelector({
    doc,
    onChange: async () => {
      throw new Error('offline');
    },
  });

  selector.choose('zh-CN');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(select.disabled, false);
  assert.equal(select.value, 'en', 'failed switch must not fake success');
});

test('localeSelect returns null without a #locale-select node', () => {
  assert.equal(
    createLocaleSelector({ doc: { querySelector: () => null } }),
    null,
  );
  assert.equal(createLocaleSelector({ doc: null }), null);
});

/* A7 / H2.8.11: ?sel= shared Follow must resolve against the first accepted
 * pump, track on found, and report an explicit readout error on missing /
 * source-unavailable without touching an existing follow. */
test('?sel= shared follow restores after first pump with explicit failure', async () => {
  const prevWindow = globalThis.window;
  const prevLocation = globalThis.location;
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  const makeStatusBar = (errors) => ({
    render() {},
    clearError() {},
    setError: (m) => errors.push(m),
    showBanner() {},
    hideBanner() {},
    bannerVisible: () => false,
    onChipClick: () => () => {},
    onBannerClick: () => () => {},
    setField() {},
    setState() {},
  });
  const makeFlights = (outcome, calls) => ({
    setSource() {},
    init: async () => {},
    enable() {},
    destroy() {},
    update: async () => {},
    getStats: () => ({ mode: 'live', count: 5, source: 'live' }),
    getTrackedSubject: () => null,
    trackById: (id) => {
      calls.push(['track', id]);
      return true;
    },
    resolveTrackingRestoreTarget: async (id, opts) => {
      calls.push(['resolve', id, opts?.origin, opts?.signal?.aborted]);
      return outcome;
    },
  });
  const boot = async (search, outcome) => {
    globalThis.location = { search };
    const { createFlightsApp } = await import('../src/app/createFlightsApp.js');
    const calls = [];
    const errors = [];
    const app = createFlightsApp({
      viewer: {},
      flights: makeFlights(outcome, calls),
      createSource: () => ({}),
      configureClassification: () => {},
      statusBar: makeStatusBar(errors),
      verifyMode: false,
    });
    await app.start();
    app.destroy();
    return { calls, errors };
  };
  try {
    const missing = await boot('?sel=ABC123', {
      status: 'missing',
      reason: 'target-absent-from-snapshot',
    });
    assert.deepEqual(missing.calls[0], [
      'resolve',
      'ABC123',
      'share-restore',
      false,
    ]);
    assert.equal(missing.errors.length, 1);
    assert.match(missing.errors[0], /Share follow restore failed/);
    assert.ok(!missing.calls.some(([kind]) => kind === 'track'));

    const found = await boot('?sel=def456', { status: 'found' });
    assert.equal(found.errors.length, 0);

    const unavailable = await boot('?sel=abc123', {
      status: 'source-unavailable',
    });
    assert.equal(unavailable.errors.length, 1);

    const none = await boot('?demo=480', { status: 'found' });
    assert.equal(none.calls.length, 0);
    assert.equal(none.errors.length, 0);
  } finally {
    globalThis.window = prevWindow;
    globalThis.location = prevLocation;
  }
});

test('civilAircraftModelSpec: b757 family fallback stays disabled for B752', () => {
  const noDirect = civilAircraftModelSpec({
    klass: 'airliner',
    typeCode: 'B752',
    airlineIcao: 'CDC',
  });
  assert.equal(noDirect.exact, true);
  assert.equal(noDirect.familyFallback, false);
  assert.equal(noDirect.modelKey, 'b752');
  assert.equal(noDirect.baseUrl, '/models/fr24/b752.glb');
  assert.equal(noDirect.url, '/models/fr24/b752.glb');

  const direct = civilAircraftModelSpec({
    klass: 'airliner',
    typeCode: 'B752',
    airlineIcao: 'AAL',
  });
  assert.equal(direct.familyFallback, false);
  assert.equal(direct.modelKey, 'b752');
  assert.equal(direct.geometryKey, 'b757');
  assert.equal(direct.baseUrl, '/models/csl/b757.glb');
  assert.equal(direct.url, '/models/liveries/b752/AAL.glb');
  assert.equal(direct.exact, true);
  assert.equal(direct.approximate, false);
  assert.equal(direct.geometrySource, 'dedicated');
});

test('exact is reserved for dedicated airframes, not family defaults', () => {
  const inherited = civilAircraftModelSpec({
    klass: 'airliner',
    typeCode: 'A21N',
  });
  assert.equal(inherited.exact, false);
  assert.equal(inherited.approximate, true);
  assert.equal(inherited.geometrySource, 'family');

  const max = civilAircraftModelSpec({
    klass: 'airliner',
    typeCode: 'B38M',
  });
  assert.equal(max.exact, false);
  assert.equal(max.approximate, true);

  const dedicated = civilAircraftModelSpec({
    klass: 'airliner',
    typeCode: 'B736',
  });
  // B736 has a dedicated hull; only its missing livery may fall back.
  assert.equal(dedicated.geometrySource, 'dedicated');
  assert.equal(dedicated.modelKey, 'b736');
  assert.equal(dedicated.exact, true);

  const fallback = civilAircraftModelSpec({
    klass: 'airliner',
    typeCode: 'B736',
    airlineIcao: 'CCA',
  });
  assert.equal(fallback.modelKey, 'b736');
  assert.equal(fallback.familyFallback, false);
  assert.equal(fallback.exact, true);
  assert.equal(fallback.approximate, false);
  assert.equal(fallback.livery, false);
  assert.match(fallback.url, /b736\.glb$/);
  assert.equal(fallback.geometrySource, 'dedicated');

  const a321 = civilAircraftModelSpec({
    klass: 'airliner',
    typeCode: 'A321',
    airlineIcao: 'AAL',
  });
  assert.equal(a321.modelKey, 'a321');
  assert.equal(a321.familyFallback, false);
  assert.equal(a321.exact, true);
  assert.equal(a321.livery, false);
  assert.match(a321.url, /csl\/types\/a321\.glb$/);

  const a321Approx = civilAircraftModelSpec(
    { klass: 'airliner', typeCode: 'A321', airlineIcao: 'AAL' },
    { preferGeometry: false },
  );
  assert.equal(a321Approx.modelKey, 'a320');
  assert.equal(a321Approx.familyFallback, true);
  assert.equal(a321Approx.exact, false);
});

test('B744 + CLX resolves to the 747-400F freighter hull', () => {
  const spec = civilAircraftModelSpec({
    klass: 'airliner',
    typeCode: 'B744',
    airlineIcao: 'CLX',
  });
  assert.equal(spec.modelKey, 'b74f');
  assert.equal(spec.exact, true);
  assert.equal(spec.approximate, false);
  assert.equal(spec.url, '/models/liveries/b74f/CLX.glb');
});

test('B789 BAW/CSN/QTR/UAL now use the native 787-9 hull; B752 CSL stays exact', () => {
  const b789 = civilAircraftModelSpec({
    klass: 'widebody',
    typeCode: 'B789',
    airlineIcao: 'BAW',
  });
  assert.equal(b789.geometryMismatch, false);
  assert.equal(b789.geometryKey, 'b789');
  assert.equal(b789.baseUrl, '/models/fr24/b789.glb');
  assert.equal(b789.exact, true);
  assert.equal(b789.approximate, false);

  const b752 = civilAircraftModelSpec({
    klass: 'airliner',
    typeCode: 'B752',
    airlineIcao: 'AAL',
  });
  assert.equal(b752.geometryMismatch, false);
  assert.equal(b752.geometryKey, 'b757');
  assert.equal(b752.baseUrl, '/models/csl/b757.glb');
  assert.equal(b752.exact, true);
  assert.equal(b752.approximate, false);

  const trueB789 = civilAircraftModelSpec({
    klass: 'widebody',
    typeCode: 'B789',
    airlineIcao: 'HVN',
  });
  assert.equal(trueB789.geometryMismatch, false);
  assert.equal(trueB789.exact, true);
});

test('civilAircraftModelSpec: family fallback, exactness and livery precedence', () => {
  const a321 = civilAircraftModelSpec({ klass: 'airliner', typeCode: 'A321' });
  assert.equal(a321.modelKey, 'a321');
  assert.equal(a321.exact, true);
  assert.equal(a321.livery, false);
  assert.match(a321.url, /csl\/types\/a321\.glb$/);

  const unknown = civilAircraftModelSpec({
    klass: 'airliner',
    typeCode: 'C919',
  });
  assert.equal(unknown.exact, false);
  assert.ok(unknown.url);

  const painted = civilAircraftModelSpec({
    klass: 'airliner',
    typeCode: 'A320',
    airlineIcao: 'AAL',
  });
  const a320 = civilAircraftModelSpec({ klass: 'airliner', typeCode: 'A320' });
  const directLivery = liveryModelUrl('a320csl', 'AAL');
  const familyLivery = liveryModelUrl('a320', 'AAL');
  // A320 的精确类型 hull 是 a320csl；该航司只在基础家族 a320 有时，必须
  // 连同模型键一起回退，不能只换涂装 URL。AAL 正是这个分支的样本。
  assert.equal(painted.modelKey, directLivery ? 'a320csl' : 'a320');
  assert.equal(painted.livery, Boolean(directLivery || familyLivery));
  assert.equal(painted.url, directLivery || familyLivery || a320.baseUrl);
  assert.equal(
    painted.baseUrl,
    directLivery ? a320.baseUrl : '/models/a320.glb',
  );
  assert.equal(painted.blendAmount, directLivery || familyLivery ? 0.18 : 0.94);

  const base = basePaintModelSpec({
    klass: 'airliner',
    typeCode: 'A320',
    airlineIcao: 'AAL',
  });
  assert.equal(base.livery, false);
  assert.equal(base.baseUrl, a320.baseUrl);
  assert.equal(base.nativeRadiusM, a320.nativeRadiusM);
});

test('STALE window is the 10-minute snapshot contract (A5)', () => {
  assert.equal(SNAPSHOT_STALE_MS, 600000);
});

test('recordPolicy budgets match the guidance contracts (G1/G2)', () => {
  assert.equal(MISSING_POLL_LIMIT, 3);
  assert.equal(LANDED_MISSING_POLL_LIMIT, 1);
  assert.equal(ERROR_BACKOFF_INTERVAL, 20000);
  assert.equal(POSITION_HISTORY_LIMIT, 5);
});

test('approxDistanceKm: zero at identical points, symmetric, sane scale', () => {
  assert.equal(approxDistanceKm(24.5, 118.1, 24.5, 118.1), 0);
  const oneDeg = approxDistanceKm(0, 0, 1, 0);
  assert.ok(oneDeg > 100 && oneDeg < 120);
  assert.equal(
    approxDistanceKm(24.5, 118.1, 25.5, 119.1),
    approxDistanceKm(25.5, 119.1, 24.5, 118.1),
  );
});

test('trackedLabelModelFromText splits lines and carries dim segments (F4)', () => {
  const multi = trackedLabelModelFromText(
    'CS · FL350 · 450 kts\nAirline · A320',
  );
  assert.equal(multi.title, 'CS · FL350 · 450 kts');
  assert.deepEqual(multi.details, ['Airline · A320']);
  assert.equal(multi.titleSegments, undefined);

  const segments = [
    { text: 'CS', dim: false },
    { text: ' · ', dim: false },
    { text: '450 kts', dim: true },
  ];
  const dimmed = trackedLabelModelFromText('CS · 450 kts', '#39d0ff', {
    titleSegments: segments,
  });
  assert.deepEqual(dimmed.titleSegments, segments);
  assert.equal(trackedLabelModelFromText('').title, '');
});

test('resolveTrackingRestoreTarget: abort / invalid / unavailable / missing / found', async () => {
  // Recursive no-op service proxy: createQueries only destructures function
  // slots at construction; the restore path never calls into them.
  const anyService = new Proxy(function () {}, {
    get: (_t, prop) => (prop === Symbol.toPrimitive ? () => '' : anyService),
    apply: () => anyService,
  });
  const tracked = [];
  const outcome = {
    status: 'accepted',
    epoch: 7,
    source: 'OpenSky',
    coverage: 'global',
    ids: new Set(['abc123']),
  };
  const flightState = {
    store: {
      feed: { _lastTrackingRefreshOutcome: outcome },
      records: { data: new Map(), missingPolls: new Map() },
    },
    fleetView: { billboards: new Map([['abc123', {}]]) },
    tracking: { icao: null, entity: null },
    _viewer: null,
    _cockpitContactMode: false,
  };
  const parts = {
    testing: { _clearDisplayFloorStateForTest() {} },
    tracking: {
      _isExplicitTrackingOrigin: () => false,
      _cancelPendingTrackingRestore() {},
      _publishTrackedSelection: () => true,
      _trackFlight: (id, opts) => tracked.push([id, opts?.origin]),
    },
  };
  const queries = createQueries({
    flightState,
    services: anyService,
    parts,
    layer: {},
    resolveAsset: (p) => p,
  }).methods;

  const controller = new AbortController();
  controller.abort('gone');
  assert.equal(
    (
      await queries.resolveTrackingRestoreTarget('abc123', {
        signal: controller.signal,
      })
    ).status,
    'cancelled',
  );
  assert.equal(
    (await queries.resolveTrackingRestoreTarget('  ')).status,
    'missing',
  );

  flightState.store.feed._lastTrackingRefreshOutcome = {
    status: 'rejected',
    epoch: 6,
    source: 'OpenSky',
    coverage: 'global',
  };
  assert.equal(
    (await queries.resolveTrackingRestoreTarget('abc123')).status,
    'source-unavailable',
  );

  flightState.store.feed._lastTrackingRefreshOutcome = outcome;
  assert.equal(
    (await queries.resolveTrackingRestoreTarget('ffffff')).status,
    'missing',
  );
  const found = await queries.resolveTrackingRestoreTarget('abc123');
  assert.equal(found.status, 'found');
  assert.equal(found.refreshEpoch, 7);
  assert.deepEqual(tracked, [['abc123', 'share-restore']]);
});

test('chipState: intentional demo outranks a captured error', () => {
  assert.equal(chipState({ mode: 'demo', error: 'boom' }).state, 'demo');
  assert.equal(chipState({ mode: 'demo', stale: true }).state, 'demo');
});

test('trackedLabelModelFromText: plain single line stays a bare title', () => {
  const model = trackedLabelModelFromText('ABC123');
  assert.equal(model.title, 'ABC123');
  assert.deepEqual(model.details, []);
});

test('P0-5: titleSegments survive normalize, rejoin the exact title, keep dim', () => {
  const tokens = ['CCA123', 'FL350', '480 kts'];
  const segments = tokens.map((text, i) => ({
    text: i < tokens.length - 1 ? `${text} · ` : text,
    dim: i === 2,
  }));
  const model = trackedLabelModelFromText(
    `${tokens.join(' · ')}\nAir China · A320`,
    '#39d0ff',
    { titleSegments: segments },
  );
  const norm = normalizeOverlayEntry('abc123', {
    ...model,
    id: 'abc123',
    variant: 'tracked',
    position: { x: 1, y: 2, z: 3 },
  });
  assert.ok(
    Array.isArray(norm.titleSegments),
    'normalize 必须透传 titleSegments',
  );
  // Σ段文本 == 整行 title → 分段绘制宽度与整行 measure 居中一致（含分隔符）。
  assert.equal(norm.titleSegments.map((s) => s.text).join(''), norm.title);
  assert.equal(norm.titleSegments[2].dim, true);
  assert.equal(norm.titleSegments[0].dim, false);
  const filtered = normalizeOverlayEntry('abc123', {
    ...model,
    id: 'abc123',
    variant: 'tracked',
    position: { x: 1, y: 2, z: 3 },
    titleSegments: [null, { text: '' }, { text: 'ok', dim: 'yes' }],
  });
  assert.deepEqual(filtered.titleSegments, [{ text: 'ok', dim: false }]);
});

test('P2-17: STALE 判的是快照年龄边界，不是常量字面量', () => {
  const now = Date.UTC(2026, 0, 1, 0, 10, 0);
  const fresh = openSkySnapshot(
    { time: Math.floor(now / 1000) - 599, states: [] },
    { now },
  );
  assert.equal(fresh.stale, false);
  assert.equal(fresh.freshness, 'current');
  const old = openSkySnapshot(
    { time: Math.floor(now / 1000) - 601, states: [] },
    { now },
  );
  assert.equal(old.stale, true);
  assert.equal(old.freshness, 'stale');
  const forced = openSkySnapshot(
    { time: Math.floor(now / 1000), states: [] },
    { now, stale: true },
  );
  assert.equal(forced.stale, true);
  const unknown = openSkySnapshot({ states: [] }, { now });
  assert.equal(unknown.freshness, 'unknown');
  // 代理缓存年龄优先于 payload.time：同一份 body 被反复发送时，
  // 只有 X-Feed-Age-Ms 能表达它已经放了多久。
  const headerAged = openSkySnapshot(
    { time: Math.floor(now / 1000), states: [] },
    { now, observedAtMs: now - 600_001 },
  );
  assert.equal(headerAged.stale, true);
  assert.equal(headerAged.ageMs, 600_001);
});

test('增强 B: coordFrame 默认 wgs 恒等，gcj 境内偏移境外恒等', async () => {
  const { setCoordFrame, displayLatLon, getCoordFrame } =
    await import('../src/geo/coordFrame.js');
  const { gcjToWgs } = await import('../src/compat/legacyCapabilities.js');
  setCoordFrame('wgs');
  assert.deepEqual(displayLatLon(24.5, 118.1), [24.5, 118.1]);
  setCoordFrame('gcj');
  assert.equal(getCoordFrame(), 'gcj');
  const [gLat, gLon] = displayLatLon(24.5, 118.1);
  assert.ok(Math.abs(gLat - 24.5) > 1e-4 && Math.abs(gLon - 118.1) > 1e-4);
  const [wLat, wLon] = gcjToWgs(gLat, gLon);
  assert.ok(Math.abs(wLat - 24.5) < 1e-5 && Math.abs(wLon - 118.1) < 1e-5);
  assert.deepEqual(displayLatLon(48.85, 2.35), [48.85, 2.35]); // 巴黎境外恒等
  setCoordFrame('bogus');
  assert.equal(getCoordFrame(), 'wgs');
});

test('增强 A: downsamplePath 保首尾且 ≤400', async () => {
  const { downsamplePath } =
    await import('../src/layers/flights/historyTrack.js');
  const path = Array.from({ length: 5000 }, (_, i) => [i, i, i, i, i, 0]);
  const out = downsamplePath(path, 400);
  assert.equal(out.length, 400);
  assert.deepEqual(out[0], path[0]);
  assert.deepEqual(out[399], path[4999]);
  assert.deepEqual(downsamplePath(path.slice(0, 10), 400), path.slice(0, 10));
});

test('增强 A: historyTrack LRU≤20、坏 id 拒绝、空路径不建 entity', async () => {
  const { createHistoryTrack } =
    await import('../src/layers/flights/historyTrack.js');
  const removed = [];
  const viewer = {
    entities: {
      add: (e) => e,
      remove: (e) => removed.push(e.id),
    },
  };
  const okBody = {
    path: Array.from({ length: 50 }, (_, i) => [
      i,
      24 + i / 100,
      118,
      1000,
      0,
      0,
    ]),
  };
  const fetchImpl = async (url) => ({
    ok: true,
    json: async () => (url.includes('hours=6') ? { path: [] } : okBody),
  });
  const ht = createHistoryTrack(viewer, {
    fetchImpl,
    toPosition: (lon, lat, alt) => ({ lon, lat, alt }),
  });
  assert.deepEqual(await ht.load('zzzzzz'), { ok: false, reason: 'bad-id' });
  assert.deepEqual(await ht.load('abc123', 6), { ok: false, reason: 'empty' });
  for (let i = 0; i < 25; i++) {
    const hex = i.toString(16).padStart(6, '0');
    const res = await ht.load(hex, 24);
    assert.equal(res.ok, true);
  }
  assert.ok(ht.size() <= 20);
  assert.ok(removed.length >= 5);
  assert.ok(removed.every((id) => id.startsWith('hist-')));
  const cached = await ht.load((24).toString(16).padStart(6, '0'), 24);
  assert.equal(cached.cached, true);
  ht.dispose();
  assert.equal(ht.size(), 0);
});

test('增强 C: 同品牌别名 SQC→SIA；AIB 不再误映射 AIC', () => {
  const viaAlias = liveryModelUrl('a320', 'SQC');
  const direct = liveryModelUrl('a320', 'SIA');
  assert.equal(viaAlias, direct);
  // AIB 是 Airbus 试飞，AIC 是印度航空；两者只共用 IATA AI，不能共用涂装。
  // AIB 自己有 Airbus house livery，必须命中 a320/AIB.glb，而不是 AIC。
  assert.equal(liveryModelUrl('a320', 'AIB'), '/models/liveries/a320/AIB.glb');
  assert.notEqual(liveryModelUrl('a320', 'AIB'), liveryModelUrl('a320', 'AIC'));
});

test('无 UV 家族拒发涂装 URL（防 Cesium 着色器编译崩溃）', () => {
  for (const fam of ['ask21', 'atr72', 'mq9', 'b787', 'b747']) {
    assert.equal(liveryModelUrl(fam, 'AAL'), null, fam);
  }
  assert.ok(liveryModelUrl('b737', 'AAL'), '有 UV 家族仍命中');
});

test('增强 D: scoreGpuTier 软件渲染=low、独显=high、未知=medium', async () => {
  const { scoreGpuTier } = await import('../src/compat/legacyCapabilities.js');
  assert.equal(scoreGpuTier('SwiftShader Device'), 'low');
  assert.equal(scoreGpuTier('ANGLE (NVIDIA GeForce RTX 3060)'), 'high');
  assert.equal(scoreGpuTier('Intel(R) UHD Graphics 620'), 'medium');
  assert.equal(scoreGpuTier(''), 'medium');
});

test('R2: 新访客默认 zh-CN，?lang= 与 localStorage 优先级更高', async () => {
  const { resolveLocale } = await import('../src/i18n/locale.js');
  const empty = { getItem: () => null };
  assert.equal(
    resolveLocale({ location: { search: '' }, storage: empty, languages: [] }),
    'zh-CN',
  );
  assert.equal(
    resolveLocale({
      location: { search: '?lang=en' },
      storage: { getItem: () => 'zh-CN' },
      languages: [],
    }),
    'en',
  );
  assert.equal(
    resolveLocale({
      location: { search: '' },
      storage: { getItem: () => 'de' },
      languages: [],
    }),
    'zh-CN',
  );
});

test('R2: 只发中文词表，键规模与英文源一致', async () => {
  const { readFileSync, readdirSync } = await import('node:fs');
  const dir = new URL('../src/i18n/locales/', import.meta.url);
  const files = readdirSync(dir).filter((f) => f.endsWith('.json'));
  assert.deepEqual(files, ['zh-CN.json'], '仅保留中文词表（英文为源语言）');
  const keys = Object.keys(
    JSON.parse(readFileSync(new URL('zh-CN.json', dir), 'utf8')),
  );
  assert.ok(
    keys.length > 600,
    '键规模 sanity（已剪除确认无引用的死键，保留动态片段）',
  );
});

test('R2: demo 源名随 locale 切换（en 不泄漏中文）', async () => {
  const { setLocale } = await import('../src/i18n/index.js');
  const { createDemoFlightSource } =
    await import('../src/sources/demo/index.js');
  const src = createDemoFlightSource({ count: 8 });
  setLocale('en');
  const en = await src.getSnapshot();
  assert.match(en.source, /Demo fleet/);
  assert.doesNotMatch(en.source, /[一-鿿]/);
  setLocale('zh-CN');
  const zh = await src.getSnapshot();
  assert.match(zh.source, /演示机队/);
  setLocale('en');
});
