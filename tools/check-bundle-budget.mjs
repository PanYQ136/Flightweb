#!/usr/bin/env node
/**
 * Bundle size budget gate (R26).
 *
 * Scans the production JS output under `dist/assets` and fails when any
 * single chunk or the whole JS payload exceeds the committed budget.
 * Run `npm run build` first; `npm run ci` and GitHub Actions run this right
 * after the web build.
 *
 * Baseline 2026-12-22 (94 JS files):
 *   - largest chunk: flightsLayer 544.5 KiB raw / 141.4 KiB gzip
 *   - total JS: 6,573 KiB raw / 1,592 KiB gzip
 *
 * Budgets leave ~10–30% headroom for small feature growth. If a legitimate
 * change needs more, raise the constant below in the same PR and record the
 * reason + new baseline in docs/performance/BUNDLE_BUDGET.md.
 *
 * Usage: node tools/check-bundle-budget.mjs [assetsDir]
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ASSETS_DIR = path.resolve(
  process.argv[2] || path.join(ROOT, 'dist', 'assets'),
);

/** @type {readonly {label:string,rawBytes:number,gzipBytes:number}[]} */
const BUDGETS = Object.freeze([
  Object.freeze({
    label: 'largest single chunk',
    rawBytes: 600 * 1024,
    gzipBytes: 170 * 1024,
  }),
  Object.freeze({
    label: 'total JS payload',
    rawBytes: 8 * 1024 * 1024,
    gzipBytes: 2 * 1024 * 1024,
  }),
]);

const formatKiB = (bytes) => `${(bytes / 1024).toFixed(1)} KiB`;

if (!fs.existsSync(ASSETS_DIR)) {
  console.error(
    `[bundle-budget] assets directory not found: ${ASSETS_DIR}\n` +
      'Run `npm run build` before `npm run budget:bundle`.',
  );
  process.exit(1);
}

const files = fs
  .readdirSync(ASSETS_DIR)
  .filter((name) => name.endsWith('.js'))
  .map((name) => {
    const full = path.join(ASSETS_DIR, name);
    const buffer = fs.readFileSync(full);
    return {
      name,
      rawBytes: buffer.length,
      gzipBytes: zlib.gzipSync(buffer).length,
    };
  })
  .sort((a, b) => b.rawBytes - a.rawBytes);

if (files.length === 0) {
  console.error(`[bundle-budget] no JS assets found in ${ASSETS_DIR}`);
  process.exit(1);
}

const largest = files[0];
const totalRaw = files.reduce((sum, f) => sum + f.rawBytes, 0);
const totalGzip = files.reduce((sum, f) => sum + f.gzipBytes, 0);

console.log(`[bundle-budget] ${files.length} JS files in ${ASSETS_DIR}`);
console.log('[bundle-budget] top 10 chunks:');
for (const file of files.slice(0, 10)) {
  console.log(
    `  ${file.name.padEnd(34)} ${formatKiB(file.rawBytes).padStart(10)} raw  ${formatKiB(file.gzipBytes).padStart(10)} gzip`,
  );
}
console.log(
  `[bundle-budget] total: ${formatKiB(totalRaw)} raw / ${formatKiB(totalGzip)} gzip`,
);

const checks = [
  {
    label: BUDGETS[0].label,
    actualRaw: largest.rawBytes,
    actualGzip: largest.gzipBytes,
    budget: BUDGETS[0],
    subject: largest.name,
  },
  {
    label: BUDGETS[1].label,
    actualRaw: totalRaw,
    actualGzip: totalGzip,
    budget: BUDGETS[1],
    subject: `${files.length} files`,
  },
];

let failed = false;
for (const check of checks) {
  const rawOk = check.actualRaw <= check.budget.rawBytes;
  const gzipOk = check.actualGzip <= check.budget.gzipBytes;
  const mark = rawOk && gzipOk ? 'PASS' : 'FAIL';
  if (!rawOk || !gzipOk) failed = true;
  console.log(
    `[bundle-budget] ${mark} ${check.label} (${check.subject}): ` +
      `raw ${formatKiB(check.actualRaw)} / ${formatKiB(check.budget.rawBytes)} limit, ` +
      `gzip ${formatKiB(check.actualGzip)} / ${formatKiB(check.budget.gzipBytes)} limit`,
  );
}

if (failed) {
  console.error(
    '[bundle-budget] budget exceeded — trim the chunk or raise the limit in ' +
      'tools/check-bundle-budget.mjs and document it in docs/performance/BUNDLE_BUDGET.md.',
  );
  process.exit(1);
}