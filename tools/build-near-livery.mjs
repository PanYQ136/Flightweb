#!/usr/bin/env node
/**
 * build-near-livery.mjs —— 直接从 FSLTL 源 glTF 造近景涂装 GLB（不经过 gltfpack / gltf-transform 重编码）
 *
 * 为什么另起一条链路（实测结论）：
 *   1. 源 glTF 的 TEXCOORD_0 是 SHORT 整型且漏写 normalized，UV 原始范围 -32716~30786（即 -1~0.94）。
 *   2. gltfpack 打包与 @gltf-transform CLI copy 都会把该属性改写成无符号语义，
 *      负半轴被折到 0.5 附近、正半轴压到 0~0.47，涂装必然错位。
 *   3. Cesium 1.138 又要求 NORMAL 必须是 VEC3，否则 HAS_NORMALS 着色器整帧黑屏。
 * 本脚本只做三件事，其余字节原样搬运：
 *   - 补 normalized:true（JSON 层，glTF 2.0 §3.6.2.2）
 *   - NORMAL VEC4(BYTE) → VEC3(FLOAT)，同时丢弃 TANGENT / TEXCOORD_1 / COLOR_0
 *   - 内嵌一张 baseColor 图集（默认南航），材质 doubleSided
 *
 * 用法：
 *   node tools/build-near-livery.mjs --src <机型目录> --albedo <dds|png> --out <glb> [--variant GE] [--lod LOD0]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import sharp from 'sharp';

const TEXCONV = process.env.TEXCONV || 'D:\\App\\DirectXTex\\texconv.exe';
const args = process.argv.slice(2);
const opt = { variant: 'GE', lod: 'LOD0', yaw: 90, quality: 88 };
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--src') opt.src = args[++i];
  else if (a === '--albedo') opt.albedo = args[++i];
  else if (a === '--out') opt.out = args[++i];
  else if (a === '--variant') opt.variant = args[++i];
  else if (a === '--lod') opt.lod = args[++i];
  else if (a === '--yaw') opt.yaw = Number(args[++i]);
  else if (a === '--quality') opt.quality = Number(args[++i]);
}
if (!opt.src || !opt.out) {
  console.error('用法: node tools/build-near-livery.mjs --src <机型目录> --albedo <贴图> --out <glb>');
  process.exit(2);
}

const dir = path.join(opt.src, `Model.${opt.variant}`);
const gltfPath = path.join(dir, `FSPX-B789-${opt.variant}-${opt.lod}.gltf`);
const gltf = JSON.parse(fs.readFileSync(gltfPath, 'utf8'));
const srcBin = fs.readFileSync(path.join(dir, gltf.buffers[0].uri));

const CT = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const NUM = { 5120: 'Int8', 5121: 'Uint8', 5122: 'Int16', 5123: 'Uint16', 5125: 'Uint32', 5126: 'Float' };
const NCOMP = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
const MAXN = { 5120: 127, 5121: 255, 5122: 32767, 5123: 65535, 5126: 1 };

function readComp(acc, view, i, k) {
  const size = CT[acc.componentType];
  const stride = view.byteStride || size * NCOMP[acc.type];
  const base = (view.byteOffset || 0) + (acc.byteOffset || 0) + i * stride + k * size;
  const m = 'read' + NUM[acc.componentType] + (size > 1 ? (acc.componentType === 5126 ? 'LE' : 'LE') : '');
  return srcBin[m](base);
}

// ---- 1. 复制全部 bufferView（字节原样） ----
const chunks = [];
let cursor = 0;
const newViews = [];
function pushView(buf, target, stride) {
  const pad = (4 - (cursor % 4)) % 4;
  if (pad) { chunks.push(Buffer.alloc(pad)); cursor += pad; }
  const view = { buffer: 0, byteOffset: cursor, byteLength: buf.length };
  if (target) view.target = target;
  if (stride) view.byteStride = stride;
  chunks.push(buf);
  cursor += buf.length;
  newViews.push(view);
  return newViews.length - 1;
}
const viewMap = new Map();
(gltf.bufferViews || []).forEach((v, i) => {
  const buf = srcBin.subarray(v.byteOffset || 0, (v.byteOffset || 0) + v.byteLength);
  viewMap.set(i, pushView(Buffer.from(buf), v.target, v.byteStride));
});

// ---- 2. 顶点属性：补 normalized、法线降维 ----
const accessors = gltf.accessors.map((a) => ({ ...a }));
const INT = new Set([5120, 5121, 5122, 5123]);
let normalFixed = 0;
for (const mesh of gltf.meshes) {
  for (const prim of mesh.primitives) {
    for (const [name, ai] of Object.entries(prim.attributes)) {
      const acc = accessors[ai];
      if (INT.has(acc.componentType)) acc.normalized = true;
    }
    // NORMAL: VEC4 -> VEC3 float
    const ni = prim.attributes.NORMAL;
    if (ni != null) {
      const acc = gltf.accessors[ni];
      const view = gltf.bufferViews[acc.bufferView];
      const comps = NCOMP[acc.type];
      const scale = MAXN[acc.componentType];
      const out = Buffer.alloc(acc.count * 3 * 4);
      for (let i = 0; i < acc.count; i++) {
        for (let k = 0; k < 3; k++) {
          const raw = readComp(acc, view, i, k);
          out.writeFloatLE(raw / scale, (i * 3 + k) * 4);
        }
      }
      const vi = pushView(out, 34962, 12);
      accessors.push({
        bufferView: vi, componentType: 5126, count: acc.count, type: 'VEC3',
        min: [0, 0, 0], max: [0, 0, 0],
      });
      prim.attributes.NORMAL = accessors.length - 1;
      normalFixed++;
    }
    delete prim.attributes.TANGENT;
    delete prim.attributes.TEXCOORD_1;
    delete prim.attributes.COLOR_0;
  }
}

// ---- 3. 贴图：DDS -> PNG -> JPEG ----
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'near-livery-'));
let atlasJpeg = null;
if (opt.albedo && fs.existsSync(opt.albedo)) {
  let pngPath = opt.albedo;
  if (/\.dds$/i.test(opt.albedo)) {
    const r = spawnSync(TEXCONV, ['-f', 'R8G8B8A8_UNORM', '-ft', 'png', '-y', '-o', work, opt.albedo], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error('texconv 失败: ' + (r.stderr || r.stdout));
    const made = fs.readdirSync(work).filter((f) => /\.png$/i.test(f)).sort((a, b) => fs.statSync(path.join(work, b)).size - fs.statSync(path.join(work, a)).size);
    if (!made.length) throw new Error('texconv 未产出 PNG');
    pngPath = path.join(work, made[0]);
  }
  atlasJpeg = await sharp(pngPath).jpeg({ quality: opt.quality, chromaSubsampling: '4:4:4' }).toBuffer();
}
fs.rmSync(work, { recursive: true, force: true });

const images = [];
const textures = [];
const samplers = [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }];
if (atlasJpeg) {
  const vi = pushView(atlasJpeg, undefined, undefined);
  images.push({ bufferView: vi, mimeType: 'image/jpeg', name: 'livery_atlas' });
  textures.push({ sampler: 0, source: 0 });
}

const materials = [
  {
    name: 'FSLTL_Hull',
    pbrMetallicRoughness: atlasJpeg
      ? { baseColorTexture: { index: 0 }, metallicFactor: 0.05, roughnessFactor: 0.55 }
      : { baseColorFactor: [0.86, 0.88, 0.9, 1], metallicFactor: 0.1, roughnessFactor: 0.5 },
    doubleSided: true,
  },
  {
    name: 'FSLTL_Detail',
    pbrMetallicRoughness: { baseColorFactor: [0.18, 0.18, 0.2, 1], metallicFactor: 0.2, roughnessFactor: 0.6 },
    doubleSided: true,
  },
];
for (const mesh of gltf.meshes) for (const prim of mesh.primitives) prim.material = prim.material === 1 ? 1 : 0;

// ---- 4. 根节点 yaw（源模型机头 +Z，运行时按 +X 朝前） ----
if (opt.yaw) {
  const h = (opt.yaw * Math.PI) / 360;
  const scene = gltf.scenes[gltf.scene ?? 0];
  gltf.nodes.push({
    name: 'FSLTL_YAW',
    rotation: [0, Number(Math.sin(h).toFixed(8)), 0, Number(Math.cos(h).toFixed(8))],
    children: scene.nodes.slice(),
  });
  scene.nodes = [gltf.nodes.length - 1];
}

// ---- 5. 输出 GLB ----
const bin = Buffer.concat(chunks);
const out = {
  asset: { version: '2.0', generator: 'build-near-livery' },
  scene: gltf.scene ?? 0,
  scenes: gltf.scenes,
  nodes: gltf.nodes,
  meshes: gltf.meshes,
  accessors,
  bufferViews: newViews,
  buffers: [{ byteLength: bin.length }],
  materials,
};
if (images.length) { out.images = images; out.textures = textures; out.samplers = samplers; }
out.extensionsUsed = undefined;
delete out.extensionsUsed;

let json = Buffer.from(JSON.stringify(out));
const jpad = (4 - (json.length % 4)) % 4;
if (jpad) json = Buffer.concat([json, Buffer.alloc(jpad, 0x20)]);
const bpad = (4 - (bin.length % 4)) % 4;
const binPadded = bpad ? Buffer.concat([bin, Buffer.alloc(bpad)]) : bin;
const total = 12 + 8 + json.length + 8 + binPadded.length;
const glb = Buffer.alloc(total);
glb.writeUInt32LE(0x46546c67, 0);
glb.writeUInt32LE(2, 4);
glb.writeUInt32LE(total, 8);
glb.writeUInt32LE(json.length, 12);
glb.writeUInt32LE(0x4e4f534a, 16);
json.copy(glb, 20);
glb.writeUInt32LE(binPadded.length, 20 + json.length);
glb.writeUInt32LE(0x004e4942, 24 + json.length);
binPadded.copy(glb, 28 + json.length);
fs.mkdirSync(path.dirname(path.resolve(opt.out)), { recursive: true });
fs.writeFileSync(opt.out, glb);
console.log(JSON.stringify({
  out: opt.out, mb: +(glb.length / 1048576).toFixed(2),
  meshes: gltf.meshes.length, tris: gltf.meshes.reduce((s, m) => s + m.primitives.reduce((t, p) => t + (p.indices != null ? gltf.accessors[p.indices].count / 3 : 0), 0), 0),
  normalsFixed: normalFixed, atlas: Boolean(atlasJpeg),
}));