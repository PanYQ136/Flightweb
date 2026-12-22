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
import {
  SNAPSHOT_STALE_MS,
  modelHeadingOffsetDeg,
} from '../src/layers/flights/policy.js';
import * as Cesium from 'cesium';
import { buildTrailBody } from '../src/render/trailPath.js';
import {
  familyFromModelUrl,
  toModelSpace as toLightModelSpace,
} from '../src/layers/flights/aircraftLightRig.js';
import {
  MISSING_POLL_LIMIT,
  LANDED_MISSING_POLL_LIMIT,
  ERROR_BACKOFF_INTERVAL,
  POSITION_HISTORY_LIMIT,
  approxDistanceKm,
} from '../src/layers/flights/recordPolicy.js';
import { trackedLabelModelFromText } from '../src/view/trackedReadout.js';
import {
  attitudeLimits,
  sampleHistoryAttitude,
  smoothAttitude,
  stepAttitude,
  targetAttitude,
} from '../src/domain/attitude.js';
import {
  evaluateModelSample,
  rollModelSample,
  stepVisibleFleetModels,
} from '../src/domain/modelInterpolation.js';
import { createQueries } from '../src/layers/flights/queries.js';
import { normalizeOverlayEntry } from '../src/overlays/worldOverlay.js';
import { openSkySnapshot } from '../src/sources/live/aircraft.js';
import {
  ATTITUDE_ROUTES,
  orbitPoint,
  orbitTrack,
} from '../src/sources/demo/routes.js';
import { ATTITUDE_MANEUVERS } from '../src/sources/demo/attitudeManeuvers.js';
import {
  createDemoFleet,
  demoSnapshot,
  demoTrackHistory,
} from '../src/sources/demo/fleet.js';
import {
  EXTREME_ROUTES,
  scenarioPathLengthKm,
  scenarioReferenceUrls,
  scenarioSample,
  scenarioTrackAt,
} from '../src/sources/demo/extremeScenarios.js';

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

test('demo track history: whole current lap at 15 s, behind the display clock', () => {
  const startedAt = Date.UTC(2026, 10, 30, 0, 0, 0);
  const now = startedAt + 20 * 60 * 1000;
  const fleet = createDemoFleet({ count: 1000 });
  const aircraft = fleet.find(
    (item) =>
      !item.ground &&
      item.landingRank === null &&
      !item.route.kind &&
      item.progress0 > 0.2,
  );
  assert.ok(aircraft, 'need a normal airborne demo aircraft');
  const rows = demoTrackHistory(fleet, aircraft.hex, {
    nowMs: now,
    startedAtMs: startedAt,
  });
  const endSec = (now - startedAt) / 1000 - 31;
  const currentLap = Math.floor(
    aircraft.progress0 + endSec / aircraft.durationSec + 1e-9,
  );
  const startSec = (currentLap - aircraft.progress0) * aircraft.durationSec;
  assert.ok(rows.length > 100, 'whole lap, not a 10-minute slice');
  assert.equal(rows[0][0], (startedAt + startSec * 1000) / 1000);
  assert.equal(rows.at(-1)[0], (now - 31_000) / 1000);
  assert.ok(rows.every((row) => row[5] === false && row[3] > 0));

  let maxSegmentKm = 0;
  for (let i = 1; i < rows.length; i += 1) {
    const dt = rows[i][0] - rows[i - 1][0];
    assert.ok(dt > 0 && dt <= 15.5, `15 s spacing, got ${dt}`);
    const [, lat1, lon1] = rows[i - 1];
    const [, lat2, lon2] = rows[i];
    const phi1 = (lat1 * Math.PI) / 180;
    const phi2 = (lat2 * Math.PI) / 180;
    const dPhi = phi2 - phi1;
    const dLambda = ((lon2 - lon1) * Math.PI) / 180;
    const h =
      Math.sin(dPhi / 2) ** 2 +
      Math.cos(phi1) * Math.cos(phi2) * Math.sin(dLambda / 2) ** 2;
    maxSegmentKm = Math.max(maxSegmentKm, 2 * 6371 * Math.asin(Math.sqrt(h)));
  }
  assert.ok(
    maxSegmentKm < 5,
    `15 s segments stay under 5 km, got ${maxSegmentKm}`,
  );
});

