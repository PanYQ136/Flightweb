import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC_DIR = path.join(ROOT, 'src');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

const JS_EXTS = ['.js', '.mjs', '.cjs', '.ts'];
const astCache = new Map();

function parseFile(rel) {
  if (astCache.has(rel)) return astCache.get(rel);
  const full = path.join(ROOT, rel);
  const text = readFileSync(full, 'utf8');
  const sf = ts.createSourceFile(
    full,
    text,
    ts.ScriptTarget.Latest,
    true,
    path.extname(full) === '.ts' ? ts.ScriptKind.TS : ts.ScriptKind.JS,
  );
  const entry = { rel, full, text, sf };
  astCache.set(rel, entry);
  return entry;
}

function walkSourceFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'vendor') continue;
      walkSourceFiles(full, out);
    } else if (JS_EXTS.includes(path.extname(entry.name))) {
      out.push(path.relative(ROOT, full).replace(/\\/g, '/'));
    }
  }
  return out;
}

function stripQueryHash(specifier) {
  return specifier.split('?')[0].split('#')[0];
}

function resolveRelativeImport(fromRel, rawSpecifier) {
  const spec = stripQueryHash(rawSpecifier);
  if (!spec.startsWith('./') && !spec.startsWith('../')) return null;
  const fromDir = path.dirname(path.join(ROOT, fromRel));
  const base = path.resolve(fromDir, spec);
  const candidates = [
    base,
    ...JS_EXTS.map((ext) => `${base}${ext}`),
    ...JS_EXTS.map((ext) => path.join(base, `index${ext}`)),
  ];
  for (const cand of candidates) {
    if (existsSync(cand) && !cand.endsWith(path.sep)) {
      return path.relative(ROOT, cand).replace(/\\/g, '/');
    }
  }
  return path.relative(ROOT, base).replace(/\\/g, '/');
}

function extractImports(rel) {
  const { sf } = parseFile(rel);
  const imports = [];
  const visit = (node) => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      imports.push({
        specifier: node.moduleSpecifier.text,
        kind: 'import',
        resolved: resolveRelativeImport(rel, node.moduleSpecifier.text),
      });
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      imports.push({
        specifier: node.moduleSpecifier.text,
        kind: 'export-from',
        resolved: resolveRelativeImport(rel, node.moduleSpecifier.text),
      });
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length >= 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      imports.push({
        specifier: node.arguments[0].text,
        kind: 'dynamic-import',
        resolved: resolveRelativeImport(rel, node.arguments[0].text),
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return imports;
}

function extractExports(rel) {
  const { sf } = parseFile(rel);
  const exports = new Set();
  for (const stmt of sf.statements) {
    const mods = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined;
    const isExported = mods?.some(
      (m) => m.kind === ts.SyntaxKind.ExportKeyword,
    );
    const isDefault = mods?.some(
      (m) => m.kind === ts.SyntaxKind.DefaultKeyword,
    );

    if (isDefault) {
      exports.add('default');
      continue;
    }
    if (isExported) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name) {
        exports.add(stmt.name.text);
      } else if (ts.isClassDeclaration(stmt) && stmt.name) {
        exports.add(stmt.name.text);
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name)) exports.add(decl.name.text);
        }
      }
    }
    if (ts.isExportAssignment(stmt)) {
      exports.add('default');
    } else if (ts.isExportDeclaration(stmt) && stmt.exportClause) {
      if (ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          exports.add(el.name.text);
        }
      }
    }
  }
  return exports;
}

