/**
 * i18n key-usage gate (AST-based comment stripping).
 *
 * The catalogs are hand-maintained (see src/i18n/index.js), so keys drift: a
 * label is renamed in the code, the catalog keeps the old key, and the stale
 * key keeps shipping to every visitor in all 11 languages.
 *
 * This gate FAILS ONLY on keys that are newly unreferenced in real code
 * (JS/TS AST string/template literals and comment-stripped HTML/CSS).
 * Identifiers and comments do NOT count as references. Pre-existing dead keys
 * are recorded in `i18n-dead-key-baseline.json`.
 *
 *   node scripts/check-i18n-keys.mjs                   # check (exit 1 on new dead keys)
 *   node scripts/check-i18n-keys.mjs --update          # rewrite baseline with current unusedKeys
 *   node scripts/check-i18n-keys.mjs --report-comments # print keys appearing only in comments (does not alter exit code)
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const LOCALES_DIR = path.join(ROOT, 'src', 'i18n', 'locales');
const BASELINE_PATH = path.join(HERE, 'i18n-dead-key-baseline.json');
const SCAN_DIRS = ['src', 'server', 'scripts', 'test', 'tools'];
const JS_EXT = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts']);
const SCAN_EXT = new Set([...JS_EXT, '.html', '.css']);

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

function getScriptKind(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.ts' || ext === '.mts' || ext === '.cts')
    return ts.ScriptKind.TS;
  return ts.ScriptKind.JS;
}

/**
 * Extract only string literals and template literal segments from JS/MJS/CJS/TS
 * using TypeScript AST. Identifiers and comments are strictly excluded.
 */
function extractJsCodeText(filePath, source) {
  const sf = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    getScriptKind(filePath),
  );
  const chunks = [];
  const visit = (node) => {
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      chunks.push(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return chunks.join('\n');
}

/**
 * Conservatively strip HTML comments (`<!-- ... -->`).
 */
function stripHtmlComments(source) {
  return source.replace(/<!--[\s\S]*?-->/g, ' ');
}

/**
 * Conservatively strip CSS comments (`/* ... *\/`) while preserving quoted strings.
 */
function stripCssComments(source) {
  let out = '';
  let i = 0;
  let quote = null;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < source.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end === -1) break;
      out += ' ';
      i = end + 2;
      continue;
    }
    out += ch;
    i += 1;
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

const allKeys = new Set();
for (const name of localeFiles) {
  const raw = fs.readFileSync(path.join(LOCALES_DIR, name), 'utf8');
  const parsed = JSON.parse(raw);
  for (const key of Object.keys(parsed)) allKeys.add(key);
}

let codeHaystack = '';
let rawHaystack = '';
for (const dir of SCAN_DIRS) {
  for (const file of walk(path.join(ROOT, dir))) {
    const ext = path.extname(file).toLowerCase();
    const raw = fs.readFileSync(file, 'utf8');
    rawHaystack += raw + '\n';

    if (JS_EXT.has(ext)) {
      codeHaystack += extractJsCodeText(file, raw) + '\n';
    } else if (ext === '.html') {
      codeHaystack += stripHtmlComments(raw) + '\n';
    } else if (ext === '.css') {
      codeHaystack += stripCssComments(raw) + '\n';
    }
  }
}

const unused = [...allKeys].filter((key) => !codeHaystack.includes(key)).sort();
const commentOnly = unused.filter((key) => rawHaystack.includes(key));

const update = process.argv.includes('--update');
const reportComments = process.argv.includes('--report-comments');

if (reportComments) {
  console.log(`comment-only keys (${commentOnly.length}):`);
  for (const key of commentOnly) {
    console.log(`  COMMENTS ONLY: ${JSON.stringify(key)}`);
  }
}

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
    `\n✗ ${newlyDead.length} catalog key(s) are not referenced anywhere in non-comment code of src/, server/, scripts/, test/ or tools/:`,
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
    `${unused.length} unreferenced (all in the baseline), ${removed.length} retired since the last update.` +
    (commentOnly.length
      ? ` (${commentOnly.length} appear only in comments)`
      : ''),
);