test('demo track history: still populated before the 31 s lag warms up', () => {
  const startedAt = Date.UTC(2026, 10, 30, 0, 0, 0);
  const now = startedAt + 14 * 1000; // 页面刚开 14 s，跟踪层还在 30 s 预热
  const fleet = createDemoFleet({ count: 1000 });
  const aircraft = fleet.find(
    (item) =>
      !item.ground &&
      item.landingRank === null &&
      !item.route.kind &&
      item.progress0 > 0.2,
  );
  assert.ok(aircraft, 'need a normal airborne demo aircraft');
  const rows = demoTrackHistory(fleet, aircraft.hex, {
    nowMs: now,
    startedAtMs: startedAt,
  });
  assert.ok(rows.length > 100, 'whole lap even before display lag');
  assert.equal(rows.at(-1)[0], (now - 13_000) / 1000, 'end 1 s behind now');
  assert.ok(
    rows.every((row) => row[5] === false && row[3] > 0),
    'airborne rows only',
  );
});

test('demo getTrack: offline backfill feeds a continuous trail', async () => {
  const { createDemoFlightSource } =
    await import('../src/sources/demo/index.js');
  let clock = Date.UTC(2026, 10, 30, 0, 0, 0);
  const src = createDemoFlightSource({ now: () => clock, count: 400 });
  clock += 30 * 60 * 1000;
  const snapshot = await src.getSnapshot();
  const airborne = snapshot.records.filter((record) => !record.onGround);
  assert.ok(airborne.length > 0);
  let track = null;
  for (const record of airborne.slice(0, 12)) {
    const candidate = await src.getTrack(record.id);
    if (candidate.records.length > 2) {
      track = candidate;
      break;
    }
  }
  assert.ok(track, 'at least one airborne demo track');
  assert.ok(track.records.length > 100, 'whole current lap, not 10 minutes');
  assert.ok(
    track.records.every(
      (point, index) =>
        index === 0 ||
        point.observedAtMs - track.records[index - 1].observedAtMs <= 15_500,
    ),
    '15 s spacing after normalization (last gap can be shorter)',
  );
});

test('attitude: pitch follows vertical rate, ground stays level', () => {
  const climb = targetAttitude({
    onGround: false,
    velocity: 130,
    verticalRate: 15.24,
    turnRateDps: 0,
    klass: 'airliner',
  });
  assert.ok(climb.pitchDeg > 6.5 && climb.pitchDeg < 7, 'climb nose up');
  assert.equal(climb.rollDeg, 0);

  const descent = targetAttitude({
    onGround: false,
    velocity: 130,
    verticalRate: -15.24,
    turnRateDps: 0,
    klass: 'airliner',
  });
  assert.ok(
    descent.pitchDeg < -6.5 && descent.pitchDeg > -7,
    'descent nose down',
  );

  assert.deepEqual(
    targetAttitude({
      onGround: true,
      velocity: 20,
      verticalRate: 5,
      turnRateDps: 3,
      klass: 'airliner',
    }),
    { pitchDeg: 0, rollDeg: 0 },
  );
  assert.deepEqual(targetAttitude(null), { pitchDeg: 0, rollDeg: 0 });
});

test('attitude: bank comes from turnRateDps and is capped by class', () => {
  const heavy = targetAttitude({
    onGround: false,
    velocity: 130,
    verticalRate: 0,
    turnRateDps: 3,
    klass: 'airliner',
  });
  assert.equal(heavy.rollDeg, 15, 'airliner bank cap');

  const light = targetAttitude({
    onGround: false,
    velocity: 130,
    verticalRate: 0,
    turnRateDps: 3,
    klass: 'light',
  });
  assert.equal(light.rollDeg, 30, 'light aircraft bank cap');

  const left = targetAttitude({
    onGround: false,
    velocity: 130,
    verticalRate: 0,
    turnRateDps: -3,
    klass: 'light',
  });
  assert.equal(left.rollDeg, -30, 'negative turn banks left');

  assert.equal(
    targetAttitude({
      onGround: false,
      velocity: 130,
      verticalRate: 0,
      turnRateDps: 0.2,
      klass: 'airliner',
    }).rollDeg,
    0,
    'sub-deadband transponder jitter does not bank',
  );
});

