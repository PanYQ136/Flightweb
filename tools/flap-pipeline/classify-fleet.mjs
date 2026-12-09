import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPORT = path.join(HERE, 'output', 'flap-scan-report.json');
const OUT = path.join(HERE, 'output', 'fleet-flap-capability.json');

const rows = JSON.parse(fs.readFileSync(REPORT, 'utf8'));
const DEBUG = /_hinged|_before_hinge|_cut|_split|_wing|_flaps|_v1$/i;

function sideOf(name) {
  const n = name.toLowerCase();
  if (/\bleft\b|_left\b|left\d|^l|_l_|left$/.test(n)) return 'L';
  if (/\bright\b|_right\b|right\d|^r|_r_|right$/.test(n)) return 'R';
  return null;
}

function classify(row) {
  if (row.error) return { tier: 'scan_error', reason: row.error, meshFlaps: 0, bones: 0 };
  const flaps = (row.nodes || []).filter((n) => n.role === 'flap' || n.role === 'flaperon');
  const meshFlaps = flaps.filter((n) => n.meshCount > 0);
  const bones = flaps.filter((n) => n.meshCount === 0);
  const hasTrailing = flaps.some((n) => /TRAILING_EDGE_FLAPS/i.test(n.name));
  const namedSide = flaps.some((n) => sideOf(n.name));

  if (meshFlaps.length >= 4) {
    return { tier: 'eligible_profile', reason: '存在独立襟翼网格，可生成铰链预处理 profile', meshFlaps: meshFlaps.length, bones: bones.length, hasTrailing, namedSide };
  }
  if (flaps.length > 0 && meshFlaps.length === 0) {
    return { tier: 'armature_or_bone_manual', reason: '只有骨骼/空节点，需要先确认子网格归属或复用原骨架', meshFlaps: 0, bones: bones.length, hasTrailing, namedSide };
  }
  if (meshFlaps.length > 0) {
    return { tier: 'partial_manual', reason: '襟翼网格数量偏少，需人工核对内/外/襟副翼分组', meshFlaps: meshFlaps.length, bones: bones.length, hasTrailing, namedSide };
  }
  return { tier: 'merged_or_no_separate_flap', reason: '未找到独立襟翼节点，襟翼可能合并在机翼蒙皮里；不能直接套铰链', meshFlaps: 0, bones: 0, hasTrailing, namedSide };
}

const result = rows
  .filter((row) => !DEBUG.test(path.basename(row.file, '.glb')))
  .map((row) => {
    const meta = classify(row);
    return {
      file: row.file,
      nodes: row.nodeCount,
      anims: row.animationCount,
      ...meta,
      flapNodes: (row.nodes || []).filter((n) => n.role === 'flap' || n.role === 'flaperon').map((n) => ({
        name: n.name,
        role: n.role,
        side: sideOf(n.name),
        meshCount: n.meshCount,
        parent: n.parent,
      })),
    };
  });

const summary = {};
for (const r of result) summary[r.tier] = (summary[r.tier] || 0) + 1;
fs.writeFileSync(OUT, JSON.stringify({ summary, rows: result }, null, 2), 'utf8');
console.table(summary);
for (const tier of ['eligible_profile', 'partial_manual', 'armature_or_bone_manual']) {
  console.log('\n##', tier);
  for (const r of result.filter((x) => x.tier === tier).slice(0, 30)) {
    console.log(r.file, 'mesh=', r.meshFlaps, 'bones=', r.bones, 'trailing=', r.hasTrailing);
  }
}
console.log('\nREPORT', OUT);
