#!/usr/bin/env node
/**
 * 查询 animation-audit.json：按状态列出机型、姿态匹配和候选襟翼数量。
 * 用法：
 *   node tools/flap-pipeline/query-audit.mjs missing
 *   node tools/flap-pipeline/query-audit.mjs flaps
 *   node tools/flap-pipeline/query-audit.mjs all
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MANIFEST = process.env.ANIM_AUDIT || path.join(
  process.env.FSLTL_GLB_DIR || 'D:/FlightWeb/02-成品资产/out/fsltl-baked',
  'animation-audit.json',
);

const mode = process.argv[2] || 'all';
const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
const models = manifest.models || [];

const groups = {
  pose_matched: models.filter((m) => m.status === 'pose_matched'),
  pose_missing: models.filter((m) => m.status === 'pose_missing'),
  hinged_reference: models.filter((m) => m.status === 'hinged_reference'),
  debug_asset: models.filter((m) => m.status === 'debug_asset'),
  candidate_flap: models.filter((m) => (m.candidateFlap || 0) > 0),
};

const alias = { missing: 'pose_missing', flaps: 'candidate_flap', reference: 'hinged_reference', debug: 'debug_asset' };
const shown = mode === 'all' ? models : groups[alias[mode] || mode] || [];
for (const m of shown) {
  console.log([
    m.file,
    m.status,
    `pose=${m.pose?.poseCode || '-'}`,
    `flap=${m.candidateFlap || 0}`,
    `gear=${m.roles?.gear || 0}`,
    `nodes=${m.nodeCount ?? '-'}`,
    m.error ? `ERROR=${m.error}` : '',
  ].filter(Boolean).join('  '));
}

console.error(`\nsummary ${JSON.stringify(manifest.summary, null, 2)}`);