test('attitude: smoothing converges without per-frame track differencing', () => {
  const target = { pitchDeg: 10, rollDeg: 20 };
  const mid = smoothAttitude({ pitchDeg: 0, rollDeg: 0 }, target, 0.7);
  assert.ok(Math.abs(mid.pitchDeg - 6.32) < 0.05);
  assert.ok(Math.abs(mid.rollDeg - 12.64) < 0.05);

  assert.deepEqual(
    smoothAttitude({ pitchDeg: 5, rollDeg: 5 }, target, 0),
    target,
  );

  const settled = smoothAttitude({ pitchDeg: 0, rollDeg: 0 }, target, 3);
  assert.ok(settled.pitchDeg > 9.8 && settled.rollDeg > 19.6);
});

test('attitude: history interpolation removes the poll-interval step', () => {
  const history = [
    { epochMs: 0, velocity: 100, track: 0, verticalRate: 0 },
    { epochMs: 30_000, velocity: 100, track: 30, verticalRate: 15 },
    { epochMs: 60_000, velocity: 100, track: 60, verticalRate: 15 },
  ];
  const meta = {
    onGround: false,
    klass: 'light',
    velocity: 100,
    verticalRate: 15,
    turnRateDps: 0,
  };

  const climb = sampleHistoryAttitude(history, 15_000, meta);
  assert.ok(climb.pitchDeg > 4.2 && climb.pitchDeg < 4.4, 'halfway pitch');
  assert.ok(climb.rollDeg > 9.9 && climb.rollDeg < 10.3, 'local turn bank');

  const cruise = sampleHistoryAttitude(history, 45_000, meta);
  assert.ok(cruise.pitchDeg > 8.4 && cruise.pitchDeg < 8.7, 'halfway climb');
  assert.ok(cruise.rollDeg > 9.9 && cruise.rollDeg < 10.3, 'bank holds');

  assert.deepEqual(
    sampleHistoryAttitude([], 15_000, meta),
    targetAttitude(meta),
    'without a bracket the legacy target is the fallback',
  );
});

test('attitude: follow step honors pitch and roll slew limits', () => {
  const pose = stepAttitude(
    { pitchDeg: 0, rollDeg: 0 },
    { pitchDeg: 10, rollDeg: 20 },
    0.1,
  );
  assert.ok(Math.abs(pose.pitchDeg - 0.3) < 1e-9, 'pitch capped at 3 deg/s');
  assert.ok(Math.abs(pose.rollDeg - 0.6) < 1e-9, 'roll capped at 6 deg/s');
});

test('model heading offset: near FSLTL split by frame, far/CSL 180, URL wins on fallback', () => {
  assert.equal(modelHeadingOffsetDeg('near'), 0);
  assert.equal(modelHeadingOffsetDeg('far'), 180);
  assert.equal(modelHeadingOffsetDeg(undefined), 180);
  assert.equal(
    modelHeadingOffsetDeg('near', '/models/fsltl/b789/b789-wide.glb'),
    0,
  );
  assert.equal(
    modelHeadingOffsetDeg('near', '/models/fsltl/b789/liveries/CSN.glb'),
    0,
  );
  assert.equal(
    modelHeadingOffsetDeg('near', '/models/fsltl/official/B788.glb'),
    270,
  );
  assert.equal(
    modelHeadingOffsetDeg('near', '/models/fsltl/baked/A359_CSZ.glb'),
    270,
  );
  assert.equal(
    modelHeadingOffsetDeg('near', '/models/fsltl/official/SF34.glb'),
    270,
  );
  assert.equal(
    modelHeadingOffsetDeg('near', '/models/liveries/a320/CCA.glb'),
    180,
  );
  assert.equal(modelHeadingOffsetDeg('far', '/models/csl/a310.glb'), 180);
});

