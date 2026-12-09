/**
 * glb-dequant-fix.mjs —— 规避 Cesium 1.138 着色器缺陷的“去量化 + 法线降维”后处理
 *
 * 背景（实测结论，勿再试错）：
 *   1. gltfpack 打包会重编码 TEXCOORD：源模型 UV 的完整范围 -0.99~0.99 被打包后钳成
 *      0~0.47，涂装必然错位。所以 **不能再用 gltfpack 修法线**。
 *   2. Cesium 1.138 的 HAS_NORMALS 片元着色器里 `in vec4 v_normalEC` 与 vec3 期望不匹配，
 *      只要 GLB 里 NORMAL 是 VEC4 就整帧黑屏。ASOBO/MSFS 导出的 NORMAL 恰好是 VEC4。
 *      glTF 2.0 §3.7.2.1 规定 NORMAL 必须是 VEC3，所以把它降成 VEC3 既是合规修正，
 *      也顺手绕开了该缺陷。
 *
 * 处理链（每步都是官方工具）：
 *   @gltf-transform/cli dequantize  —— 整型(normalized)属性转 float，见
 *     https://gltf-transform.dev/modules/functions/functions/dequantize
 *   本脚本 —— NORMAL VEC4 -> VEC3（去掉第 4 分量，tightly packed）
 *   可选 --unlit —— 加 KHR_materials_unlit，用于验证贴图采样是否正确
 *
 * 用法：
 *   node tools/glb-dequant-fix.mjs <in.glb> <out.glb> [--unlit]
 */
import fs from 'node:fs';
import path from 'node:path';

const [src, dst, ...flags] = process.argv.slice(2);
if (!src || !dst) {
  console.error('用法: node tools/glb-dequant-fix.mjs <in.glb> <out.glb> [--unlit]');
  process.exit(1);
}
const unlit = flags.includes('--unlit');

const raw = Buffer.from(fs.readFileSync(src));
const jsonLen = raw.readUInt32LE(12);
const gltf = JSON.parse(raw.subarray(20, 20 + jsonLen).toString('utf8'));
const rest = raw.subarray(20 + jsonLen);
const binLen = rest.readUInt32LE(0);
let bin = Buffer.from(rest.subarray(8, 8 + binLen));
bin = Buffer.concat([bin, Buffer.alloc((4 - (bin.length % 4)) % 4)]);

const CT_FLOAT = 5126;
const rewrote = new Map();
let fixed = 0;

for (const mesh of gltf.meshes || []) {
  for (const prim of mesh.primitives || []) {
    const ai = prim.attributes?.NORMAL;
    if (ai === undefined) continue;
    const acc = gltf.accessors[ai];
    if (acc.type !== 'VEC4' || acc.componentType !== CT_FLOAT) continue;
    if (rewrote.has(ai)) { prim.attributes.NORMAL = rewrote.get(ai); continue; }

    const bv = gltf.bufferViews[acc.bufferView];
    const off = (bv.byteOffset || 0) + (acc.byteOffset || 0);
    const n = acc.count;
    const buf = Buffer.alloc(n * 12);
    for (let i = 0; i < n; i++) {
      buf.writeFloatLE(bin.readFloatLE(off + i * 16), i * 12);
      buf.writeFloatLE(bin.readFloatLE(off + i * 16 + 4), i * 12 + 4);
      buf.writeFloatLE(bin.readFloatLE(off + i * 16 + 8), i * 12 + 8);
    }
    const newOff = bin.length;
    bin = Buffer.concat([bin, buf]);
    gltf.bufferViews.push({ buffer: 0, byteOffset: newOff, byteLength: buf.length, target: 34962 });
    gltf.accessors.push({
      bufferView: gltf.bufferViews.length - 1,
      componentType: CT_FLOAT, count: n, type: 'VEC3',
    });
    const idx = gltf.accessors.length - 1;
    rewrote.set(ai, idx);
    prim.attributes.NORMAL = idx;
    fixed++;
  }
}

if (unlit && gltf.materials) {
  gltf.extensionsUsed = gltf.extensionsUsed || [];
  if (!gltf.extensionsUsed.includes('KHR_materials_unlit')) gltf.extensionsUsed.push('KHR_materials_unlit');
  for (const m of gltf.materials) m.extensions = { ...(m.extensions || {}), KHR_materials_unlit: {} };
}

gltf.buffers = gltf.buffers || [{ byteLength: 0 }];
gltf.buffers[0].byteLength = bin.length;
gltf.buffers[0].uri = undefined;

const jsonStr = Buffer.from(JSON.stringify(gltf));
const jsonPad = Buffer.concat([jsonStr, Buffer.alloc((4 - (jsonStr.length % 4)) % 4, 0x20)]);
const binHeader = Buffer.alloc(8);
binHeader.writeUInt32LE(bin.length, 0);
binHeader.writeUInt32LE(0x004e4942, 4);
const total = 12 + 8 + jsonPad.length + 8 + bin.length;
const out = Buffer.alloc(total);
out.writeUInt32LE(0x46546c67, 0);
out.writeUInt32LE(2, 4);
out.writeUInt32LE(total, 8);
out.writeUInt32LE(jsonPad.length, 12);
out.writeUInt32LE(0x4e4f534a, 16);
jsonPad.copy(out, 20);
binHeader.copy(out, 20 + jsonPad.length);
bin.copy(out, 20 + jsonPad.length + 8);

fs.mkdirSync(path.dirname(path.resolve(dst)), { recursive: true });
fs.writeFileSync(dst, out);
console.log(`[ok] ${path.basename(dst)}  ${(total / 1048576).toFixed(2)} MB  NORMAL VEC4->VEC3: ${fixed} 个  unlit: ${unlit}`);
