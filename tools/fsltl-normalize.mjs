/**
 * fsltl-normalize.mjs — 把 MSFS/Asobo 导出的非标准 glTF 规范化成标准 glTF 2.0
 *
 * 为什么必须做（实测证据，A320 LOD0）：
 *   1. NORMAL 声明为 VEC4 / BYTE / normalized 缺失 → 违反规范（NORMAL 必须 VEC3），
 *      Blender 导入直接抛 "size 3 vs size 4"，Cesium 静默丢弃 → 模型不可见。
 *   2. TANGENT 同为 VEC4 / BYTE / 未归一化，w 分量 127（应为 ±1）→ 切线空间崩。
 *   3. COLOR_0 为 VEC4 / USHORT / 未归一化，值恒 15360 → 会乘到 diffuse 上（爆白/变暗）。
 *   4. 顶点属性全部交错（byteStride 36），且 TEXCOORD_0 是 int16 但没标 normalized，
 *      真实基数 2^14=16384（不是 int16 满量程 32767）。
 *   5. images[].extras 是字符串 "ASOBO_image_converted_meta"，Cesium addExtras 会崩。
 *   6. extensionsUsed 含 MSFT_texture_dds / ASOBO_*，Cesium 直接拒绝加载。
 *
 * 做法：解交错 → 每个属性写独立的紧凑 bufferView → 全部转 FLOAT（UV 额外 /16384）→
 *       重建材质（外部 PNG）→ 清 extras/扩展 → 手写 GLB（4 字节对齐）。
 * 动画原样保留（只复制 sampler 数据，不改 node 与时间轴）。
 *
 * 用法：
 *   node tools/fsltl-normalize.mjs <in.gltf> <out.glb> [--tex-color a.png] [--tex-orm m.png] [--tex-normal n.png] [--keep-color0] [--uvdiv 16384]
 */
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const src = args[0];
const out = args[1];
if (!src || !out) {
  console.error('用法: node tools/fsltl-normalize.mjs <in.gltf> <out.glb> [--tex-color a.png] ...');
  process.exit(1);
}
const opt = { color: '', orm: '', normal: '', keepColor0: false, uvDiv: 16384, flipU: false, flipV: false, uvScale: 0, uvOffU: 0, uvOffV: 0 };
for (let i = 2; i < args.length; i++) {
  const k = args[i];
  if (k === '--tex-color') opt.color = args[++i];
  else if (k === '--tex-orm') opt.orm = args[++i];
  else if (k === '--tex-normal') opt.normal = args[++i];
  else if (k === '--keep-color0') opt.keepColor0 = true;
  else if (k === '--uvdiv') opt.uvDiv = Number(args[++i]);
  else if (k === '--flipu') opt.flipU = true;
  else if (k === '--flipv') opt.flipV = true;
  else if (k === '--uvscale') opt.uvScale = Number(args[++i]);
  else if (k === '--uvoffu') opt.uvOffU = Number(args[++i]);
  else if (k === '--uvoffv') opt.uvOffV = Number(args[++i]);
}

const g = JSON.parse(fs.readFileSync(src, 'utf8'));
const srcDir = path.dirname(src);
const binUri = g.buffers[0].uri;
const srcBin = fs.readFileSync(path.isAbsolute(binUri) ? binUri : path.join(srcDir, binUri));

const COMP = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const NUM = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };
const READ = { 5120: 'readInt8', 5121: 'readUInt8', 5122: 'readInt16LE', 5123: 'readUInt16LE', 5125: 'readUInt32LE', 5126: 'readFloatLE' };