test('trail body final tangent follows the displayed model course', () => {
  const fixes = [
    {
      timeSec: 0,
      position: Cesium.Cartesian3.fromDegrees(0, 0, 10000),
      trackDeg: 0,
      speedMps: 200,
      verticalRateMps: 0,
    },
    {
      timeSec: 10,
      position: Cesium.Cartesian3.fromDegrees(0, 0.02, 10000),
      trackDeg: 0,
      speedMps: 200,
      verticalRateMps: 0,
    },
  ];
  const lastBearing = (positions) => {
    const a = positions[positions.length - 2];
    const b = positions[positions.length - 1];
    const enu = Cesium.Transforms.eastNorthUpToFixedFrame(
      b,
      Cesium.Ellipsoid.WGS84,
      new Cesium.Matrix4(),
    );
    const inv = Cesium.Matrix4.inverseTransformation(enu, new Cesium.Matrix4());
    const pa = Cesium.Matrix4.multiplyByPointAsVector(
      inv,
      a,
      new Cesium.Cartesian3(),
    );
    const pb = Cesium.Matrix4.multiplyByPointAsVector(
      inv,
      b,
      new Cesium.Cartesian3(),
    );
    return ((Math.atan2(pb.x - pa.x, pb.y - pa.y) * 180) / Math.PI + 360) % 360;
  };
  const straight = buildTrailBody(fixes, 10, {
    maxPoints: 64,
    normalized: true,
  });
  assert.ok(lastBearing(straight.positions) < 5);
  const aligned = buildTrailBody(fixes, 10, {
    maxPoints: 64,
    normalized: true,
    endTrackDeg: 90,
  });
  const bearing = lastBearing(aligned.positions);
  assert.ok(bearing > 70 && bearing < 110, `expected ~90°, got ${bearing}`);
});

test('aircraft light family/axis: baked near URLs resolve, near/far axes stay distinct', () => {
  assert.equal(familyFromModelUrl('/models/fsltl/baked/A359_CSZ.glb'), 'a359');
  assert.equal(
    familyFromModelUrl('/models/fsltl/baked/B789_hinged.glb'),
    'b789',
  );
  assert.equal(familyFromModelUrl('/models/liveries/a320/CCA.glb'), 'a320');
  assert.equal(familyFromModelUrl('/models/a320.glb'), 'a320');
  assert.equal(familyFromModelUrl('/models/csl/b738-wide.glb'), 'b738');
  // R6/R18：CSL 的 a310 已有真实灯位族，不再落回包围球通用灯组。
  assert.equal(familyFromModelUrl('/models/csl/a310.glb'), 'a310');
  assert.equal(familyFromModelUrl('/models/csl/unknown.glb'), null);
  // 近景：+X 机头、-Y 右翼（+Y 左翼）、+Z 机顶；远景：+X 左翼、-Y 机头、+Z 机顶。
  assert.deepEqual(toLightModelSpace([10, 20, 30], true), [30, -10, 20]);
  assert.deepEqual(toLightModelSpace([10, 20, 30], false), [-10, -30, 20]);
  // CSL SF34：灯位表已是 Cesium 模型局部坐标，轴交换必须恒等。
  assert.deepEqual(toLightModelSpace([10, 20, 30], true, true), [10, 20, 30]);
});

test('attitude: demo aerobatic flag widens the airliner cap', () => {
  const pose = targetAttitude({
    onGround: false,
    velocity: 130,
    verticalRate: 60,
    turnRateDps: 6,
    klass: 'airliner',
    aerobatic: true,
  });
  assert.ok(pose.pitchDeg > 20 && pose.pitchDeg <= 28, 'steep demo pitch');
  assert.ok(pose.rollDeg > 40 && pose.rollDeg <= 50, 'steep demo bank');
  assert.deepEqual(attitudeLimits('aerobatic'), {
    pitchDeg: 28,
    rollDeg: 50,
  });
});

test('attitude: class limits keep heavy jets visually conservative', () => {
  assert.deepEqual(attitudeLimits('airliner'), { pitchDeg: 8, rollDeg: 15 });
  assert.deepEqual(attitudeLimits('widebody'), { pitchDeg: 8, rollDeg: 15 });
  assert.deepEqual(attitudeLimits('light'), { pitchDeg: 12, rollDeg: 30 });
  assert.deepEqual(attitudeLimits('unknown-class'), {
    pitchDeg: 12,
    rollDeg: 30,
  });
});

