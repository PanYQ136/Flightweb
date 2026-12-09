// GLB 结构探针（只读）：材质/双面/primitive 材质绑定/包围盒/COLOR_0
// 用法: node tools/inspect-glb.mjs <file.glb>
import fs from 'node:fs';

for (const p of process.argv.slice(2)) {
  const b = fs.readFileSync(p);
  if (b.readUInt32LE(0) !== 0x46546c67) { console.log(`${p}: not glb`); continue; }
  const total = b.readUInt32LE(8);
  const jsonLen = b.readUInt32LE(12);
  const chunkType = b.readUInt32LE(16);
  let json = null;
  try { json = JSON.parse(b.subarray(20, 20 + jsonLen).toString('utf8').replace(/\u0000+$/g, '').trim()); } catch (e) { console.log(`${p}: JSON parse fail (len=${jsonLen}, type=0x${chunkType.toString(16)}, fileLen=${b.length}, declared=${total}) ${e.message}`); continue; }
  const j = json;
  console.log(`\n== ${p.split('\\').pop()}  ${(b.length / 1048576).toFixed(2)} MB  gltf ${j.asset?.version} gen=${j.asset?.generator}`);
  console.log(`nodes=${j.nodes?.length || 0} meshes=${j.meshes?.length || 0} mats=${j.materials?.length || 0} images=${j.images?.length || 0} anims=${j.animations?.length || 0} buffers=${(j.buffers || []).map((x) => x.byteLength).join(',')}`);
  (j.materials || []).forEach((m, i) => {
    const pbr = m.pbrMetallicRoughness || {};
    console.log(`  mat#${i} ${m.name || '-'} ds=${!!m.doubleSided} alpha=${m.alphaMode || 'OPAQUE'} base=${JSON.stringify(pbr.baseColorFactor || null)} metal=${pbr.metallicFactor ?? 1} rough=${pbr.roughnessFactor ?? 1} tex=${pbr.baseColorTexture ? 'Y' : 'N'} ext=${Object.keys(m.extensions || {}).join(',') || '-'}`);
  });
  let noMat = 0, prims = 0, withColor = 0, tris = 0;
  const matUse = new Map();
  (j.meshes || []).forEach((m) => (m.primitives || []).forEach((pr) => {
    prims++;
    if (pr.material == null) noMat++; else matUse.set(pr.material, (matUse.get(pr.material) || 0) + 1);
    if (pr.attributes?.COLOR_0 != null) withColor++;
    const acc = j.accessors?.[pr.indices ?? pr.attributes?.POSITION];
    if (acc) tris += Math.round(acc.count / 3);
  }));
  console.log(`  prims=${prims} noMaterial=${noMat} withCOLOR_0=${withColor} tris≈${tris}  matUse=${JSON.stringify([...matUse])}`);
  // bbox（accessor min/max 汇总，仅参考）
  let lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  (j.meshes || []).forEach((m) => (m.primitives || []).forEach((pr) => {
    const a = j.accessors?.[pr.attributes?.POSITION];
    if (!a?.min || !a?.max) return;
    for (let i = 0; i < 3; i++) { lo[i] = Math.min(lo[i], a.min[i]); hi[i] = Math.max(hi[i], a.max[i]); }
  }));
  if (Number.isFinite(lo[0])) console.log(`  bboxLocal x=${lo[0].toFixed(2)}..${hi[0].toFixed(2)} y=${lo[1].toFixed(2)}..${hi[1].toFixed(2)} z=${lo[2].toFixed(2)}..${hi[2].toFixed(2)}`);
  // 节点带 mesh 的 scale
  let scaled = 0;
  (j.nodes || []).forEach((n) => { if (n.mesh != null && n.scale && n.scale.some((v) => Math.abs(v - 1) > 1e-3)) scaled++; });
  console.log(`  nodesWithMeshAndScale=${scaled}`);
}
