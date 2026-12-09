/**
 * i18n key-usage gate.
 *
 * The catalogs are hand-maintained (see src/i18n/index.js), so keys drift: a
 * label is renamed in the code, the catalog keeps the old key, and the stale
 * key keeps shipping to every visitor in all 11 languages.
 *
 * This gate FAILS ONLY on keys that are newly unreferenced. The pre-existing
 * dead keys are recorded in `i18n-dead-key-baseline.json` and are allowed to
 * stay — the point is to stop the bleeding, not to block every commit until
 * the whole catalog is pruned. Shrinking the dead set is always fine.
 *
 *   node scripts/check-i18n-keys.mjs            # check (exit 1 on new dead keys)
 *   node scripts/check-i18n-keys.mjs --update   # rewrite the baseline
 *
 * A key counts as USED when its text appears anywhere in the source tree
 * (outside the catalogs themselves). The scan is a plain substring match, so a
 * key referenced through a template literal or a composed label still counts.
 * The one thing it cannot see is a key assembled at runtime from fragments —
 * those keys are in the baseline, and adding a new one that way means adding
 * it to the baseline too.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const LOCALES_DIR = path.join(ROOT, 'src', 'i18n', 'locales');
const BASELINE_PATH = path.join(HERE, 'i18n-dead-key-baseline.json');
const SCAN_DIRS = ['src', 'server', 'scripts', 'test', 'tools'];
const SCAN_EXT = new Set(['.js', '.mjs', '.cjs', '.html', '.css']);

function walk(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'locales') continue;
      walk(full, out);
    } else if (SCAN_EXT.has(path.extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

const localeFiles = fs
  .readdirSync(LOCALES_DIR)
  .filter((name) => name.endsWith('.json'))
  .sort();

if (!localeFiles.length) {
  console.error('No locale catalogs found in src/i18n/locales');
  process.exit(1);
}

// Every catalog must carry the same key set (there is a unit test for that
// too); the union is what we check for usage.
const allKeys = new Set();
const perLocale = new Map();
for (const name of localeFiles) {
  const raw = fs.readFileSync(path.join(LOCALES_DIR, name), 'utf8');
  const parsed = JSON.parse(raw);
  const keys = Object.keys(parsed);
  perLocale.set(name, keys);
  for (const key of keys) allKeys.add(key);
}

// One haystack of every source file: a key is used when its text appears.
let haystack = '';
for (const dir of SCAN_DIRS) {
  for (const file of walk(path.join(ROOT, dir))) {
    haystack += fs.readFileSync(file, 'utf8');
    haystack += '\n';
  }
}

const unused = [...allKeys].filter((key) => !haystack.includes(key)).sort();

const update = process.argv.includes('--update');
if (update) {
  fs.writeFileSync(
    BASELINE_PATH,
    `${JSON.stringify({ generatedAt: new Date().toISOString().slice(0, 10), unusedKeys: unused }, null, 2)}\n`,
    'utf8',
  );
  console.log(`Baseline updated: ${unused.length} unreferenced keys recorded.`);
  process.exit(0);
}

let baseline = { unusedKeys: [] };
try {
  baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
} catch {
  console.error(
    'Missing scripts/i18n-dead-key-baseline.json — run with --update to create it.',
  );
  process.exit(1);
}

const allowed = new Set(baseline.unusedKeys || []);
const newlyDead = unused.filter((key) => !allowed.has(key));
const removed = [...allowed].filter((key) => !unused.includes(key));

if (newlyDead.length) {
  console.error(
    `\n✗ ${newlyDead.length} catalog key(s) are not referenced anywhere in src/, server/, scripts/, test/ or tools/:`,
  );
  for (const key of newlyDead) console.error(`    ${JSON.stringify(key)}`);
  console.error(
    '\nEither use the key in code, remove it from every locale catalog, or (when the key\n' +
      'is assembled at runtime) record it with:\n' +
      '  node scripts/check-i18n-keys.mjs --update\n',
  );
  process.exit(1);
}

console.log(
  `✓ i18n keys OK — ${allKeys.size} keys across ${localeFiles.length} locales; ` +
    `${unused.length} unreferenced (all in the baseline), ${removed.length} retired since the last update.`,
);