test('demo attitude probes: orbit geometry turns right/left continuously', () => {
  const center = { latitude: 31, longitude: 121 };
  const north = orbitPoint(center, 8, 0);
  assert.ok(north.latitude > 31, 'angle 0 is north of center');
  assert.ok(Math.abs(north.longitude - 121) < 0.001);

  const east = orbitPoint(center, 8, Math.PI / 2);
  assert.ok(east.longitude > 121, 'angle +90° is east of center');
  assert.ok(Math.abs(east.latitude - 31) < 0.01);

  assert.ok(Math.abs(orbitTrack(center, 8, 0, 1) - 90) < 1, 'clockwise east');
  assert.ok(Math.abs(orbitTrack(center, 8, 0, -1) - 270) < 1, 'counter west');
  assert.ok(
    Math.abs(orbitTrack(center, 8, Math.PI, 1) - 270) < 1,
    'clockwise south is west',
  );
});

test('demo attitude probes: four fixed callsigns cover climb/descend/bank sides', () => {
  assert.equal(ATTITUDE_ROUTES.length, 4);
  const fleet = createDemoFleet({ count: 8 });
  const probes = fleet.filter(
    (item) => item.route.kind === 'orbit' && item.flight.startsWith('ATT'),
  );
  assert.equal(probes.length, 4, 'one fixed probe per attitude route');
  assert.deepEqual(
    probes.map((item) => item.flight),
    ['ATT1', 'ATT2', 'ATT3', 'ATT4'],
  );
  assert.deepEqual(
    probes.map((item) => Math.sign(item.rateFpm)),
    [1, -1, 0, 0],
  );
  assert.deepEqual(
    probes.map((item) => item.route.direction),
    [1, -1, 1, -1],
  );
  for (const probe of probes) {
    assert.equal(
      probe.landingRank,
      null,
      'probes never enter landing schedule',
    );
    assert.ok(probe.durationSec > 0);
  }

  const snapshot = demoSnapshot({ now: 0, startedAt: 0, fleet });
  const rows = snapshot.ac.filter((row) => row.flight?.startsWith('ATT'));
  assert.equal(rows.length, 16, '4 orbit + 12 maneuver probes');
  const orbitRows = rows.filter((row) =>
    ['ATT1', 'ATT2', 'ATT3', 'ATT4'].includes(row.flight),
  );
  assert.ok(orbitRows.every((row) => row.alt_baro === 16000));
  assert.ok(orbitRows.find((row) => row.flight === 'ATT1').baro_rate > 0);
  assert.ok(orbitRows.find((row) => row.flight === 'ATT2').baro_rate < 0);
  assert.equal(orbitRows.find((row) => row.flight === 'ATT3').baro_rate, 0);
});

test('demo attitude maneuvers cover spiral, dive, chandelle and level turns', () => {
  assert.equal(ATTITUDE_MANEUVERS.length, 12);
  assert.deepEqual(
    ATTITUDE_MANEUVERS.map((route) => route.flight),
    Array.from({ length: 12 }, (_, i) => `ATT${i + 5}`),
  );
  assert.ok(ATTITUDE_MANEUVERS.every((route) => route.kind === 'maneuver'));
  assert.ok(ATTITUDE_MANEUVERS.every((route) => route.durationSec > 0));
  assert.ok(
    ATTITUDE_MANEUVERS.every((route) => route.waypoints.length >= 48),
    'maneuvers need dense waypoints for smooth track',
  );

  const ranges = ATTITUDE_MANEUVERS.map((route) => {
    const alts = route.waypoints.map((point) => point.altFt);
    return Math.max(...alts) - Math.min(...alts);
  });
  assert.ok(
    ranges.filter((span) => span > 3000).length >= 6,
    'at least six maneuvers change altitude substantially',
  );
  assert.ok(
    ranges.filter((span) => span === 0).length >= 2,
    'level maneuvers keep altitude',
  );

  const fleet = createDemoFleet({ count: 8 });
  const probes = fleet.filter((item) => item.route.maneuver === true);
  assert.equal(probes.length, 12);
  assert.ok(probes.every((item) => item.landingRank === null));
  assert.ok(probes.every((item) => item.durationSec > 0));
  assert.ok(
    fleet
      .filter(
        (item) =>
          !item.flight.startsWith('ATT') && !item.flight.startsWith('XTR'),
      )
      .every(
        (item) =>
          item.route.kind !== 'maneuver' && item.route.kind !== 'waypoints',
      ),
    'ordinary fleet must not fly maneuver or extreme routes',
  );
});

