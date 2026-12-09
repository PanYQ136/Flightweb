/**
 * diag-glb-meshes.mjs —— 列出 GLB 里每个 mesh 的世界包围盒，找"离谱几何"。
 * 用法: node tools/diag-glb-meshes.mjs <file.glb> [--top 8]
 */
import fs from 'node:fs';

const file = process.argv[2];
const topArg = process.argv.indexOf('--top');
const TOP = topArg > 0 ? Number(process.argv[topArg + 1]) : 8;
const raw = fs.readFileSync(file);
const jsonLen = raw.readUInt32LE(12);
const gltf = JSON.parse(raw.subarray(20, 20 + jsonLen).toString('utf8'));
let off = 20 + jsonLen; let bin = Buffer.alloc(0);
while (off < raw.length) {
  const len = raw.readUInt32LE(off); const type = raw.readUInt32LE(off + 4);
  if (type === 0x004e4942) bin = raw.subarray(off + 8, off + 8 + len);
  off += 8 + len;
}
const COMP = { 5120: [Int8Array, 1], 5121: [Uint8Array, 1], 5122: [Int16Array, 2], 5123: [Uint16Array, 2], 5125: [Uint32Array, 4], 5126: [Float32Array, 4] };
const NUM = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
function readPos(i) {
  const a = gltf.accessors[i]; const n = NUM[a.type]; const [Ctor, csize] = COMP[a.componentType];
  const bv = gltf.bufferViews[a.bufferView]; const stride = bv.byteStride || n * csize;
  const base = (bv.byteOffset || 0) + (a.byteOffset || 0);
  const out = new Float64Array(a.count * 3);
  for (let v = 0; v < a.count; v++) for (let c = 0; c < 3; c++) {
    const o = base + v * stride + c * csize;
    out[v * 3 + c] = new Ctor(bin.buffer, bin.byteOffset + o, 1)[0];
  }
  return { data: out, count: a.count };
}
const mul = (A, B) => { const R = new Array(16).fill(0); for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) { let s = 0; for (let k = 0; k < 4; k++) s += A[k * 4 + r] * B[c * 4 + k]; R[c * 4 + r] = s; } return R; };
const ident = () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const trs = (n) => n.matrix ? n.matrix.slice() : (() => {
  const t = n.translation || [0, 0, 0]; const r = n.rotation || [0, 0, 0, 1]; const s = n.scale || [1, 1, 1]; const [x, y, z, w] = r;
  return [(1 - 2 * (y * y + z * z)) * s[0], 2 * (x * y + z * w) * s[0], 2 * (x * z - y * w) * s[0], 0,
    2 * (x * y - z * w) * s[1], (1 - 2 * (x * x + z * z)) * s[1], 2 * (y * z + x * w) * s[1], 0,
    2 * (x * z + y * w) * s[2], 2 * (y * z - x * w) * s[2], (1 - 2 * (x * x + y * y)) * s[2], 0,
    t[0], t[1], t[2], 1];
})();
const ap = (M, p) => [M[0] * p[0] + M[4] * p[1] + M[8] * p[2] + M[12], M[1] * p[0] + M[5] * p[1] + M[9] * p[2] + M[13], M[2] * p[0] + M[6] * p[1] + M[10] * p[2] + M[14]];

const rows = [];
function walk(idx, parent, path) {
  const n = gltf.nodes[idx]; const W = mul(parent, trs(n));
  if (n.mesh != null) {
    const mesh = gltf.meshes[n.mesh];
    let lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
    (mesh.primitives || []).forEach((p) => {
      const pos = readPos(p.attributes.POSITION);
      for (let i = 0; i < pos.count; i++) {
        const q = ap(W, [pos.data[i * 3], pos.data[i * 3 + 1], pos.data[i * 3 + 2]]);
        for (let c = 0; c < 3; c++) { lo[c] = Math.min(lo[c], q[c]); hi[c] = Math.max(hi[c], q[c]); }
      }
    });
    if (!mesh.primitives?.length) return;
    const matName = gltf.materials?.[mesh.primitives[0].material]?.name || '-';
    rows.push({
      mesh: n.mesh, node: n.name || `#${idx}`, mat: matName,
      size: [+(hi[0] - lo[0]).toFixed(1), +(hi[1] - lo[1]).toFixed(1), +(hi[2] - lo[2]).toFixed(1)],
      y: [+lo[1].toFixed(1), +hi[1].toFixed(1)],
      tris: mesh.primitives.reduce((s, p) => s + Math.round((gltf.accessors[p.indices]?.count || 0) / 3), 0),
    });
  }
  (n.children || []).forEach((c) => walk(c, W, `${path}/${n.name || idx}`));
}
(gltf.scenes?.[gltf.scene ?? 0]?.nodes || []).forEach((r) => walk(r, ident(), ''));

rows.sort((a, b) => (b.size[0] * b.size[1] * b.size[2]) - (a.size[0] * a.size[1] * a.size[2]));
console.log(`meshes=${rows.length}  总三角≈${rows.reduce((s, r) => s + r.tris, 0)}`);
for (const r of rows.slice(0, TOP)) console.log(`mesh#${r.mesh} ${r.node} mat=${r.mat} size=${r.size.join('x')} y=${r.y.join('..')} tris=${r.tris}`);
console.log('--- y 最低的 5 个');
for (const r of [...rows].sort((a, b) => a.y[0] - b.y[0]).slice(0, 5)) console.log(`mesh#${r.mesh} ${r.node} mat=${r.mat} y=${r.y.join('..')} size=${r.size.join('x')}`);