/** 读任意 accessor 为 number[][]（自动处理 byteStride 交错、normalized、byteOffset） */
function readAcc(ai) {
  const a = g.accessors[ai];
  const bv = g.bufferViews[a.bufferView];
  const nc = NUM[a.type];
  const cs = COMP[a.componentType];
  const stride = bv.byteStride || nc * cs;
  const base = (bv.byteOffset || 0) + (a.byteOffset || 0);
  const fn = READ[a.componentType];
  const k = a.normalized
    ? { 5120: 127, 5121: 255, 5122: 32767, 5123: 65535 }[a.componentType]
    : 1;
  const rows = new Array(a.count);
  for (let i = 0; i < a.count; i++) {
    const row = new Array(nc);
    const p = base + i * stride;
    for (let c = 0; c < nc; c++) row[c] = srcBin[fn](p + c * cs) / k;
    rows[i] = row;
  }
  return { rows, nc, ct: a.componentType, normalized: !!a.normalized, type: a.type };
}

// —— 输出缓冲 ——
const parts = [];
let cursor = 0;
const bufferViews = [];
const accessors = [];
function align4() {
  while (cursor % 4 !== 0) { parts.push(Buffer.alloc(1)); cursor += 1; }
}
function writeView(buf, target) {
  align4();
  const bv = { buffer: 0, byteOffset: cursor, byteLength: buf.length };
  if (target) bv.target = target;
  bufferViews.push(bv);
  parts.push(buf);
  cursor += buf.length;
  return bufferViews.length - 1;
}
function addFloatAccessor(rows, type, target) {
  align4();
  const nc = NUM[type];
  const buf = Buffer.alloc(rows.length * nc * 4);
  let o = 0;
  for (const r of rows) for (let c = 0; c < nc; c++) { buf.writeFloatLE(r[c] || 0, o); o += 4; }
  const bv = writeView(buf, target);
  const acc = { bufferView: bv, componentType: 5126, count: rows.length, type };
  // glTF 允许 min/max 可选，但 POSITION 必须给（Cesium 用它算 boundingVolume）
  accessors.push(acc);
  return accessors.length - 1;
}
function addRawAccessor(ai, target) {
  const a = g.accessors[ai];
  const nc = NUM[a.type];
  const cs = COMP[a.componentType];
  const rows = readAcc(ai).rows;
  align4();
  const buf = Buffer.alloc(rows.length * nc * cs);
  let o = 0;
  for (const r of rows) for (let c = 0; c < nc; c++) {
    const v = r[c];
    if (a.componentType === 5126) buf.writeFloatLE(v, o);
    else if (a.componentType === 5122) buf.writeInt16LE(v, o);
    else if (a.componentType === 5123) buf.writeUInt16LE(v, o);
    else if (a.componentType === 5125) buf.writeUInt32LE(v, o);
    else if (a.componentType === 5121) buf.writeUInt8(v, o);
    else buf.writeInt8(v, o);
    o += cs;
  }
  const bv = writeView(buf, target);
  const acc = { bufferView: bv, componentType: a.componentType, count: a.count, type: a.type };
  if (a.min) acc.min = a.min;
  if (a.max) acc.max = a.max;
  accessors.push(acc);
  return accessors.length - 1;
}