test('extreme scenarios expose six waypoint routes and fixed probes', () => {
  assert.equal(EXTREME_ROUTES.length, 6);
  assert.ok(EXTREME_ROUTES.every((route) => route.kind === 'waypoints'));
  assert.ok(EXTREME_ROUTES.every((route) => route.durationSec > 0));
  assert.ok(EXTREME_ROUTES.every((route) => route.waypoints.length >= 5));
  assert.ok(
    EXTREME_ROUTES.every((route) => scenarioPathLengthKm(route) > 10),
    'synthetic routes must have a meaningful path',
  );
  assert.ok(scenarioReferenceUrls().length >= 5);

  for (const route of EXTREME_ROUTES) {
    for (const t of [0, 0.25, 0.5, 0.75, 1]) {
      const sample = scenarioSample(route, t);
      assert.ok(Number.isFinite(sample.latitude));
      assert.ok(Number.isFinite(sample.longitude));
      assert.ok(Number.isFinite(sample.altFt));
      assert.ok(Number.isFinite(sample.speedKts));
      assert.ok(Number.isFinite(sample.rateFpm));
      assert.ok(Number.isFinite(sample.progress));
      const track = scenarioTrackAt(route, t);
      assert.ok(track >= 0 && track < 360);
    }
  }

  const fleet = createDemoFleet({ count: 8 });
  const probes = fleet.filter((item) => item.route.kind === 'waypoints');
  assert.equal(probes.length, 6);
  assert.deepEqual(
    probes.map((item) => item.flight),
    ['XTR1', 'XTR2', 'XTR3', 'XTR4', 'XTR5', 'XTR6'],
  );
  assert.ok(probes.every((item) => item.landingRank === null));
  assert.ok(probes.every((item) => item.emergency === true));
  assert.ok(
    fleet
      .filter((item) => !probes.includes(item))
      .every((item) => item.route.kind !== 'waypoints'),
    'ordinary demo fleet must not be assigned extreme waypoint routes',
  );

  const snapshot = demoSnapshot({ now: 0, startedAt: 0, fleet });
  const rows = snapshot.ac.filter((row) => row.flight?.startsWith('XTR'));
  assert.equal(rows.length, 6);
  assert.ok(rows.every((row) => row.emergency === 'general'));
  assert.ok(rows.every((row) => typeof row.phase === 'string'));
  assert.ok(rows.every((row) => typeof row.event === 'string'));
});

test('fleet model per-frame interpolation: t=0/0.5/1 and shortest-arc heading', () => {
  const cloneVec = (v, out = { x: 0, y: 0, z: 0 }) => {
    out.x = v.x;
    out.y = v.y;
    out.z = v.z;
    return out;
  };
  const s = rollModelSample(
    null,
    1000,
    80,
    { x: 0, y: 0, z: 0 },
    350,
    0,
    0,
    cloneVec,
  );
  rollModelSample(s, 1000, 80, { x: 100, y: 200, z: 40 }, 10, 4, 8, cloneVec);
  const p0 = evaluateModelSample(s, 1000);
  const pMid = evaluateModelSample(s, 1040);
  const p1 = evaluateModelSample(s, 1080);
  assert.equal(p0.position.x, 0);
  assert.equal(p0.courseDeg, 350);
  assert.equal(pMid.position.x, 50);
  assert.equal(pMid.position.y, 100);
  assert.equal(pMid.courseDeg, 0);
  assert.equal(pMid.pitchDeg, 2);
  assert.equal(pMid.rollDeg, 4);
  assert.equal(p1.position.x, 100);
  assert.equal(p1.courseDeg, 10);
});

