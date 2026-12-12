/**
 * audit-model-orientation.mjs — 全量机模"机头轴"审计。
 *
 * 读取 GLB 的节点变换与 POSITION 顶点，按"垂尾端更高"判定机尾：
 *   - 先找水平长轴（X/Z）与上轴（Y）；
 *   - 比较两端 10% 区间的最高点，最高点更高的一端是机尾；
 *   - 机头方向 = 机尾反方向。
 *
 * 输出 raw 机头轴（glTF 顶点坐标）与按资产组验收的 heading 偏移。
 * 期望偏移来自实机侧视验收，不由离线坐标映射猜测：
 *   - FSLTL wide/line/livery：raw +X 机头 → 0°
 *   - FSLTL official/baked：raw +Z 机头 → 270°（相对 wide 的 +X 机头再转 +90°）
 *   - SF34 CSL 备用整机：旧 /models/liveries/sf34 帧，raw -X 机头 → 180°
 *   - 远景/CSL/FR24：raw -X 机头 → 180°
 *
 * 用法：
 *   node tools/audit-model-orientation.mjs
 *   node tools/audit-model-orientation.mjs --json out.json
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const argv = process.argv.slice(2);
const jsonIndex = argv.indexOf('--json');
const jsonPath = jsonIndex >= 0 ? argv[jsonIndex + 1] : null;

const COMP = {
  5120: [Int8Array, 1],
  5121: [Uint8Array, 1],
  5122: [Int16Array, 2],
  5123: [Uint16Array, 2],
  5125: [Uint32Array, 4],
  5126: [Float32Array, 4],
};
const NUM = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
const JUNK_MAT = /invisible|checker|collision|shadow|placeholder/i;

function readGlb(file) {
  const raw = fs.readFileSync(file);
  if (raw.readUInt32LE(0) !== 0x46546c67) throw new Error('not a glb');
  const jsonLen = raw.readUInt32LE(12);
  const gltf = JSON.parse(raw.subarray(20, 20 + jsonLen).toString('utf8'));
  let off = 20 + jsonLen;
  let bin = Buffer.alloc(0);
  while (off < raw.length) {
    const len = raw.readUInt32LE(off);
    const type = raw.readUInt32LE(off + 4);
    if (type === 0x004e4942) bin = raw.subarray(off + 8, off + 8 + len);
    off += 8 + len;
  }
  return { gltf, bin };
}

function readAccessor(gltf, bin, index) {
  const a = gltf.accessors?.[index];
  if (!a) throw new Error(`missing accessor ${index}`);
  const n = NUM[a.type];
  const [Ctor, csize] = COMP[a.componentType];
  const bv = gltf.bufferViews?.[a.bufferView];
  if (!bv) throw new Error(`compressed accessor ${index} unsupported`);
  const stride = bv.byteStride || n * csize;
  const base = (bv.byteOffset || 0) + (a.byteOffset || 0);
  const out = new Float64Array(a.count * n);
  for (let v = 0; v < a.count; v++) {
    for (let c = 0; c < n; c++) {
      out[v * n + c] = new Ctor(bin.buffer, bin.byteOffset + base + v * stride + c * csize, 1)[0];
    }
  }
  return { data: out, n, count: a.count };
}

const ident = () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const mul = (A, B) => {
  const R = new Array(16).fill(0);
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += A[k * 4 + r] * B[c * 4 + k];
      R[c * 4 + r] = s;
    }
  }
  return R;
};
const trs = (node) => {
  if (node.matrix) return node.matrix.slice();
  const t = node.translation || [0, 0, 0];
  const r = node.rotation || [0, 0, 0, 1];
  const s = node.scale || [1, 1, 1];
  const [x, y, z, w] = r;
  return [
    (1 - 2 * (y * y + z * z)) * s[0],
    2 * (x * y + z * w) * s[0],
    2 * (x * z - y * w) * s[0],
    0,
    2 * (x * y - z * w) * s[1],
    (1 - 2 * (x * x + z * z)) * s[1],
    2 * (y * z + x * w) * s[1],
    0,
    2 * (x * z + y * w) * s[2],
    2 * (y * z - x * w) * s[2],
    (1 - 2 * (x * x + y * y)) * s[2],
    0,
    t[0],
    t[1],
    t[2],
    1,
  ];
};
const apply = (M, x, y, z) => [
  M[0] * x + M[4] * y + M[8] * z + M[12],
  M[1] * x + M[5] * y + M[9] * z + M[13],
  M[2] * x + M[6] * y + M[10] * z + M[14],
];

function meshInstances(gltf) {
  const instances = [];
  const walk = (idx, parent) => {
    const node = gltf.nodes?.[idx];
    if (!node) return;
    const world = mul(parent, trs(node));
    if (node.mesh != null) instances.push({ mesh: node.mesh, world });
    for (const child of node.children || []) walk(child, world);
  };
  const scene = gltf.scenes?.[gltf.scene ?? 0];
  for (const node of scene?.nodes || []) walk(node, ident());
  return instances;
}

function primitiveIsJunk(gltf, prim) {
  const name = gltf.materials?.[prim.material]?.name || '';
  return JUNK_MAT.test(name);
}

function modelPoints(gltf, bin) {
  const instances = meshInstances(gltf);
  const points = [];
  for (const { mesh, world } of instances) {
    const prims = gltf.meshes?.[mesh]?.primitives || [];
    for (const prim of prims) {
      if (primitiveIsJunk(gltf, prim)) continue;
      if (prim.attributes?.POSITION == null) continue;
      const pos = readAccessor(gltf, bin, prim.attributes.POSITION);
      const wp = new Float64Array(pos.count * 3);
      for (let i = 0; i < pos.count; i++) {
        const p = apply(world, pos.data[i * 3], pos.data[i * 3 + 1], pos.data[i * 3 + 2]);
        wp[i * 3] = p[0];
        wp[i * 3 + 1] = p[1];
        wp[i * 3 + 2] = p[2];
      }
      points.push(wp);
    }
  }
  return points;
}

function bboxAndAxisStats(points) {
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (const p of points) {
    for (let i = 0; i < p.length; i += 3) {
      for (let c = 0; c < 3; c++) {
        lo[c] = Math.min(lo[c], p[i + c]);
        hi[c] = Math.max(hi[c], p[i + c]);
      }
    }
  }
  const span = hi.map((v, i) => v - lo[i]);
  const up = span.indexOf(Math.min(...span));
  const axes = [0, 1, 2].filter((i) => i !== up);
  const result = { lo, hi, span, up, axes, axisStats: {} };

  for (const axis of axes) {
    const bins = 20;
    const min = lo[axis];
    const max = hi[axis];
    const step = (max - min) / bins || 1;
    const maxUp = new Array(bins).fill(-Infinity);
    for (const p of points) {
      for (let i = 0; i < p.length; i += 3) {
        const b = Math.max(0, Math.min(bins - 1, Math.floor((p[i + axis] - min) / step)));
        maxUp[b] = Math.max(maxUp[b], p[i + up]);
      }
    }
    const head = Math.max(maxUp[0], maxUp[1]);
    const tail = Math.max(maxUp[bins - 2], maxUp[bins - 1]);
    const diff = Math.abs(head - tail);
    const tailAtMax = tail > head;
    result.axisStats[axis] = { head, tail, diff, tailAtMax };
  }

  const best = axes
    .map((axis) => ({ axis, ...result.axisStats[axis] }))
    .sort((a, b) => b.diff - a.diff)[0];
  result.tailAxis = best.axis;
  result.tailAtMax = best.tailAtMax;
  result.tailConfidence = best.diff;
  result.noseAxis = best.axis;
  result.noseSign = best.tailAtMax ? -1 : 1;
  return result;
}

const HORIZ = ['X', 'Y', 'Z'];

function rawNoseVector(stats) {
  const v = [0, 0, 0];
  v[stats.noseAxis] = stats.noseSign;
  return v;
}

function rawNoseAngle(rawNose) {
  const axis = rawNose.findIndex((v) => v !== 0);
  const angle = { 0: 0, 1: 90, 2: 180 }[axis];
  return (angle + (rawNose[axis] > 0 ? 0 : 180)) % 360;
}

function groupFor(rel) {
  if (/fsltl\/official\//.test(rel) || /fsltl\/baked\//.test(rel)) {
    return 'nearOfficial';
  }
  return rel.startsWith('fsltl') ? 'nearWide' : 'far';
}

/**
 * 期望偏移来自实机侧视验收，不再用离线坐标系猜：
 *   - wide/line/livery：raw +X 机头 → 0°
 *   - official/baked：raw +X 机头 → 270°（相对 wide 再转 -90°）
 *   - far/CSL/FR24：raw -X 机头 → 180°
 * 因此同一组内 raw 机头轴向翻转时，expected 会跟着变，能暴露资产回烘错误。
 */