// —— 网格：逐 primitive 重建属性 ——
const outMeshes = [];
const stats = { prims: 0, verts: 0, droppedColor0: 0, vec4Normal: 0 };
for (const mesh of g.meshes) {
  const prims = [];
  for (const p of mesh.primitives) {
    stats.prims += 1;
    const at = p.attributes;

    // POSITION
    const pos = readAcc(at.POSITION);
    stats.verts += pos.rows.length;
    const posRows = pos.rows.map((r) => [r[0], r[1], r[2]]);
    const posAcc = addFloatAccessor(posRows, 'VEC3', 34962);
    {
      const mn = [Infinity, Infinity, Infinity];
      const mx = [-Infinity, -Infinity, -Infinity];
      for (const r of posRows) for (let c = 0; c < 3; c++) { if (r[c] < mn[c]) mn[c] = r[c]; if (r[c] > mx[c]) mx[c] = r[c]; }
      accessors[posAcc].min = mn;
      accessors[posAcc].max = mx;
    }

    const newAt = { POSITION: posAcc };

    // NORMAL：源常是 VEC4/BYTE（未标 normalized，值域 ±127）→ VEC3 float 单位化
    if (at.NORMAL !== undefined) {
      const n = readAcc(at.NORMAL);
      if (n.type === 'VEC4') stats.vec4Normal += 1;
      const scale = n.normalized ? 1 : n.ct === 5120 ? 127 : n.ct === 5122 ? 32767 : 1;
      const nr = n.rows.map((r) => {
        let x = r[0] / scale, y = r[1] / scale, z = r[2] / scale;
        const len = Math.hypot(x, y, z) || 1;
        return [x / len, y / len, z / len];
      });
      newAt.NORMAL = addFloatAccessor(nr, 'VEC3', 34962);
    }

    // TANGENT：VEC4/BYTE，xyz 单位化，w 取符号
    if (at.TANGENT !== undefined) {
      const t = readAcc(at.TANGENT);
      const scale = t.normalized ? 1 : t.ct === 5120 ? 127 : t.ct === 5122 ? 32767 : 1;
      const tr = t.rows.map((r) => {
        let x = r[0] / scale, y = r[1] / scale, z = r[2] / scale;
        const len = Math.hypot(x, y, z) || 1;
        return [x / len, y / len, z / len, r[3] < 0 ? -1 : 1];
      });
      newAt.TANGENT = addFloatAccessor(tr, 'VEC4', 34962);
    }

    // TEXCOORD_0：int16 且无 normalized，真实基数 2^14
    if (at.TEXCOORD_0 !== undefined) {
      const uv = readAcc(at.TEXCOORD_0);
      const div = uv.normalized ? 1 : opt.uvDiv;
      const ur = uv.rows.map((r) => {
        let u = r[0] / div;
        let v = r[1] / div;
        if (opt.flipU) u = 1 - u;
        if (opt.flipV) v = 1 - v;
        if (opt.uvScale) { u = (u - opt.uvOffU) * opt.uvScale; v = (v - opt.uvOffV) * opt.uvScale; }
        return [u, v];
      });
      newAt.TEXCOORD_0 = addFloatAccessor(ur, 'VEC2', 34962);
    }

    // COLOR_0：MSFS 的 AO 遮罩（恒 15360/65535），标准管线会乘进 diffuse → 丢弃
    if (at.COLOR_0 !== undefined) {
      if (opt.keepColor0) {
        const c = readAcc(at.COLOR_0);
        const scale = c.normalized ? 1 : c.ct === 5123 ? 65535 : 255;
        newAt.COLOR_0 = addFloatAccessor(c.rows.map((r) => r.map((v) => v / scale)), 'VEC4', 34962);
      } else {
        stats.droppedColor0 += 1;
      }
    }

    const prim = { attributes: newAt, mode: p.mode === undefined ? 4 : p.mode };
    if (p.indices !== undefined) {
      prim.indices = addRawAccessor(p.indices, 34963);
    }
    prim.material = p.material !== undefined ? p.material : 0;
    prims.push(prim);
  }
  outMeshes.push({ name: mesh.name, primitives: prims });
}

// —— 动画：只复制 sampler 数据，节点与时间轴保持原样 ——
const outAnims = (g.animations || []).map((an) => ({
  name: an.name,
  channels: an.channels.map((c) => ({
    sampler: c.sampler,
    target: { node: c.target.node, path: c.target.path },
  })),
  samplers: an.samplers.map((s) => ({
    input: addRawAccessor(s.input, undefined),
    output: addRawAccessor(s.output, undefined),
    ...(s.interpolation ? { interpolation: s.interpolation } : {}),
  })),
}));