test('fleet model tick rollover: C0 continuous across 80ms tick boundary', () => {
  const cloneVec = (v, out = { x: 0, y: 0, z: 0 }) => {
    out.x = v.x;
    out.y = v.y;
    out.z = v.z;
    return out;
  };
  const s = rollModelSample(
    null,
    1000,
    80,
    { x: 0, y: 0, z: 0 },
    0,
    0,
    0,
    cloneVec,
  );
  rollModelSample(s, 1000, 80, { x: 80, y: 0, z: 0 }, 10, 4, 8, cloneVec);
  const before = evaluateModelSample(s, 1070);
  rollModelSample(s, 1070, 80, { x: 200, y: 40, z: 0 }, 20, 6, 12, cloneVec);
  const after = evaluateModelSample(s, 1070);
  assert.ok(Math.abs(after.position.x - before.position.x) < 1e-9);
  assert.ok(Math.abs(after.courseDeg - before.courseDeg) < 1e-9);
  assert.ok(Math.abs(after.pitchDeg - before.pitchDeg) < 1e-9);
  assert.ok(Math.abs(after.rollDeg - before.rollDeg) < 1e-9);
});

test('fleet model per-frame pass: skips tracked, hidden, unready, and avoids full-fleet scan', () => {
  const cloneVec = (v, out = { x: 0, y: 0, z: 0 }) => {
    out.x = v.x;
    out.y = v.y;
    out.z = v.z;
    return out;
  };
  const s = rollModelSample(
    null,
    1000,
    80,
    { x: 1, y: 2, z: 3 },
    90,
    2,
    5,
    cloneVec,
  );
  const models = new Map([
    ['tracked', { show: true, ready: true }],
    ['hidden', { show: false, ready: true }],
    ['loading', { show: true, ready: false }],
    ['visible', { show: true, ready: true }],
  ]);
  const samples = new Map([
    ['tracked', s],
    ['hidden', s],
    ['loading', s],
    ['visible', s],
  ]);
  const touched = [];
  const count = stepVisibleFleetModels(
    samples,
    models,
    'tracked',
    1040,
    { x: 0, y: 0, z: 0 },
    (id) => touched.push(id),
  );
  assert.deepEqual(touched, ['visible']);
  assert.equal(count, 1);
  assert.equal(
    samples.size,
    1,
    'lazy prune leaves only the live visible sample',
  );
});

test('attitude: fix boundary C0 continuity and 2.5-4s smooth roll transition', () => {
  const history = [
    { epochMs: 0, velocity: 200, verticalRate: 0, track: 0 },
    { epochMs: 15000, velocity: 200, verticalRate: 0, track: 0 },
    { epochMs: 30000, velocity: 200, verticalRate: 10, track: 30 },
  ];
  const meta = {
    onGround: false,
    klass: 'airliner',
    velocity: 200,
    verticalRate: 15,
    turnRateDps: 0.2,
  };
  const atEnd = sampleHistoryAttitude(history, 30000, meta);
  const justPast = sampleHistoryAttitude(history, 30001, meta);
  assert.ok(Math.abs(justPast.pitchDeg - atEnd.pitchDeg) < 0.05);
  assert.ok(Math.abs(justPast.rollDeg - atEnd.rollDeg) < 0.05);

  let pose = { pitchDeg: 0, rollDeg: 0 };
  const target = { pitchDeg: 8, rollDeg: 15 };
  for (let i = 0; i < 180; i++) pose = stepAttitude(pose, target, 1 / 60);
  assert.ok(
    Math.abs(pose.rollDeg - 15) < 0.01,
    'linear ramp reaches 15° in 2.5 s',
  );
  assert.ok(
    Math.abs(pose.pitchDeg - 8) < 0.01,
    'linear ramp reaches 8° in 2.67 s',
  );
});

test('attitude: linear ramp follows a slow moving target without tail lag', () => {
  let pose = { pitchDeg: 0, rollDeg: 0 };
  for (let i = 1; i <= 600; i++) {
    // 1.2°/s roll and 0.6°/s pitch: both targets move slower than the 6/3°/s caps.
    const target = { pitchDeg: i * 0.01, rollDeg: i * 0.02 };
    pose = stepAttitude(pose, target, 1 / 60);
    assert.ok(Math.abs(pose.rollDeg - target.rollDeg) < 1e-9);
    assert.ok(Math.abs(pose.pitchDeg - target.pitchDeg) < 1e-9);
  }
});