function expectedOffset(rawNose, group) {
  const angle = rawNoseAngle(rawNose);
  return group === 'nearOfficial' ? (90 + angle) % 360 : angle;
}

function actualOffset(rel) {
  if (/fsltl\/official\//.test(rel) || /fsltl\/baked\//.test(rel)) return 270;
  if (/fsltl\/sf34\/csl\//.test(rel)) return 180;
  if (/fsltl\//.test(rel)) return 0;
  return 180;
}

function collectModels() {
  const out = [];
  const add = (dir, filter) => {
    if (!fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir)) {
      if (!name.toLowerCase().endsWith('.glb')) continue;
      const full = path.join(dir, name);
      if (!filter || filter(name)) out.push(full);
    }
  };
  const models = path.join(ROOT, 'public', 'models');
  add(models);
  add(path.join(models, 'csl'));
  add(path.join(models, 'csl', 'types'));
  add(path.join(models, 'fr24'));
  add(path.join(models, 'fsltl', 'official'));

  const nearRoot = path.join(models, 'fsltl');
  for (const name of fs.readdirSync(nearRoot)) {
    if (name === 'official' || name === 'tex' || name === '_base') continue;
    const familyDir = path.join(nearRoot, name);
    if (!fs.statSync(familyDir).isDirectory()) continue;
    for (const file of fs.readdirSync(familyDir)) {
      if (!file.toLowerCase().endsWith('.glb')) continue;
      if (/-wide\.glb$/i.test(file)) out.push(path.join(familyDir, file));
    }
  }

  const sf34Csl = path.join(nearRoot, 'sf34', 'csl');
  if (fs.existsSync(sf34Csl)) {
    const first = fs.readdirSync(sf34Csl).find((n) => n.toLowerCase().endsWith('.glb'));
    if (first) out.push(path.join(sf34Csl, first));
  }

  return [...new Set(out)].sort();
}

const rows = [];
for (const file of collectModels()) {
  const rel = path.relative(path.join(ROOT, 'public', 'models'), file).replaceAll('\\', '/');
  try {
    const { gltf, bin } = readGlb(file);
    const points = modelPoints(gltf, bin);
    if (!points.length) {
      rows.push({ rel, status: 'no-geometry' });
      continue;
    }
    const stats = bboxAndAxisStats(points);
    const rawNose = rawNoseVector(stats);
    const group = groupFor(rel);
    const expected = expectedOffset(rawNose, group);
    const actual = actualOffset(rel);
    const delta = (expected - actual + 360) % 360;
    rows.push({
      rel,
      group,
      spans: stats.span.map((v) => +v.toFixed(2)),
      up: HORIZ[stats.up],
      tailAxis: HORIZ[stats.tailAxis],
      tailAtMax: stats.tailAtMax,
      confidenceM: +stats.tailConfidence.toFixed(2),
      rawNose: `${stats.noseSign > 0 ? '+' : '-'}${HORIZ[stats.noseAxis]}`,
      expectedOffset: expected,
      actualOffset: actual,
      deltaDeg: delta === 0 ? 0 : delta === 90 ? 90 : delta === 180 ? 180 : 270,
      status: delta === 0 ? 'OK' : 'MISMATCH',
    });
  } catch (error) {
    rows.push({ rel, status: 'ERROR', error: error.message });
  }
}

const mismatches = rows.filter((r) => r.status === 'MISMATCH');
const errors = rows.filter((r) => r.status === 'ERROR');
const unknown = rows.filter((r) => r.status === 'no-geometry');
console.log(
  JSON.stringify(
    {
      root: ROOT,
      scanned: rows.length,
      ok: rows.length - mismatches.length - errors.length - unknown.length,
      mismatches: mismatches.length,
      errors: errors.length,
      noGeometry: unknown.length,
      rows,
    },
    null,
    2,
  ),
);
if (jsonPath) fs.writeFileSync(jsonPath, JSON.stringify({ rows }, null, 2));
