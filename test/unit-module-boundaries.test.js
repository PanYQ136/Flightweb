import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

test('tracking delegates the trail lifecycle to one module', () => {
  const tracking = read('src/layers/flights/tracking.js');
  assert.match(tracking, /from '\.\/trackingTrail\.js'/);
  assert.match(tracking, /createTrackingTrail\(/);
  assert.doesNotMatch(tracking, /function _backfillTrail/);
  assert.doesNotMatch(tracking, /function _appendTrailFix/);
  const trail = read('src/layers/flights/trackingTrail.js');
  assert.match(trail, /export function createTrackingTrail/);
  assert.match(trail, /backfillTrail/);
});

test('rendering delegates the tracked-model driver without a cycle', () => {
  const rendering = read('src/layers/flights/rendering.js');
  assert.match(rendering, /from '\.\/trackedModelDriver\.js'/);
  assert.match(rendering, /createTrackedModelDriver\(/);
  assert.doesNotMatch(rendering, /function _updateTrackedModel/);
  const driver = read('src/layers/flights/trackedModelDriver.js');
  assert.match(driver, /export function createTrackedModelDriver/);
  assert.match(driver, /trackedPoseFromRecord/);
  assert.doesNotMatch(
    driver,
    /rec0?\?\.meta\?\.|groundSpeedKt|\.gsKt|\.speedKt/,
  );
  assert.doesNotMatch(driver, /from '\.\/rendering\.js'/);
});

test('detail-card markup and copy live outside the DOM controller', () => {
  const card = read('src/ui/flightDetailCard.js');
  assert.match(card, /from '\.\/flightDetailCardContent\.js'/);
  assert.match(card, /DETAIL_CARD_HTML/);
  assert.doesNotMatch(card, /const LABELS = \{/);
  const content = read('src/ui/flightDetailCardContent.js');
  assert.match(content, /export const DETAIL_CARD_HTML/);
  assert.match(content, /export const LIGHTBOX_HTML/);
  assert.match(content, /export const LABELS/);
  assert.doesNotMatch(content, /from '\.\/flightDetailCard\.js'/);
});

test('detail-card local history is a side-effect-free module', () => {
  const card = read('src/ui/flightDetailCard.js');
  assert.match(card, /from '\.\/flightDetailHistory\.js'/);
  assert.doesNotMatch(card, /const HISTORY_KEY =/);
  const history = read('src/ui/flightDetailHistory.js');
  assert.match(history, /export function createFlightHistory/);
  assert.doesNotMatch(history, /from '\.\/flightDetailCard\.js'/);
  assert.doesNotMatch(history, /document\./);
});

test('detail-card formatters stay pure and outside the controller', () => {
  const card = read('src/ui/flightDetailCard.js');
  assert.match(card, /from '\.\/flightDetailFormatters\.js'/);
  assert.doesNotMatch(card, /const historyLabel =/);
  const formatters = read('src/ui/flightDetailFormatters.js');
  assert.match(formatters, /export function formatClock/);
  assert.match(formatters, /export function formatAgo/);
  assert.doesNotMatch(formatters, /document\./);
  assert.doesNotMatch(formatters, /from '\.\/flightDetailCard\.js'/);
});

test('queries delegates read-only inventory surfaces', () => {
  const queries = read('src/layers/flights/queries.js');
  assert.match(queries, /from '\.\/queriesInventory\.js'/);
  assert.match(queries, /createInventoryQueries\(\{ flightState, parts \}\)/);
  assert.doesNotMatch(queries, /getAllContacts\(\) \{/);
  const inventory = read('src/layers/flights/queriesInventory.js');
  assert.match(inventory, /export function createInventoryQueries/);
  assert.doesNotMatch(inventory, /from '\.\/queries\.js'/);
});

test('queries methods split stays composed and one-way', () => {
  const entry = read('src/layers/flights/queriesMethods.js');
  assert.match(entry, /from '\.\/queriesParams\.js'/);
  assert.match(entry, /from '\.\/queriesTracking\.js'/);
  assert.match(entry, /from '\.\/queriesRead\.js'/);
  assert.match(entry, /createQueryParamsMethods\(/);
  assert.match(entry, /createQueryTrackingMethods\(/);
  assert.match(entry, /createQueryReadMethods\(/);
  assert.doesNotMatch(entry, /^\s{4}setParams\(/m);
  assert.doesNotMatch(entry, /^\s{4}setTrackedFlaps\(/m);

  for (const [file, factory] of [
    ['queriesParams.js', 'createQueryParamsMethods'],
    ['queriesTracking.js', 'createQueryTrackingMethods'],
    ['queriesRead.js', 'createQueryReadMethods'],
  ]) {
    const source = read(`src/layers/flights/${file}`);
    assert.match(source, new RegExp(`export function ${factory}`));
    assert.doesNotMatch(
      source,
      /\b(?:from\s+|import\s*\(\s*)['"]\.\/(?:queriesMethods|queries)\.js['"]/,
    );
    assert.doesNotMatch(source, /\bthis\.\w+/);
  }
});

test('detail-card weather requests live in their own module', () => {
  const card = read('src/ui/flightDetailCard.js');
  const sources = read('src/ui/flightDetailCardSources.js');
  assert.match(sources, /from '\.\/flightDetailWeather\.js'/);
  assert.match(sources, /createWeatherFetchers\(/);
  assert.doesNotMatch(card, /const fetchMetar =/);
  assert.doesNotMatch(card, /createWeatherFetchers\(/);
  const weather = read('src/ui/flightDetailWeather.js');
  assert.match(weather, /export function createWeatherFetchers/);
  assert.doesNotMatch(weather, /document\./);
  assert.doesNotMatch(weather, /from '\.\/flightDetailCard\.js'/);
});

test('detail-card sources and panels stay one-way and DOM-free', () => {
  const card = read('src/ui/flightDetailCard.js');
  assert.match(card, /from '\.\/flightDetailCardSources\.js'/);
  assert.match(card, /from '\.\/flightDetailCardPanels\.js'/);
  assert.match(card, /createFlightDetailSources\(/);
  assert.match(card, /createFlightDetailPanels\(/);
  assert.doesNotMatch(card, /function paintProfile\(/);
  assert.doesNotMatch(card, /function ensureFlightLog\(/);

  const sources = read('src/ui/flightDetailCardSources.js');
  assert.match(sources, /export function createFlightDetailSources/);
  assert.doesNotMatch(sources, /\bdocument\s*\./);
  assert.doesNotMatch(
    sources,
    /\b(?:from\s+|import\s*\(\s*)['"]\.\/(?:flightDetailCard|flightDetailCardPanels)(?:\.js)?['"]/,
  );

  const panels = read('src/ui/flightDetailCardPanels.js');
  assert.match(panels, /export function createFlightDetailPanels/);
  assert.doesNotMatch(panels, /\bdocument\s*\./);
  assert.doesNotMatch(
    panels,
    /\b(?:from\s+|import\s*\(\s*)['"]\.\/(?:flightDetailCard|flightDetailCardSources)(?:\.js)?['"]/,
  );
});

test('OpenSky provider split keeps modules one-way and facade exports intact', () => {
  const entry = read('server/providers/aircraft/opensky.js');
  assert.match(entry, /from '\.\/openskyAuth\.js'/);
  assert.match(entry, /from '\.\/openskyPolicy\.js'/);
  assert.match(entry, /from '\.\/openskySnapshotState\.js'/);
  assert.match(entry, /from '\.\/openskySnapshotRefresh\.js'/);
  assert.match(entry, /export \{ openSkyClientCredentials, getOpenSkyToken \}/);
  assert.match(entry, /openSkyBboxForView/);
  assert.doesNotMatch(entry, /\blet _openskyToken\b/);
  assert.doesNotMatch(entry, /\basync function fetchOpenSkyStates\b/);
  assert.doesNotMatch(entry, /\bconst _openskyCache\b/);

  for (const [file, exportPattern] of [
    ['openskyAuth.js', /export async function getOpenSkyToken/],
    ['openskyPolicy.js', /export const openSkyPolicyState/],
    ['openskySnapshotState.js', /export const openSkySnapshotState/],
    [
      'openskySnapshotRefresh.js',
      /export function startOpenSkySnapshotRefresh/,
    ],
  ]) {
    const source = read(`server/providers/aircraft/${file}`);
    assert.match(source, exportPattern);
    assert.doesNotMatch(
      source,
      /\b(?:from\s+|import\s*\(\s*)['"]\.\/opensky\.js['"]/,
    );
  }

  const auth = read('server/providers/aircraft/openskyAuth.js');
  assert.doesNotMatch(auth, /from '\.\/openskySnapshotRefresh\.js'/);
  const state = read('server/providers/aircraft/openskySnapshotState.js');
  assert.doesNotMatch(state, /from '\.\/openskyPolicy\.js'/);
  const refresh = read('server/providers/aircraft/openskySnapshotRefresh.js');
  assert.match(refresh, /from '\.\/openskyAuth\.js'/);
  assert.match(refresh, /from '\.\/openskyPolicy\.js'/);
  assert.match(refresh, /from '\.\/openskySnapshotState\.js'/);
});

test('Cesium private node fields stay inside the compatibility adapter', () => {
  const privateAccess = /\._(?:runtimeNodes?|transformToRoot|name)\b/;
  for (const rel of [
    'src/layers/flights/aircraftPoseCore.js',
    'src/layers/flights/aircraftPose.js',
    'src/layers/flights/queriesMethods.js',
    'src/layers/flights/queriesParams.js',
    'src/layers/flights/queriesTracking.js',
    'src/layers/flights/queriesRead.js',
    'runtime-check.html',
  ]) {
    assert.doesNotMatch(read(rel), privateAccess, rel);
  }
  const adapter = read('src/layers/flights/cesiumModelNodes.js');
  assert.match(adapter, /export function listModelNodeNames/);
  assert.match(adapter, /export function modelNodeTransformToRoot/);
  assert.match(adapter, privateAccess);
});

test('groundFloor is one factory with an explicit terrain facade', () => {
  const factory = read('src/services/groundFloor.js');
  const facade = read('src/geo/groundFloor.js');
  assert.match(
    factory,
    /export function createGroundFloor\(\{ terrain, signal \}\)/,
  );
  assert.doesNotMatch(factory, /from '\.\.\/state\/terrainHeights\.js'/);
  assert.match(
    facade,
    /import \{ createGroundFloor \} from '\.\.\/services\/groundFloor\.js'/,
  );
  assert.match(
    facade,
    /import \* as terrain from '\.\.\/state\/terrainHeights\.js'/,
  );
  assert.match(facade, /createGroundFloor\(\{ terrain \}\)/);
  assert.doesNotMatch(
    facade,
    /function coarseFloorCoord|function floorAltitudeM/,
  );
});

test('detail card is loaded through the lazy facade, never directly by app shell', () => {
  const app = read('src/app/createFlightsApp.js');
  assert.match(app, /from '\.\/lazyFlightDetailCard\.js'/);
  assert.doesNotMatch(
    app,
    /\b(?:from\s+|import\s*\(\s*)['"]\.\.\/ui\/flightDetailCard(?:\.js)?['"]/,
  );
  const facade = read('src/app/lazyFlightDetailCard.js');
  assert.match(
    facade,
    /import\(\s*['"]\.\.\/ui\/flightDetailCard\.js['"]\s*\)/,
  );
  assert.doesNotMatch(
    facade,
    /^\s*import\s+[^;]+from\s+['"]\.\.\/ui\/flightDetailCard\.js['"]/m,
  );
});

test('flights entry is explicit app assembly, not the old data singleton', () => {
  assert.equal(existsSync(path.join(ROOT, 'src/data/flights.js')), false);
  const entry = read('src/app/flightsLayer.js');
  assert.match(
    entry,
    /import \{ defaultSurface \} from '\.\.\/state\/surfaceServices\.js'/,
  );
  assert.match(entry, /createApplicationFlights\(\{/);
  assert.match(entry, /surface: defaultSurface/);
  assert.doesNotMatch(entry, /from '[^']*data\/flights/);
});

test('aircraftPose split stays one-way and keeps private fields inside adapter', () => {
  const entry = read('src/layers/flights/aircraftPose.js');
  assert.match(entry, /from '\.\/aircraftPoseBuiltin\.js'/);
  assert.match(entry, /from '\.\/aircraftPoseRebase\.js'/);
  assert.match(entry, /from '\.\/aircraftPoseSpinners\.js'/);
  assert.match(entry, /from '\.\/aircraftPoseDiagnostics\.js'/);
  assert.match(
    entry,
    /export \{ createBuiltinAnimDriver \} from '\.\/aircraftPoseBuiltin\.js'/,
  );
  assert.doesNotMatch(entry, /function nodeRestFromMatrix/);
  assert.doesNotMatch(entry, /function createBuiltinAnimDriver/);

  const privateAccess = /\._(?:runtimeNodes?|transformToRoot|name)\b/;
  for (const [file, exportPattern] of [
    ['aircraftPoseBuiltin.js', /export function createBuiltinAnimDriver/],
    ['aircraftPoseRebase.js', /export function rebaseToTarget/],
    ['aircraftPoseSpinners.js', /export function buildPoseSpinners/],
    ['aircraftPoseDiagnostics.js', /export function createPoseDiagnostics/],
  ]) {
    const source = read(`src/layers/flights/${file}`);
    assert.match(source, exportPattern, file);
    assert.doesNotMatch(source, privateAccess, file);
    assert.doesNotMatch(source, /\bdocument\s*\./, file);
    assert.doesNotMatch(
      source,
      /\b(?:from\s+|import\s*\(\s*)['"]\.\/aircraftPose\.js['"]/,
      file,
    );
  }
});

test('tracking sub-modules stay one-way and keep DOM input isolated', () => {
  const tracking = read('src/layers/flights/tracking.js');
  assert.match(tracking, /from '\.\/trackingCockpit\.js'/);
  assert.match(tracking, /from '\.\/trackingLabels\.js'/);
  assert.match(tracking, /from '\.\/trackingInput\.js'/);
  assert.doesNotMatch(tracking, /function _refreshCockpitNearContacts/);
  assert.doesNotMatch(tracking, /function _trackedLabelParts/);
  assert.doesNotMatch(tracking, /function _installClickHandler/);
  assert.doesNotMatch(tracking, /\bdocument\s*\./);

  for (const [file, exportPattern, forbidDoc] of [
    ['trackingCockpit.js', /export function createTrackingCockpit/, true],
    ['trackingLabels.js', /export function createTrackingLabels/, true],
    ['trackingInput.js', /export function createTrackingInput/, false],
  ]) {
    const source = read(`src/layers/flights/${file}`);
    assert.match(source, exportPattern, file);
    if (forbidDoc) assert.doesNotMatch(source, /\bdocument\s*\./, file);
    assert.doesNotMatch(
      source,
      /\b(?:from\s+|import\s*\(\s*)['"]\.\/tracking\.js['"]/,
      file,
    );
  }
});

test('layerState split stays one-way and keeps token ledger isolated', () => {
  const entry = read('src/state/layerState.js');
  assert.match(entry, /from '\.\/layerStateOptionSpecs\.js'/);
  assert.match(entry, /from '\.\/layerStateTokenLedger\.js'/);
  assert.match(
    entry,
    /export \{ LEGACY_LAYER_STATE_TOKENS, LAYER_STATE_TOKEN_RESERVATIONS \}/,
  );
  assert.match(
    entry,
    /export \{[\s\S]*parseLayerStateTokenReservations[\s\S]*nextLayerStateToken[\s\S]*validateLayerStateAllocations[\s\S]*\} from '\.\/layerStateTokenLedger\.js'/,
  );
  assert.doesNotMatch(entry, /function booleanOption/);
  assert.doesNotMatch(entry, /function parseLayerStateTokenReservations/);
  assert.doesNotMatch(entry, /layerStateTokenReservations\.json/);
  assert.doesNotMatch(entry, /idSwitches\.js/);

  const optionSpecs = read('src/state/layerStateOptionSpecs.js');
  assert.match(optionSpecs, /export const OPTION_GROUPS/);
  assert.match(optionSpecs, /export function absentTokenValue/);
  assert.match(optionSpecs, /from '\.\/idSwitches\.js'/);
  assert.doesNotMatch(
    optionSpecs,
    /\b(?:from\s+|import\s*\(\s*)['"]\.\/layerState(?:TokenLedger)?\.js['"]/,
  );
  assert.doesNotMatch(optionSpecs, /\b(?:document|window)\s*\./);

  const ledger = read('src/state/layerStateTokenLedger.js');
  assert.match(ledger, /export const LEGACY_LAYER_STATE_TOKENS/);
  assert.match(ledger, /export function parseLayerStateTokenReservations/);
  assert.match(ledger, /export const LAYER_STATE_TOKEN_RESERVATIONS/);
  assert.match(ledger, /layerStateTokenReservations\.json/);
  assert.doesNotMatch(
    ledger,
    /\b(?:from\s+|import\s*\(\s*)['"]\.\/layerState(?:OptionSpecs)?\.js['"]/,
  );
  assert.doesNotMatch(ledger, /idSwitches\.js/);
  assert.doesNotMatch(ledger, /\b(?:document|window)\s*\./);
});
