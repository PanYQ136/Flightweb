// 通用 FSLTL glTF 结构探针：节点命名、网格分区、材质、顶点属性、面绕向
// 用法: node tools/inspect-gltf.mjs <file.gltf> [--tree] [--max 60]
import fs from 'node:fs';
import path from 'node:path';

const file = process.argv[2];
if (!file) { console.error('usage: node tools/inspect-gltf.mjs <file.gltf>'); process.exit(1); }
const showTree = process.argv.includes('--tree');
const maxArg = process.argv.indexOf('--max');
const MAX = maxArg > 0 ? Number(process.argv[maxArg + 1]) : 60;

const gltf = JSON.parse(fs.readFileSync(file, 'utf8'));
const dir = path.dirname(file);
const bytes = (p) => { try { return fs.statSync(path.join(dir, p)).size; } catch { return -1; } };

console.log(`== ${path.basename(file)}  ${(fs.statSync(file).size / 1048576).toFixed(2)} MB`);
console.log(`asset: ${JSON.stringify(gltf.asset)}`);
console.log(`nodes=${gltf.nodes?.length || 0} meshes=${gltf.meshes?.length || 0} materials=${gltf.materials?.length || 0} images=${gltf.images?.length || 0} accessors=${gltf.accessors?.length || 0} animations=${gltf.animations?.length || 0} skins=${gltf.skins?.length || 0}`);
console.log(`extensionsUsed: ${(gltf.extensionsUsed || []).join(', ') || '-'}`);

// 节点层级（只打印有 mesh 或有名字的）
if (showTree) {
  const roots = gltf.scenes?.[gltf.scene ?? 0]?.nodes || [];
  let count = 0;
  const walk = (i, d) => {
    if (count++ > MAX) return;
    const n = gltf.nodes[i];
    if (!n) return;
    const m = n.mesh != null ? ` [mesh#${n.mesh} ${gltf.meshes[n.mesh]?.name || ''}]` : '';
    const t = n.translation ? ` t=(${n.translation.map((v) => v.toFixed(2)).join(',')})` : '';
    const s = n.scale ? ` s=(${n.scale.map((v) => v.toFixed(2)).join(',')})` : '';
    console.log(`${'  '.repeat(d)}- #${i} ${n.name || '(unnamed)'}${m}${t}${s}`);
    for (const c of n.children || []) walk(c, d + 1);
  };
  for (const r of roots) walk(r, 0);
  if (count > MAX) console.log(`  ... (truncated, ${count}+ nodes)`);
}

// 网格表
console.log('\n== meshes');
gltf.meshes?.forEach((m, i) => {
  const prims = (m.primitives || []).map((p) => {
    const attrs = Object.keys(p.attributes || {}).join('+');
    const cnt = gltf.accessors[p.indices]?.count ?? gltf.accessors[p.attributes?.POSITION]?.count ?? 0;
    const matName = p.material != null ? (gltf.materials[p.material]?.name || `#${p.material}`) : '-';
    const mode = p.mode ?? 4;
    return `{mat=${matName} attrs=${attrs} tris=${Math.round(cnt / 3)} mode=${mode}}`;
  });
  console.log(`#${i} ${m.name || '(unnamed)'}  ${prims.join(' ')}`);
});

// 材质
console.log('\n== materials');
gltf.materials?.forEach((mat, i) => {
  const pbr = mat.pbrMetallicRoughness || {};
  const tex = pbr.baseColorTexture?.index;
  const img = tex != null ? gltf.textures?.[tex]?.source : undefined;
  const imgName = img != null ? (gltf.images[img]?.uri || gltf.images[img]?.name || `img#${img}`) : '-';
  console.log(`#${i} ${mat.name || '(unnamed)'} base=${JSON.stringify(pbr.baseColorFactor || null)} metal=${pbr.metallicFactor ?? 1} rough=${pbr.roughnessFactor ?? 1} doubleSided=${!!mat.doubleSided} alphaMode=${mat.alphaMode || 'OPAQUE'} tex=${imgName}`);
});

// 图片
console.log('\n== images');
gltf.images?.forEach((im, i) => {
  const p = im.uri ? im.uri : `bufferView#${im.bufferView}`;
  console.log(`#${i} ${p}  ${im.uri ? (bytes(decodeURIComponent(im.uri)) / 1048576).toFixed(1) + ' MB' : ''}`);
});

// 顶点属性 accessor 概况
console.log('\n== attributes');
const seen = new Map();
gltf.meshes?.forEach((m) => (m.primitives || []).forEach((p) => {
  for (const [k, ai] of Object.entries(p.attributes || {})) {
    const a = gltf.accessors[ai];
    if (!a) continue;
    if (!seen.has(k)) seen.set(k, { types: new Set(), normalized: new Set(), count: 0, min: a.min, max: a.max });
    const s = seen.get(k);
    s.types.add(a.componentType);
    s.normalized.add(!!a.normalized);
    s.count += a.count;
  }
}));
for (const [k, v] of seen) {
  console.log(`${k}: comps=${[...v.types].join('/')} normalized=${[...v.normalized].join('/')} verts=${v.count} min=${JSON.stringify(v.min)} max=${JSON.stringify(v.max)}`);
}

// 包围盒（POSITION min/max 汇总，节点变换忽略时为模型空间）
let lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
gltf.meshes?.forEach((m) => (m.primitives || []).forEach((p) => {
  const a = gltf.accessors?.[p.attributes?.POSITION];
  if (!a?.min || !a?.max) return;
  for (let i = 0; i < 3; i++) { lo[i] = Math.min(lo[i], a.min[i]); hi[i] = Math.max(hi[i], a.max[i]); }
}));
if (Number.isFinite(lo[0])) {
  console.log(`\n== bbox(min/max, 未含节点变换) x=${lo[0].toFixed(2)}..${hi[0].toFixed(2)} y=${lo[1].toFixed(2)}..${hi[1].toFixed(2)} z=${lo[2].toFixed(2)}..${hi[2].toFixed(2)}  span=${(hi[0] - lo[0]).toFixed(1)}x${(hi[1] - lo[1]).toFixed(1)}x${(hi[2] - lo[2]).toFixed(1)}`);
}
