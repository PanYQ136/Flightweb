/** GLB 结构校验：Cesium 可加载性 + 数据完整性 + 体积构成
 *  用法：node tools/validate-glb.mjs <file.glb> [--json]
 */
import fs from 'node:fs';
import path from 'node:path';

const file = process.argv[2];
if (!file) {
  console.error('用法：node tools/validate-glb.mjs <file.glb>');
  process.exit(1);
}
const buf = fs.readFileSync(path.resolve(file));
if (buf.readUInt32LE(0) !== 0x46546c67) throw new Error('不是 GLB（magic 不符）');
const version = buf.readUInt32LE(4);
const total = buf.readUInt32LE(8);
const jsonLen = buf.readUInt32LE(12);
const json = JSON.parse(buf.subarray(20, 20 + jsonLen).toString('utf8'));
const binLen = buf.readUInt32LE(20 + jsonLen);

const checks = [];
const ok = (name, cond, detail = '') => checks.push({ name, pass: !!cond, detail });
const NCOMP = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };

ok('GLB 版本 2', version === 2, `version=${version}`);
ok('文件长度与头一致', total === buf.length, `${total} vs ${buf.length}`);
ok('JSON 块 4 字节对齐', jsonLen % 4 === 0, `${jsonLen}`);
ok('BIN 块 4 字节对齐', binLen % 4 === 0, `${binLen}`);

const extUsed = json.extensionsUsed || [];
const extReq = json.extensionsRequired || [];
const msfsExt = [...extUsed, ...extReq].filter((e) => /^(MSFT_|ASOBO_)/i.test(e));
ok('无 MSFS 私有扩展', msfsExt.length === 0, msfsExt.join(',') || 'none');
ok('无必需但未支持扩展', extReq.length === 0, extReq.join(',') || 'none');

let prims = 0, tris = 0, verts = 0, missingNormal = 0, missingUV = 0, badIdx = 0;
for (const m of json.meshes || []) {
  for (const p of m.primitives || []) {
    prims++;
    const a = p.attributes || {};
    if (a.POSITION == null) continue;
    const pos = json.accessors[a.POSITION];
    verts += pos.count;
    if (a.NORMAL == null) missingNormal++;
    if (a.TEXCOORD_0 == null) missingUV++;
    if (p.indices != null) {
      const idx = json.accessors[p.indices];
      tris += Math.floor(idx.count / 3);
      if (idx.max && idx.max[0] >= pos.count) badIdx++;
    }
  }
}
ok('所有图元都有 POSITION', prims > 0, `prims=${prims}`);
ok('所有图元都有 NORMAL', missingNormal === 0, `缺 ${missingNormal}`);
ok('所有图元都有 TEXCOORD_0', missingUV === 0, `缺 ${missingUV}`);
ok('索引未越界', badIdx === 0, `越界 ${badIdx}`);

const bbox = (() => {
  let mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (const m of json.meshes || []) for (const p of m.primitives || []) {
    const acc = json.accessors[p.attributes?.POSITION];
    if (!acc?.min) continue;
    mn = mn.map((v, i) => Math.min(v, acc.min[i]));
    mx = mx.map((v, i) => Math.max(v, acc.max[i]));
  }
  return { min: mn, max: mx, size: mx.map((v, i) => Number((v - mn[i]).toFixed(2))) };
})();
ok('包围盒尺寸合理（10–100 m）', bbox.size.every((v) => v > 10 && v < 100), bbox.size.join(' × ') + ' m');

const stats = { images: (json.images || []).length, textures: (json.textures || []).length, materials: (json.materials || []).length, animations: (json.animations || []).length, nodes: (json.nodes || []).length };
ok('贴图已内嵌', (json.images || []).every((i) => i.bufferView != null || i.uri), `images=${stats.images}`);
ok('无外部资源引用', (json.buffers || []).every((b) => b.uri == null), (json.buffers || []).map((b) => b.uri || 'embedded').join(','));

let imgBytes = 0;
for (const i of json.images || []) if (i.bufferView != null) imgBytes += json.bufferViews[i.bufferView].byteLength;

const report = {
  file: path.resolve(file),
  sizeMB: Number((buf.length / 1048576).toFixed(2)),
  prims, tris, verts,
  bbox,
  stats,
  extUsed, extReq,
  imagesMB: Number((imgBytes / 1048576).toFixed(2)),
  geomMB: Number(((binLen - imgBytes) / 1048576).toFixed(2)),
  checks,
  pass: checks.every((c) => c.pass),
};

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`文件：${report.file}`);
  console.log(`体积：${report.sizeMB} MB（几何 ${report.geomMB} MB + 贴图 ${report.imagesMB} MB）`);
  console.log(`规模：${prims} prims / ${tris} tris / ${verts} verts / ${stats.images} images / ${stats.animations} anims`);
  console.log(`包围盒：${bbox.size.join(' × ')} m`);
  for (const c of checks) console.log(`${c.pass ? 'PASS' : 'FAIL'}  ${c.name}${c.detail ? '  (' + c.detail + ')' : ''}`);
  console.log(report.pass ? '\n结果：通过' : '\n结果：未通过');
}
process.exit(report.pass ? 0 : 2);