// —— 材质：源引用 DDS（浏览器不支持），换成外部 PNG ——
const texColor = opt.color;
const texOrm = opt.orm;
const texNormal = opt.normal;
let images = [];
let textures = [];
let materials;
if (texColor) {
  images = [{ uri: texColor }];
  textures = [{ sampler: 0, source: 0 }];
  if (texOrm) { images.push({ uri: texOrm }); textures.push({ sampler: 0, source: 1 }); }
  if (texNormal) { images.push({ uri: texNormal }); textures.push({ sampler: 0, source: 2 }); }
  const ormIdx = texOrm ? 1 : undefined;
  const nrmIdx = texNormal ? (texOrm ? 2 : 1) : undefined;
  materials = [
    {
      name: 'livery',
      alphaMode: 'MASK',
      ...(ormIdx !== undefined ? { occlusionTexture: { index: ormIdx } } : {}),
      ...(nrmIdx !== undefined ? { normalTexture: { index: nrmIdx } } : {}),
      pbrMetallicRoughness: {
        baseColorTexture: { index: 0 },
        ...(ormIdx !== undefined ? { metallicRoughnessTexture: { index: ormIdx } } : {}),
        metallicFactor: 0,
        roughnessFactor: 1,
      },
    },
    { name: 'PortHole', emissiveFactor: [0.69, 1, 0.72], pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1] } },
  ];
} else {
  materials = [{ name: 'plain', pbrMetallicRoughness: { baseColorFactor: [0.8, 0.8, 0.82, 1], metallicFactor: 0, roughnessFactor: 0.6 } }];
  for (const pr of outMeshes) for (const p of pr.primitives) p.material = 0;
}

// —— 组装 JSON ——
const bin = Buffer.concat(parts);
const outJson = {
  asset: { version: '2.0', generator: 'fsltl-normalize' },
  scene: 0,
  scenes: g.scenes,
  nodes: g.nodes.map((n) => {
    const o = {};
    for (const k of ['name', 'children', 'mesh', 'skin', 'translation', 'rotation', 'scale', 'matrix', 'weights']) {
      if (n[k] !== undefined) o[k] = n[k];
    }
    return o;
  }),
  meshes: outMeshes,
  animations: outAnims,
  accessors,
  bufferViews,
  buffers: [{ byteLength: bin.length }],
  materials,
};
if (images.length) { outJson.images = images; outJson.textures = textures; outJson.samplers = [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }]; }

// —— 手写 GLB ——
let jsonStr = JSON.stringify(outJson);
while (Buffer.byteLength(jsonStr, 'utf8') % 4 !== 0) jsonStr += ' ';
const jsonBuf = Buffer.from(jsonStr, 'utf8');
let binBuf = bin;
while (binBuf.length % 4 !== 0) binBuf = Buffer.concat([binBuf, Buffer.alloc(1)]);
const total = 12 + 8 + jsonBuf.length + 8 + binBuf.length;
const head = Buffer.alloc(20);
head.write('glTF', 0, 'ascii');
head.writeUInt32LE(2, 4);
head.writeUInt32LE(total, 8);
head.writeUInt32LE(jsonBuf.length, 12);
head.writeUInt32LE(0x4e4f534a, 16);
const binHead = Buffer.alloc(8);
binHead.writeUInt32LE(binBuf.length, 0);
binHead.writeUInt32LE(0x004e4942, 4);
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, Buffer.concat([head, jsonBuf, binHead, binBuf]));

const kb = (fs.statSync(out).size / 1024).toFixed(1);
console.log(`规范化完成: ${stats.prims} primitive / ${stats.verts} 顶点`);
console.log(`  VEC4-NORMAL 修正 ${stats.vec4Normal} 处, 丢弃 COLOR_0 ${stats.droppedColor0} 处`);
console.log(`  动画 ${outAnims.length} 条  节点 ${g.nodes.length}  accessor ${accessors.length}  bufferView ${bufferViews.length}`);
console.log(`  输出 ${out}  ${kb} KB`);

