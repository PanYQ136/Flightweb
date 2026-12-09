// 剔除网格里的"占位方块"连通块（e170/e190 的 FRONT GEAR 等）
// 判据：连通块三角形 <= 30、三边都 > 4.5 m、最长边 < 20 m、近似立方（长/短 < 1.8）
// 用法: node tools/strip-placeholder-boxes.mjs <in.glb> <out.glb>
import { NodeIO } from '@gltf-transform/core';
import path from 'node:path';

const [inPath, outPath] = process.argv.slice(2);
if (!inPath || !outPath) { console.error('usage: node tools/strip-placeholder-boxes.mjs <in.glb> <out.glb>'); process.exit(1); }

const io = new NodeIO();
const doc = await io.read(inPath);
const root = doc.getRoot();
let removed = 0;

for (const mesh of root.listMeshes()) {
  for (const prim of mesh.listPrimitives()) {
    const pos = prim.getAttribute('POSITION');
    if (!pos) continue;
    const P = pos.getArray();
    const idxAttr = prim.getIndices();
    const count = idxAttr ? idxAttr.getCount() : pos.getCount();
    const idx = new Uint32Array(count);
    for (let i = 0; i < count; i++) idx[i] = idxAttr ? idxAttr.getArray()[i] : i;

    // 位置焊接（1cm 容差），用于把同面重复顶点并起来
    const keyOf = (v) => `${Math.round(P[v * 3] * 100)},${Math.round(P[v * 3 + 1] * 100)},${Math.round(P[v * 3 + 2] * 100)}`;
    const weld = new Map();
    const rep = new Uint32Array(pos.getCount());
    for (let v = 0; v < pos.getCount(); v++) {
      const k = keyOf(v);
      if (!weld.has(k)) weld.set(k, v);
      rep[v] = weld.get(k);
    }
    // 并查集
    const parent = new Uint32Array(pos.getCount());
    for (let i = 0; i < parent.length; i++) parent[i] = i;
    const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
    const uni = (a, b) => { a = find(a); b = find(b); if (a !== b) parent[a] = b; };
    for (let t = 0; t + 2 < idx.length; t += 3) { uni(rep[idx[t]], rep[idx[t + 1]]); uni(rep[idx[t]], rep[idx[t + 2]]); }

    // 按连通块聚合三角形
    const groups = new Map();
    for (let t = 0; t + 2 < idx.length; t += 3) {
      const r = find(rep[idx[t]]);
      let g = groups.get(r); if (!g) { g = { tris: [], min: [1e9, 1e9, 1e9], max: [-1e9, -1e9, -1e9] }; groups.set(r, g); }
      g.tris.push(t);
      for (const v of [idx[t], idx[t + 1], idx[t + 2]]) for (let c = 0; c < 3; c++) {
        const val = P[v * 3 + c]; if (val < g.min[c]) g.min[c] = val; if (val > g.max[c]) g.max[c] = val;
      }
    }

    const drop = new Set();
    for (const g of groups.values()) {
      const sz = g.max.map((v, c) => v - g.min[c]);
      const mn = Math.min(...sz), mx = Math.max(...sz);
      if (g.tris.length <= 30 && mn > 4.5 && mx < 20 && mx / Math.max(mn, 1e-6) < 1.8) {
        for (const t of g.tris) drop.add(t);
        removed++;
        console.log(`  drop component: tris=${g.tris.length} size=${sz.map((v) => +v.toFixed(1)).join('x')} mesh=${mesh.getName() || '(anon)'}`);
      }
    }
    if (!drop.size) continue;

    const keep = [];
    for (let t = 0; t + 2 < idx.length; t += 3) if (!drop.has(t)) keep.push(idx[t], idx[t + 1], idx[t + 2]);
    if (!keep.length) { prim.dispose(); continue; }
    const newIdx = doc.createAccessor().setType('SCALAR').setArray(new Uint32Array(keep));
    prim.setIndices(newIdx);
  }
}

await io.write(outPath, doc);
console.log('removed components:', removed, '->', path.basename(outPath));