function hasCallTo(rel, calleeName) {
  const { sf } = parseFile(rel);
  let found = false;
  const visit = (node) => {
    if (found) return;
    if (ts.isCallExpression(node)) {
      if (
        ts.isIdentifier(node.expression) &&
        node.expression.text === calleeName
      ) {
        found = true;
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function hasFunctionDecl(rel, fnName) {
  const { sf } = parseFile(rel);
  let found = false;
  const visit = (node) => {
    if (found) return;
    if (ts.isFunctionDeclaration(node) && node.name?.text === fnName) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function findGlobalAccesses(rel, globals, allowList = []) {
  const { sf } = parseFile(rel);
  const targetSet = new Set(globals);
  const allowed = new Set(allowList);
  const hits = [];
  const pushIfForbidden = (exprText) => {
    if (!allowed.has(exprText)) hits.push(exprText);
  };
  const visit = (node) => {
    if (ts.isPropertyAccessExpression(node) || ts.isPropertyAccessChain(node)) {
      if (
        ts.isIdentifier(node.expression) &&
        targetSet.has(node.expression.text)
      ) {
        pushIfForbidden(`${node.expression.text}.${node.name.text}`);
      }
      if (
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'globalThis' &&
        targetSet.has(node.name.text)
      ) {
        pushIfForbidden(`globalThis.${node.name.text}`);
      }
    } else if (
      ts.isElementAccessExpression(node) ||
      ts.isElementAccessChain(node)
    ) {
      if (
        ts.isIdentifier(node.expression) &&
        targetSet.has(node.expression.text)
      ) {
        pushIfForbidden(`${node.expression.text}[...]`);
      }
      if (
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'globalThis' &&
        ts.isStringLiteral(node.argumentExpression) &&
        targetSet.has(node.argumentExpression.text)
      ) {
        pushIfForbidden(
          `globalThis[${JSON.stringify(node.argumentExpression.text)}]`,
        );
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

function findPrivateNodeFieldAccesses(rel) {
  const { sf } = parseFile(rel);
  const forbidden = new Set([
    '_runtimeNode',
    '_runtimeNodes',
    '_transformToRoot',
    '_name',
  ]);
  const hits = [];
  const visit = (node) => {
    if (ts.isPropertyAccessExpression(node) || ts.isPropertyAccessChain(node)) {
      if (forbidden.has(node.name.text)) hits.push(`.${node.name.text}`);
    } else if (
      ts.isElementAccessExpression(node) ||
      ts.isElementAccessChain(node)
    ) {
      if (
        ts.isStringLiteral(node.argumentExpression) &&
        forbidden.has(node.argumentExpression.text)
      ) {
        hits.push(`[${JSON.stringify(node.argumentExpression.text)}]`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

function importsTarget(fromRel, targetRel) {
  return extractImports(fromRel).some((imp) => imp.resolved === targetRel);
}

test('src/ module graph has zero static/re-export/dynamic circular dependencies (AST)', () => {
  const files = walkSourceFiles(SRC_DIR);
  const fileSet = new Set(files);
  const adj = new Map();
  for (const rel of files) {
    const edges = extractImports(rel)
      .map((i) => i.resolved)
      .filter((t) => t && fileSet.has(t));
    adj.set(rel, [...new Set(edges)]);
  }

  const state = new Map(); // 0=unvisited, 1=visiting, 2=visited
  const stack = [];
  const cycles = [];

  function dfs(node) {
    state.set(node, 1);
    stack.push(node);
    for (const next of adj.get(node) || []) {
      const s = state.get(next) || 0;
      if (s === 1) {
        const idx = stack.indexOf(next);
        cycles.push([...stack.slice(idx), next]);
      } else if (s === 0) {
        dfs(next);
      }
    }
    stack.pop();
    state.set(node, 2);
  }

  for (const rel of files) {
    if ((state.get(rel) || 0) === 0) dfs(rel);
  }

  assert.deepEqual(
    cycles,
    [],
    `Circular dependencies detected in src/:\n${cycles.map((c) => c.join(' -> ')).join('\n')}`,
  );
});

test('tracking delegates the trail lifecycle to one module', () => {
  const trackingRel = 'src/layers/flights/tracking.js';
  const trailRel = 'src/layers/flights/trackingTrail.js';
  assert.equal(importsTarget(trackingRel, trailRel), true);
  assert.equal(hasCallTo(trackingRel, 'createTrackingTrail'), true);
  assert.equal(hasFunctionDecl(trackingRel, '_backfillTrail'), false);
  assert.equal(hasFunctionDecl(trackingRel, '_appendTrailFix'), false);
  const trailExports = extractExports(trailRel);
  assert.equal(trailExports.has('createTrackingTrail'), true);
  assert.match(read(trailRel), /backfillTrail/);
});

test('rendering delegates the tracked-model driver without a cycle', () => {
  const renderingRel = 'src/layers/flights/rendering.js';
  const driverRel = 'src/layers/flights/trackedModelDriver.js';
  assert.equal(importsTarget(renderingRel, driverRel), true);
  assert.equal(hasCallTo(renderingRel, 'createTrackedModelDriver'), true);
  assert.equal(hasFunctionDecl(renderingRel, '_updateTrackedModel'), false);
  assert.equal(extractExports(driverRel).has('createTrackedModelDriver'), true);
  assert.match(read(driverRel), /trackedPoseFromRecord/);
  assert.doesNotMatch(
    read(driverRel),
    /rec0?\?\.meta\?\.|groundSpeedKt|\.gsKt|\.speedKt/,
  );
  assert.equal(importsTarget(driverRel, renderingRel), false);
});

test('detail-card markup and copy live outside the DOM controller', () => {
  const cardRel = 'src/ui/flightDetailCard.js';
  const contentRel = 'src/ui/flightDetailCardContent.js';
  assert.equal(importsTarget(cardRel, contentRel), true);
  assert.match(read(cardRel), /DETAIL_CARD_HTML/);
  assert.doesNotMatch(read(cardRel), /const LABELS = \{/);
  const contentExports = extractExports(contentRel);
  assert.equal(contentExports.has('DETAIL_CARD_HTML'), true);
  assert.equal(contentExports.has('LIGHTBOX_HTML'), true);
  assert.equal(contentExports.has('LABELS'), true);
  assert.equal(importsTarget(contentRel, cardRel), false);
});

test('detail-card local history is a side-effect-free module', () => {
  const cardRel = 'src/ui/flightDetailCard.js';
  const historyRel = 'src/ui/flightDetailHistory.js';
  assert.equal(importsTarget(cardRel, historyRel), true);
  assert.doesNotMatch(read(cardRel), /const HISTORY_KEY =/);
  assert.equal(extractExports(historyRel).has('createFlightHistory'), true);
  assert.equal(importsTarget(historyRel, cardRel), false);
  assert.deepEqual(findGlobalAccesses(historyRel, ['document']), []);
});

test('detail-card formatters stay pure and outside the controller', () => {
  const cardRel = 'src/ui/flightDetailCard.js';
  const fmtRel = 'src/ui/flightDetailFormatters.js';
  assert.equal(importsTarget(cardRel, fmtRel), true);
  assert.doesNotMatch(read(cardRel), /const historyLabel =/);
  const fmtExports = extractExports(fmtRel);
  assert.equal(fmtExports.has('formatClock'), true);
  assert.equal(fmtExports.has('formatAgo'), true);
  assert.deepEqual(findGlobalAccesses(fmtRel, ['document']), []);
  assert.equal(importsTarget(fmtRel, cardRel), false);
});

test('queries delegates read-only inventory surfaces', () => {
  const queriesRel = 'src/layers/flights/queries.js';
  const invRel = 'src/layers/flights/queriesInventory.js';
  assert.equal(importsTarget(queriesRel, invRel), true);
  assert.match(
    read(queriesRel),
    /createInventoryQueries\(\{ flightState, parts \}\)/,
  );
  assert.doesNotMatch(read(queriesRel), /getAllContacts\(\) \{/);
  assert.equal(extractExports(invRel).has('createInventoryQueries'), true);
  assert.equal(importsTarget(invRel, queriesRel), false);
});

test('queries methods split stays composed and one-way', () => {
  const entryRel = 'src/layers/flights/queriesMethods.js';
  const queriesRel = 'src/layers/flights/queries.js';
  for (const [file, factory] of [
    ['queriesParams.js', 'createQueryParamsMethods'],
    ['queriesTracking.js', 'createQueryTrackingMethods'],
    ['queriesRead.js', 'createQueryReadMethods'],
  ]) {
    const subRel = `src/layers/flights/${file}`;
    assert.equal(importsTarget(entryRel, subRel), true);
    assert.equal(hasCallTo(entryRel, factory), true);
    assert.equal(extractExports(subRel).has(factory), true);
    assert.equal(importsTarget(subRel, entryRel), false);
    assert.equal(importsTarget(subRel, queriesRel), false);
    assert.doesNotMatch(read(subRel), /\bthis\.\w+/);
  }
  assert.doesNotMatch(read(entryRel), /^\s{4}setParams\(/m);
  assert.doesNotMatch(read(entryRel), /^\s{4}setTrackedFlaps\(/m);
});

test('detail-card weather requests live in their own module', () => {
  const cardRel = 'src/ui/flightDetailCard.js';
  const sourcesRel = 'src/ui/flightDetailCardSources.js';
  const weatherRel = 'src/ui/flightDetailWeather.js';
  assert.equal(importsTarget(sourcesRel, weatherRel), true);
  assert.equal(hasCallTo(sourcesRel, 'createWeatherFetchers'), true);
  assert.doesNotMatch(read(cardRel), /const fetchMetar =/);
  assert.equal(hasCallTo(cardRel, 'createWeatherFetchers'), false);
  assert.equal(extractExports(weatherRel).has('createWeatherFetchers'), true);
  assert.deepEqual(findGlobalAccesses(weatherRel, ['document']), []);
  assert.equal(importsTarget(weatherRel, cardRel), false);
});

test('detail-card sources and panels stay one-way and DOM-free', () => {
  const cardRel = 'src/ui/flightDetailCard.js';
  const sourcesRel = 'src/ui/flightDetailCardSources.js';
  const panelsRel = 'src/ui/flightDetailCardPanels.js';
  assert.equal(importsTarget(cardRel, sourcesRel), true);
  assert.equal(importsTarget(cardRel, panelsRel), true);
  assert.equal(hasCallTo(cardRel, 'createFlightDetailSources'), true);
  assert.equal(hasCallTo(cardRel, 'createFlightDetailPanels'), true);
  assert.equal(hasFunctionDecl(cardRel, 'paintProfile'), false);
  assert.equal(hasFunctionDecl(cardRel, 'ensureFlightLog'), false);

  assert.equal(
    extractExports(sourcesRel).has('createFlightDetailSources'),
    true,
  );
  assert.deepEqual(findGlobalAccesses(sourcesRel, ['document']), []);
  assert.equal(importsTarget(sourcesRel, cardRel), false);
  assert.equal(importsTarget(sourcesRel, panelsRel), false);

  assert.equal(extractExports(panelsRel).has('createFlightDetailPanels'), true);
  assert.deepEqual(findGlobalAccesses(panelsRel, ['document']), []);
  assert.equal(importsTarget(panelsRel, cardRel), false);
  assert.equal(importsTarget(panelsRel, sourcesRel), false);
});

test('OpenSky provider split keeps modules one-way and facade exports intact', () => {
  const entryRel = 'server/providers/aircraft/opensky.js';
  const authRel = 'server/providers/aircraft/openskyAuth.js';
  const policyRel = 'server/providers/aircraft/openskyPolicy.js';
  const stateRel = 'server/providers/aircraft/openskySnapshotState.js';
  const refreshRel = 'server/providers/aircraft/openskySnapshotRefresh.js';

  for (const sub of [authRel, policyRel, stateRel, refreshRel]) {
    assert.equal(importsTarget(entryRel, sub), true);
    assert.equal(importsTarget(sub, entryRel), false);
  }
  const entryExports = extractExports(entryRel);
  assert.equal(entryExports.has('openSkyClientCredentials'), true);
  assert.equal(entryExports.has('getOpenSkyToken'), true);
  assert.equal(entryExports.has('openSkyBboxForView'), true);
  assert.doesNotMatch(read(entryRel), /\blet _openskyToken\b/);
  assert.doesNotMatch(read(entryRel), /\basync function fetchOpenSkyStates\b/);
  assert.doesNotMatch(read(entryRel), /\bconst _openskyCache\b/);

  assert.equal(extractExports(authRel).has('getOpenSkyToken'), true);
  assert.equal(extractExports(policyRel).has('openSkyPolicyState'), true);
  assert.equal(extractExports(stateRel).has('openSkySnapshotState'), true);
  assert.equal(
    extractExports(refreshRel).has('startOpenSkySnapshotRefresh'),
    true,
  );

  assert.equal(importsTarget(authRel, refreshRel), false);
  assert.equal(importsTarget(stateRel, policyRel), false);
  assert.equal(importsTarget(refreshRel, authRel), true);
  assert.equal(importsTarget(refreshRel, policyRel), true);
  assert.equal(importsTarget(refreshRel, stateRel), true);
});

test('Cesium private node fields stay inside the compatibility adapter (AST)', () => {
  for (const rel of [
    'src/layers/flights/aircraftPoseCore.js',
    'src/layers/flights/aircraftPose.js',
    'src/layers/flights/queriesMethods.js',
    'src/layers/flights/queriesParams.js',
    'src/layers/flights/queriesTracking.js',
    'src/layers/flights/queriesRead.js',
  ]) {
    assert.deepEqual(findPrivateNodeFieldAccesses(rel), [], rel);
  }
  assert.doesNotMatch(
    read('runtime-check.html'),
    /\._(?:runtimeNodes?|transformToRoot|name)\b/,
  );
  const adapterRel = 'src/layers/flights/cesiumModelNodes.js';
  const adapterExports = extractExports(adapterRel);
  assert.equal(adapterExports.has('listModelNodeNames'), true);
  assert.equal(adapterExports.has('modelNodeTransformToRoot'), true);
  assert.ok(findPrivateNodeFieldAccesses(adapterRel).length > 0);
});

test('groundFloor is one factory with an explicit terrain facade', () => {
  const factoryRel = 'src/services/groundFloor.js';
  const facadeRel = 'src/geo/groundFloor.js';
  const terrainRel = 'src/state/terrainHeights.js';
  assert.equal(extractExports(factoryRel).has('createGroundFloor'), true);
  assert.equal(importsTarget(factoryRel, terrainRel), false);
  assert.equal(importsTarget(facadeRel, factoryRel), true);
  assert.equal(importsTarget(facadeRel, terrainRel), true);
  assert.equal(hasCallTo(facadeRel, 'createGroundFloor'), true);
  assert.equal(hasFunctionDecl(facadeRel, 'coarseFloorCoord'), false);
  assert.equal(hasFunctionDecl(facadeRel, 'floorAltitudeM'), false);
});

test('detail card is loaded through the lazy facade, never directly by app shell', () => {
  const appRel = 'src/app/createFlightsApp.js';
  const facadeRel = 'src/app/lazyFlightDetailCard.js';
  const cardRel = 'src/ui/flightDetailCard.js';
  assert.equal(importsTarget(appRel, facadeRel), true);
  assert.equal(importsTarget(appRel, cardRel), false);
  const facadeImports = extractImports(facadeRel).filter(
    (i) => i.resolved === cardRel,
  );
  assert.ok(facadeImports.length > 0);
  assert.ok(
    facadeImports.every((i) => i.kind === 'dynamic-import'),
    'lazyFlightDetailCard must only dynamically import flightDetailCard.js',
  );
});

test('flights entry is explicit app assembly, not the old data singleton', () => {
  assert.equal(existsSync(path.join(ROOT, 'src/data/flights.js')), false);
  const entryRel = 'src/app/flightsLayer.js';
  const surfaceRel = 'src/state/surfaceServices.js';
  assert.equal(importsTarget(entryRel, surfaceRel), true);
  assert.equal(hasCallTo(entryRel, 'createApplicationFlights'), true);
  assert.match(read(entryRel), /surface: defaultSurface/);
  assert.ok(
    !extractImports(entryRel).some((i) => i.specifier.includes('data/flights')),
  );
});

test('aircraftPose split stays one-way, DOM-free, and keeps private fields inside adapter', () => {
  const entryRel = 'src/layers/flights/aircraftPose.js';
  const subs = [
    ['src/layers/flights/aircraftPoseBuiltin.js', 'createBuiltinAnimDriver'],
    ['src/layers/flights/aircraftPoseRebase.js', 'rebaseToTarget'],
    ['src/layers/flights/aircraftPoseSpinners.js', 'buildPoseSpinners'],
    ['src/layers/flights/aircraftPoseDiagnostics.js', 'createPoseDiagnostics'],
    ['src/layers/flights/aircraftPoseCore.js', null],
  ];
  assert.equal(extractExports(entryRel).has('createPoseDriver'), true);
  assert.equal(extractExports(entryRel).has('createBuiltinAnimDriver'), true);
  assert.equal(hasFunctionDecl(entryRel, 'nodeRestFromMatrix'), false);
  assert.equal(hasFunctionDecl(entryRel, 'createBuiltinAnimDriver'), false);

  for (const [subRel, requiredExport] of subs) {
    if (requiredExport) {
      assert.equal(extractExports(subRel).has(requiredExport), true, subRel);
    }
    assert.deepEqual(findPrivateNodeFieldAccesses(subRel), [], subRel);
    assert.deepEqual(
      findGlobalAccesses(subRel, ['document', 'window']),
      [],
      subRel,
    );
    const imps = extractImports(subRel);
    assert.equal(
      imps.some((i) => i.resolved === entryRel),
      false,
      `${subRel} must not import aircraftPose.js`,
    );
    assert.equal(
      imps.some(
        (i) =>
          i.resolved?.includes('/tracking') ||
          i.resolved?.includes('/layerState'),
      ),
      false,
      `${subRel} must not cross-import tracking*/layerState*`,
    );
  }
});

test('tracking sub-modules stay one-way and keep DOM input isolated', () => {
  const trackingRel = 'src/layers/flights/tracking.js';
  assert.equal(extractExports(trackingRel).has('createTracking'), true);
  assert.equal(
    hasFunctionDecl(trackingRel, '_refreshCockpitNearContacts'),
    false,
  );
  assert.equal(hasFunctionDecl(trackingRel, '_trackedLabelParts'), false);
  assert.equal(hasFunctionDecl(trackingRel, '_installClickHandler'), false);
  assert.deepEqual(
    findGlobalAccesses(
      trackingRel,
      ['document', 'window'],
      ['window.dispatchEvent'],
    ),
    [],
  );

  for (const [subRel, requiredExport, forbidDom] of [
    ['src/layers/flights/trackingCockpit.js', 'createTrackingCockpit', true],
    ['src/layers/flights/trackingLabels.js', 'createTrackingLabels', true],
    ['src/layers/flights/trackingInput.js', 'createTrackingInput', false],
    ['src/layers/flights/trackingTrail.js', 'createTrackingTrail', true],
  ]) {
    assert.equal(importsTarget(trackingRel, subRel), true, subRel);
    assert.equal(extractExports(subRel).has(requiredExport), true, subRel);
    if (forbidDom) {
      assert.deepEqual(
        findGlobalAccesses(subRel, ['document', 'window']),
        [],
        subRel,
      );
    }
    assert.equal(importsTarget(subRel, trackingRel), false, subRel);
  }
});

test('layerState split stays one-way and keeps token ledger isolated', () => {
  const entryRel = 'src/state/layerState.js';
  const specsRel = 'src/state/layerStateOptionSpecs.js';
  const ledgerRel = 'src/state/layerStateTokenLedger.js';
  const idSwitchesRel = 'src/state/idSwitches.js';

  assert.equal(importsTarget(entryRel, specsRel), true);
  assert.equal(importsTarget(entryRel, ledgerRel), true);
  assert.equal(importsTarget(entryRel, idSwitchesRel), false);
  const entryExports = extractExports(entryRel);
  assert.equal(entryExports.has('encodeLayerStateParams'), true);
  assert.equal(entryExports.has('decodeLayerStateParams'), true);
  assert.equal(entryExports.has('LEGACY_LAYER_STATE_TOKENS'), true);
  assert.equal(entryExports.has('LAYER_STATE_TOKEN_RESERVATIONS'), true);
  assert.equal(entryExports.has('parseLayerStateTokenReservations'), true);
  assert.equal(entryExports.has('nextLayerStateToken'), true);
  assert.equal(entryExports.has('validateLayerStateAllocations'), true);
  assert.equal(hasFunctionDecl(entryRel, 'booleanOption'), false);
  assert.equal(
    hasFunctionDecl(entryRel, 'parseLayerStateTokenReservations'),
    false,
  );
  assert.doesNotMatch(read(entryRel), /layerStateTokenReservations\.json/);

  assert.equal(extractExports(specsRel).has('OPTION_GROUPS'), true);
  assert.equal(extractExports(specsRel).has('absentTokenValue'), true);
  assert.equal(importsTarget(specsRel, idSwitchesRel), true);
  assert.equal(importsTarget(specsRel, entryRel), false);
  assert.equal(importsTarget(specsRel, ledgerRel), false);
  assert.deepEqual(findGlobalAccesses(specsRel, ['document', 'window']), []);

  assert.equal(
    extractExports(ledgerRel).has('LEGACY_LAYER_STATE_TOKENS'),
    true,
  );
  assert.equal(
    extractExports(ledgerRel).has('parseLayerStateTokenReservations'),
    true,
  );
  assert.equal(
    extractExports(ledgerRel).has('LAYER_STATE_TOKEN_RESERVATIONS'),
    true,
  );
  assert.match(read(ledgerRel), /layerStateTokenReservations\.json/);
  assert.equal(importsTarget(ledgerRel, entryRel), false);
  assert.equal(importsTarget(ledgerRel, specsRel), false);
  assert.equal(importsTarget(ledgerRel, idSwitchesRel), false);
  assert.deepEqual(findGlobalAccesses(ledgerRel, ['document', 'window']), []);
});

test('weather suite split keeps facade, model, briefing and ops one-way', () => {
  const facadeRel = 'src/ui/weatherSuite.js';
  const modelRel = 'src/ui/weatherSuiteModel.js';
  const briefingRel = 'src/ui/weatherSuiteBriefing.js';
  const opsRel = 'src/ui/weatherSuiteOps.js';

  assert.equal(extractExports(facadeRel).has('createWeatherSuite'), true);
  for (const name of [
    'parseStorms',
    'resolveTrackedRoute',
    'projectWind',
    'formatAltitudeRange',
  ]) {
    assert.equal(extractExports(facadeRel).has(name), true, name);
    assert.equal(extractExports(modelRel).has(name), true, name);
  }
  assert.equal(extractExports(modelRel).has('createWeatherSuite'), false);
  assert.equal(hasFunctionDecl(facadeRel, 'parseStorms'), false);
  assert.equal(hasFunctionDecl(facadeRel, 'buildQuakeBlock'), false);
  assert.equal(hasFunctionDecl(facadeRel, 'addWindField'), false);

  for (const subRel of [modelRel, briefingRel, opsRel]) {
    assert.equal(importsTarget(facadeRel, subRel), true, subRel);
    assert.equal(importsTarget(subRel, facadeRel), false, subRel);
  }
  assert.deepEqual(findGlobalAccesses(modelRel, ['document', 'window']), []);
  assert.equal(importsTarget(modelRel, briefingRel), false);
  assert.equal(importsTarget(modelRel, opsRel), false);
  assert.equal(importsTarget(briefingRel, opsRel), false);
  assert.equal(importsTarget(opsRel, briefingRel), false);
});

test('airport detail split keeps data, html and gallery one-way', () => {
  const facadeRel = 'src/ui/airportDetail.js';
  const dataRel = 'src/ui/airportDetailData.js';
  const htmlRel = 'src/ui/airportDetailHtml.js';
  const galleryRel = 'src/ui/airportPhotoGallery.js';

  assert.equal(extractExports(facadeRel).has('createAirportDetail'), true);
  for (const name of [
    'boardRowsFromPayload',
    'withDeadline',
    'notamViewFromPayload',
    'normalizeAirportGround',
    'buildAirportView',
    'normalizeBoardMovement',
    'formatUtcHhmm',
    'normalizeHistoryMovement',
  ]) {
    assert.equal(extractExports(facadeRel).has(name), true, name);
    assert.equal(extractExports(dataRel).has(name), true, name);
  }
  for (const name of [
    'buildAirportGroundRowHtml',
    'formatNotamTime',
    'buildNotamSectionHtml',
    'buildAirportBodyHtml',
  ]) {
    assert.equal(extractExports(facadeRel).has(name), true, name);
    assert.equal(extractExports(htmlRel).has(name), true, name);
  }
  assert.equal(extractExports(galleryRel).has('bindAirportPhotoGallery'), true);

  for (const subRel of [dataRel, htmlRel, galleryRel]) {
    assert.equal(importsTarget(facadeRel, subRel), true, subRel);
    assert.equal(importsTarget(subRel, facadeRel), false, subRel);
  }
  assert.equal(importsTarget(dataRel, htmlRel), false);
  assert.equal(importsTarget(dataRel, galleryRel), false);
  assert.equal(importsTarget(htmlRel, galleryRel), false);
  assert.equal(importsTarget(galleryRel, dataRel), false);
  assert.equal(importsTarget(galleryRel, htmlRel), false);
  assert.deepEqual(findGlobalAccesses(dataRel, ['document', 'window']), []);
  assert.deepEqual(findGlobalAccesses(htmlRel, ['document', 'window']), []);
  assert.deepEqual(findGlobalAccesses(galleryRel, ['document', 'window']), []);
});

test('command dock search results and model stay outside the dock controller', () => {
  const dockRel = 'src/ui/commandDock.js';
  const resultsRel = 'src/ui/commandDockSearchResults.js';
  const modelRel = 'src/ui/commandDockSearchModel.js';

  for (const name of [
    'createSearchEmpty',
    'createSearchResultRow',
    'searchResultRowId',
  ]) {
    assert.equal(extractExports(resultsRel).has(name), true, name);
  }
  for (const name of [
    'savedFlightFromHit',
    'resolveSavedFlight',
    'passesSearchFilter',
    'cameraPointForViewer',
    'distanceToHitFromViewer',
  ]) {
    assert.equal(extractExports(modelRel).has(name), true, name);
  }
  for (const subRel of [resultsRel, modelRel]) {
    assert.equal(importsTarget(dockRel, subRel), true, subRel);
    assert.equal(importsTarget(subRel, dockRel), false, subRel);
    assert.deepEqual(findGlobalAccesses(subRel, ['document', 'window']), []);
  }
  assert.equal(importsTarget(resultsRel, modelRel), false);
  assert.equal(importsTarget(modelRel, resultsRel), false);
  assert.doesNotMatch(read(dockRel), /cd-result-meta/);
  assert.doesNotMatch(read(dockRel), /cd-opt-/);
  assert.doesNotMatch(read(dockRel), /findCandidates\?\.\(entry\.icao24/);
});

test('view-perf parity references stay in one-way test helper modules', () => {
  const perfRel = 'test/unit-view-perf.test.js';
  const arbiterRel = 'test/helpers/view-perf-reference-label-arbiter.mjs';
  const helpersRel = 'test/helpers/view-perf-reference-label-helpers.mjs';
  const focusRel = 'test/helpers/view-perf-reference-focus.mjs';

  assert.equal(extractExports(arbiterRel).has('ReferenceLabelArbiter'), true);
  for (const name of [
    'allocateLayerQuotas',
    'normalizeAllocationStrategy',
    'referenceAllocateLayerQuotas',
    'referenceNormalizeAllocationStrategy',
  ]) {
    assert.equal(extractExports(helpersRel).has(name), true, name);
  }
  assert.equal(extractExports(focusRel).has('refFocus'), true);

  assert.equal(importsTarget(perfRel, arbiterRel), true);
  assert.equal(importsTarget(perfRel, helpersRel), true);
  assert.equal(importsTarget(perfRel, focusRel), true);
  assert.equal(importsTarget(arbiterRel, helpersRel), true);
  assert.equal(importsTarget(arbiterRel, perfRel), false);
  assert.equal(importsTarget(arbiterRel, focusRel), false);
  assert.equal(importsTarget(helpersRel, arbiterRel), false);
  assert.equal(importsTarget(helpersRel, perfRel), false);
  assert.equal(importsTarget(helpersRel, focusRel), false);
  assert.equal(importsTarget(focusRel, arbiterRel), false);
  assert.equal(importsTarget(focusRel, helpersRel), false);
  assert.equal(importsTarget(focusRel, perfRel), false);

  // The frozen pre-refactor copies live only in the helper modules.
  assert.doesNotMatch(read(perfRel), /pre-refactor labelArbiter \(verbatim/);
  assert.doesNotMatch(read(perfRel), /class ReferenceLabelArbiter/);
  assert.match(read(arbiterRel), /class LabelArbiter \{/);
  assert.match(read(helpersRel), /function allocateLayerQuotasInto\(/);
});

test('unit.test.js attitude/fleet split stays separate from the core suite', () => {
  const baseRel = 'test/unit.test.js';
  const fleetRel = 'test/unit-attitude-fleet.test.js';
  const testUnit = JSON.parse(read('package.json')).scripts['test:unit'];
  for (const rel of [baseRel, fleetRel]) {
    assert.equal(testUnit.includes(rel), true, rel);
  }
  assert.equal(importsTarget(fleetRel, 'src/domain/attitude.js'), true);
  assert.equal(importsTarget(fleetRel, 'src/domain/modelInterpolation.js'), true);
  assert.equal(importsTarget(baseRel, 'src/domain/attitude.js'), false);
  assert.equal(importsTarget(baseRel, 'src/domain/modelInterpolation.js'), false);
  assert.equal(hasFunctionDecl(baseRel, 'makeNode'), true);
  assert.equal(hasFunctionDecl(fleetRel, 'makeNode'), false);
});

test('unit-ui-state dock motion split keeps dock tests in their own file', () => {
  const baseRel = 'test/unit-ui-state.test.js';
  const dockRel = 'test/unit-dock-tab-motion.test.js';
  const testUnit = JSON.parse(read('package.json')).scripts['test:unit'];
  for (const rel of [baseRel, dockRel]) {
    assert.equal(testUnit.includes(rel), true, rel);
  }
  assert.equal(importsTarget(dockRel, 'src/ui/dockTabMotion.js'), true);
  assert.equal(importsTarget(baseRel, 'src/ui/dockTabMotion.js'), false);
  assert.doesNotMatch(read(baseRel), /dockTabMotion/);
  assert.match(read(dockRel), /measureDockTabLabel/);
});

test('asset-opt common re-exports GLB diff helpers from a one-way module', () => {
  const commonRel = 'tools/asset-opt/_common.mjs';
  const diffRel = 'tools/asset-opt/_glb-diff.mjs';
  for (const name of [
    'stableJson',
    'snapshotGlbJson',
    'diffGlbSnapshots',
    'diffGlbSemanticJson',
  ]) {
    assert.equal(extractExports(commonRel).has(name), true, name);
    assert.equal(extractExports(diffRel).has(name), true, name);
  }
  assert.equal(importsTarget(commonRel, diffRel), true);
  assert.equal(importsTarget(diffRel, commonRel), false);
  assert.equal(hasFunctionDecl(commonRel, 'snapshotGlbJson'), false);
  assert.equal(hasFunctionDecl(commonRel, 'diffGlbSemanticJson'), false);
  assert.equal(hasFunctionDecl(diffRel, 'snapshotGlbJson'), true);
  assert.equal(hasFunctionDecl(diffRel, 'diffGlbSemanticJson'), true);
});
