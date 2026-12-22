#!/usr/bin/env node
/**
 * 扫描 flap-hinges.json，报告会被运行时门禁冻结的族。
 * 用法：node tools/audit-hinge-safety.mjs [--json out.json]
 */
import fs from 'node:fs';
import path from 'node:path';
import { sanitizeHingeMeta } from '../src/layers/flights/aircraftFlaps.js';

const argIdx = process.argv.indexOf('--json');
const outPath = argIdx > 0 ? process.argv[argIdx + 1] : null;
const file = path.resolve('public/models/fsltl/flap-hinges.json');
const all = JSON.parse(fs.readFileSync(file, 'utf8'));
const report = { generatedAt: new Date().toISOString(), families: [], unsafe: [] };
for (const [family, meta] of Object.entries(all)) {
  const safe = sanitizeHingeMeta(meta);
  const row = {
    family,
    originalPanels: safe.originalPanelCount,
    usablePanels: safe.panels.length,
    frozen: safe.frozen,
    diagnostics: safe.diagnostics,
    maxDeg: Math.max(0, ...(meta.panels || []).map((p) => Number(p.maxDeg) || 0)),
    maxTranslate: Math.max(0, ...(meta.panels || []).map((p) => Number(p.maxTranslate) || 0)),
  };
  report.families.push(row);
  if (safe.frozen) report.unsafe.push({ family, reason: 'unsafe-hinge-meta', ...row });
}
console.log(`hinge families: ${report.families.length}`);
console.log(`unsafe/frozen: ${report.unsafe.length}`);
for (const row of report.unsafe) {
  console.log(`- ${row.family}: ${row.originalPanels} panels, maxDeg=${row.maxDeg}, frozen=${row.frozen}`);
}
if (outPath) fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
// Gate semantics: any family whose hinge metadata would be frozen at runtime
// is a regression in the generated flap-hinges.json and must fail the gate.
if (report.unsafe.length > 0) process.exitCode = 1;
