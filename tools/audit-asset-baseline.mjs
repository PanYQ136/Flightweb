#!/usr/bin/env node
/**
 * Known asset baseline comparison (R26).
 *
 * Runs the local asset audits (hinge safety, pose safety, A388 retuck) and
 * compares their machine-readable output plus registry inventory against
 * `docs/assets/known-asset-baseline.json`.
 *
 * Any drift fails with exit code 1 so a relift/retuck/pose change cannot
 * silently break another family. When a delta is intentional, update both
 * `docs/assets/KNOWN_ASSET_BASELINE.md` and `known-asset-baseline.json` in
 * the same change.
 *
 * Requires the local 4 GB `public/models/fsltl` pack. Run `npm run ci:assets`
 * first if you want the full structural gates; this script is the baseline diff.
 *
 * Usage: node tools/audit-asset-baseline.mjs [--json out.json]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASELINE_FILE = path.join(
  ROOT,
  'docs',
  'assets',
  'known-asset-baseline.json',
);
const FSLTL_DIR = path.join(ROOT, 'public', 'models', 'fsltl');

if (!fs.existsSync(FSLTL_DIR)) {
  console.error(
    `[asset-baseline] missing ${FSLTL_DIR}; this gate must run on the asset machine.`,
  );
  process.exit(1);
}

const baseline = JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8'));
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flightweb-asset-baseline-'));
const diffs = [];

function runNode(script, args = []) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0) {
    console.error(`[asset-baseline] ${script} failed (exit ${result.status})`);
    process.stderr.write(result.stderr || '');
    process.stdout.write(result.stdout || '');
    process.exit(1);
  }
  return result.stdout || '';
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function expectEqual(label, actual, expected) {
  if (actual !== expected) {
    diffs.push(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

try {
  // ---- inventory from pure registries (always available) ----
  const [{ MODEL_ASSETS }, { LIVERY_MANIFEST }, officialBases, baked, { NEAR_MODULE }] =
    await Promise.all([
      import('../src/domain/modelAssets.generated.js'),
      import('../src/domain/liveryManifest.js'),
      import('../src/layers/flights/assets/fsltlOfficialBases.json', {
        with: { type: 'json' },
      }),
      import('../src/layers/flights/assets/fsltlBakedLiveries.json', {
        with: { type: 'json' },
      }),
      import('../src/layers/flights/assets/nearAssets.js'),
    ]);
  const officialBaseList = officialBases.default;
  const bakedTable = baked.default;
  const farFamilies = Object.keys(MODEL_ASSETS).length;
  const farLiveryCount = Object.values(LIVERY_MANIFEST).reduce(
    (sum, list) => sum + (Array.isArray(list) ? list.length : 0),
    0,
  );
  expectEqual('inventory.farFamilies', farFamilies, baseline.inventory.farFamilies);
  expectEqual(
    'inventory.farFiles',
    farFamilies + farLiveryCount,
    baseline.inventory.farFiles,
  );
  expectEqual(
    'inventory.nearTypes',
    Object.keys(NEAR_MODULE.types).length,
    baseline.inventory.nearTypes,
  );
  expectEqual(
    'inventory.officialBases',
    officialBaseList.length,
    baseline.inventory.officialBases,
  );
  expectEqual(
    'inventory.bakedLiveries',
    Object.values(bakedTable).reduce(
      (sum, list) => sum + (Array.isArray(list) ? list.length : 0),
      0,
    ),
    baseline.inventory.bakedLiveries,
  );

  // ---- hinge safety ----
  const hingeJson = path.join(tmpDir, 'hinge.json');
  runNode('tools/audit-hinge-safety.mjs', ['--json', hingeJson]);
  const hinge = readJson(hingeJson);
  expectEqual(
    'hingeSafety.families',
    hinge.families.length,
    baseline.hingeSafety.families,
  );
  expectEqual(
    'hingeSafety.unsafe',
    hinge.unsafe.length,
    baseline.hingeSafety.unsafe,
  );

  // ---- pose safety ----
  const poseJson = path.join(tmpDir, 'pose.json');
  runNode('tools/audit-pose-safety.mjs', ['--json', poseJson]);
  const pose = readJson(poseJson);
  expectEqual('poseSafety.errors', pose.errors.length, baseline.poseSafety.errors);
  const poseFamilies = Object.fromEntries(
    pose.families.map((row) => [row.family, row]),
  );
  const expectedNames = Object.keys(baseline.poseSafety.families).sort();
  const actualNames = Object.keys(poseFamilies).sort();
  expectEqual(
    'poseSafety.familyList',
    actualNames.join(','),
    expectedNames.join(','),
  );
  for (const name of expectedNames) {
    const want = baseline.poseSafety.families[name];
    const got = poseFamilies[name];
    if (!got) {
      diffs.push(`poseSafety.families.${name}: missing from audit`);
      continue;
    }
    for (const key of [
      'bound',
      'dropped',
      'maxBoundDeg',
      'maxBoundTranslateM',
    ]) {
      expectEqual(`poseSafety.families.${name}.${key}`, got[key], want[key]);
    }
  }

  // ---- A388 retuck/relift ----
  const a388Stdout = runNode('tools/audit-a388-retuck.mjs');
  const a388Start = a388Stdout.indexOf('{');
  const a388 = JSON.parse(a388Stdout.slice(a388Start));
  expectEqual('a388.files', a388.files, baseline.a388.files);
  expectEqual('a388.passed', a388.passed, baseline.a388.passed);
  expectEqual(
    'a388.errors',
    Array.isArray(a388.errors) ? a388.errors.length : 0,
    baseline.a388.errors,
  );
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

const report = {
  generatedAt: new Date().toISOString(),
  baseline: BASELINE_FILE,
  ok: diffs.length === 0,
  diffs,
};
const argIdx = process.argv.indexOf('--json');
if (argIdx > 0 && process.argv[argIdx + 1]) {
  fs.writeFileSync(path.resolve(process.argv[argIdx + 1]), JSON.stringify(report, null, 2));
}

if (diffs.length > 0) {
  console.error(`[asset-baseline] DRIFT (${diffs.length}):`);
  for (const diff of diffs) console.error(`  - ${diff}`);
  console.error(
    '[asset-baseline] If intentional, update docs/assets/KNOWN_ASSET_BASELINE.md and known-asset-baseline.json.',
  );
  process.exit(1);
}
console.log('[asset-baseline] PASS — hinge/pose/A388/inventory match docs/assets/known-asset-baseline.json');