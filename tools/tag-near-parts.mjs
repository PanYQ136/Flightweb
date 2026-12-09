/**
 * tag-near-parts.mjs —— 给任意 FSLTL 近景底模写入"分区权重"顶点色（COLOR_0）。
 *
 * 背景：FSLTL 源 glTF 的 UV 全系损坏（B789 实测图集/UV 均不可用），而按航司预生成
 * 顶点色 GLB 的体积是 O(机型 × 航司)，2907 套涂装 ≈ 6 GB，D 盘余量不够。
 * 因此改为：GLB 只存"分区权重"，运行时用 Cesium CustomShader 读 COLOR_0，
 * 按航司配色 uniform 现场混色（官方依据：Cesium CustomShader 文档
 * VertexInput.attributes.color_0 示例 + glTF 2.0 COLOR_0 语义）。
 *
 * 通道约定（权重，0..1，可软过渡）：
 *   R = glass    风挡/雷达罩（深色）
 *   G = tail     垂尾（航司主色）
 *   B = accent   腰线 / 机腹带（航司副色）
 *   A = neutral  机翼 / 短舱 / 起落架（中性灰）
 *   机身白 = 1 - (R+G+B+A)
 *
 * 用法：
 *   node tools/tag-near-parts.mjs <in.glb> <out.glb> [--style wide|line] [--debug]
 *     --debug  写出调色板调试色（白/绿/蓝/灰/红），用于目视校验分区
 */
import fs from 'node:fs';

const argv = process.argv.slice(2);
const flag = (n, d = null) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const has = (n) => argv.includes(n);
const positional = argv.filter((a, i) => !a.startsWith('--') && !(argv[i - 1] || '').startsWith('--'));
const [inPath, outPath] = positional;
if (!inPath || !outPath) { console.error('usage: node tools/tag-near-parts.mjs <in.glb> <out.glb> [--style wide|line] [--debug]'); process.exit(1); }
const STYLE = flag('--style', 'wide') === 'line' ? 'line' : 'wide';
const DEBUG = has('--debug');

// ---------------- 读 GLB ----------------
const raw = fs.readFileSync(inPath);
if (raw.readUInt32LE(0) !== 0x46546c67) throw new Error('not a glb');
const jsonLen = raw.readUInt32LE(12);
const gltf = JSON.parse(raw.subarray(20, 20 + jsonLen).toString('utf8'));
let off = 20 + jsonLen;
let bin = Buffer.alloc(0);
while (off < raw.length) {
  const len = raw.readUInt32LE(off); const type = raw.readUInt32LE(off + 4);
  if (type === 0x004e4942) bin = Buffer.from(raw.subarray(off + 8, off + 8 + len));
  off += 8 + len;
}

const COMP = { 5120: [Int8Array, 1], 5121: [Uint8Array, 1], 5122: [Int16Array, 2], 5123: [Uint16Array, 2], 5125: [Uint32Array, 4], 5126: [Float32Array, 4] };
const NUM = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };

function readAccessor(i) {
  const a = gltf.accessors[i]; const n = NUM[a.type]; const [Ctor, csize] = COMP[a.componentType];
  const bv = gltf.bufferViews[a.bufferView]; const stride = bv.byteStride || n * csize;
  const base = (bv.byteOffset || 0) + (a.byteOffset || 0);
  const out = new Float64Array(a.count * n);
  for (let v = 0; v < a.count; v++) for (let c = 0; c < n; c++) {
    const o = base + v * stride + c * csize;
    let val = new Ctor(bin.buffer, bin.byteOffset + o, 1)[0];
    if (a.normalized && a.componentType !== 5126) {
      const div = a.componentType === 5121 ? 255 : a.componentType === 5123 ? 65535 : a.componentType === 5122 ? 32767 : 127;
      val = Math.max(val / div, -1);
    }
    out[v * n + c] = val;
  }
  return { data: out, n, count: a.count };
}

const mul = (A, B) => { const R = new Array(16).fill(0); for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) { let s = 0; for (let k = 0; k < 4; k++) s += A[k * 4 + r] * B[c * 4 + k]; R[c * 4 + r] = s; } return R; };
const ident = () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const trs = (node) => {
  if (node.matrix) return function () { const m = node.matrix; return [m[0], m[1], m[2], m[3], m[4], m[5], m[6], m[7], m[8], m[9], m[10], m[11], m[12], m[13], m[14], m[15]]; }();
  const t = node.translation || [0, 0, 0]; const r = node.rotation || [0, 0, 0, 1]; const s = node.scale || [1, 1, 1];
  const [x, y, z, w] = r;
  return [
    (1 - 2 * (y * y + z * z)) * s[0], 2 * (x * y + z * w) * s[0], 2 * (x * z - y * w) * s[0], 0,
    2 * (x * y - z * w) * s[1], (1 - 2 * (x * x + z * z)) * s[1], 2 * (y * z + x * w) * s[1], 0,
    2 * (x * z + y * w) * s[2], 2 * (y * z - x * w) * s[2], (1 - 2 * (x * x + y * y)) * s[2], 0,
    t[0], t[1], t[2], 1,
  ];
};
const apply = (M, p) => [M[0] * p[0] + M[4] * p[1] + M[8] * p[2] + M[12], M[1] * p[0] + M[5] * p[1] + M[9] * p[2] + M[13], M[2] * p[0] + M[6] * p[1] + M[10] * p[2] + M[14]];

// ---------------- 剔除 MSFS 的隐藏几何 ----------------
// FSLTL 部分机型（A21N/A20N 的 CFML_S 变体等）带 `Invisible` 材质的碰撞体/占位方块，
// 尺寸可达十几米，会把包围盒拉偏（实测 A21N 的 belly 被撑到 14.8 m，还把方块渲染出来）。
const JUNK_MAT = /invisible|checker|collision|shadow|placeholder/i;
const junkMeshes = new Set();
for (let mi = 0; mi < (gltf.meshes || []).length; mi++) {
  const mesh = gltf.meshes[mi];
  const prims = mesh.primitives || [];
  const kept = prims.filter((p) => !JUNK_MAT.test(gltf.materials?.[p.material]?.name || ''));
  if (!kept.length) { junkMeshes.add(mi); continue; }
  if (kept.length !== prims.length) mesh.primitives = kept;
}
for (const n of gltf.nodes || []) if (n.mesh != null && junkMeshes.has(n.mesh)) delete n.mesh;
if (junkMeshes.size) console.log(`[junk] 剔除 ${junkMeshes.size} 个隐藏几何 mesh`);

// 每个 mesh 的实例世界矩阵（同一 mesh 可能被多个节点引用，取并集）
const meshWorlds = new Map();
const nodeWorld = new Array(gltf.nodes.length).fill(null);
function walk(idx, parent) {
  const node = gltf.nodes[idx]; const world = mul(parent, trs(node)); nodeWorld[idx] = world;
  if (node.mesh != null && !junkMeshes.has(node.mesh)) {
    if (!meshWorlds.has(node.mesh)) meshWorlds.set(node.mesh, []);
    meshWorlds.get(node.mesh).push(world);
  }
  (node.children || []).forEach((c) => walk(c, world));
}
(gltf.scenes?.[gltf.scene ?? 0]?.nodes || []).forEach((n) => walk(n, ident()));
gltf.nodes.forEach((n, i) => { if (!nodeWorld[i]) nodeWorld[i] = ident(); if (n.mesh != null && !junkMeshes.has(n.mesh) && !meshWorlds.has(n.mesh)) meshWorlds.set(n.mesh, [ident()]); });

// ---------------- 剔除"收起状态摆错位"的起落架 ----------------
// MSFS 用动画驱动起落架；drop-anims 后节点的静态 TRS 停在"空中/收起"中间态，
// 实测 A21N 主起落架被摆到机腹下方 14.8 m，把近景包围盒撑坏。
// 航班飞行中起落架本来收起，直接剔除这些低位异常部件。
let roughLo = [Infinity, Infinity, Infinity], roughHi = [-Infinity, -Infinity, -Infinity];
for (const [mi, worlds] of meshWorlds) {
  const W = worlds[0];
  for (const prim of gltf.meshes[mi].primitives || []) {
    const a = gltf.accessors[prim.attributes.POSITION];
    if (!a?.min || !a?.max) continue;
    for (const x of [a.min[0], a.max[0]]) for (const y of [a.min[1], a.max[1]]) for (const z of [a.min[2], a.max[2]]) {
      const p = apply(W, [x, y, z]);
      for (let c = 0; c < 3; c++) { roughLo[c] = Math.min(roughLo[c], p[c]); roughHi[c] = Math.max(roughHi[c], p[c]); }
    }
  }
}
const roughL = Math.max(1, roughHi[0] - roughLo[0]);
const lowThresh = -0.25 * roughL;
const lowJunk = new Set();
for (const [mi, worlds] of meshWorlds) {
  const W = worlds[0];
  let ymin = Infinity;
  for (const prim of gltf.meshes[mi].primitives || []) {
    const a = gltf.accessors[prim.attributes.POSITION];
    if (!a?.min || !a?.max) continue;
    for (const x of [a.min[0], a.max[0]]) for (const y of [a.min[1], a.max[1]]) for (const z of [a.min[2], a.max[2]]) {
      ymin = Math.min(ymin, apply(W, [x, y, z])[1]);
    }
  }
  if (ymin < lowThresh) lowJunk.add(mi);
}
if (lowJunk.size) {
  for (const mi of lowJunk) meshWorlds.delete(mi);
  for (const n of gltf.nodes || []) if (n.mesh != null && lowJunk.has(n.mesh)) delete n.mesh;
  console.log(`[low] 剔除 ${lowJunk.size} 个低位异常部件（起落架收起态）`);
}

// ---------------- 世界包围盒 ----------------
let bbMin = [1e9, 1e9, 1e9], bbMax = [-1e9, -1e9, -1e9];
const meshPos = new Map();
for (const [mi, worlds] of meshWorlds) {
  const mesh = gltf.meshes[mi]; if (!mesh) continue;
  const per = [];
  for (const prim of mesh.primitives || []) {
    const pos = readAccessor(prim.attributes.POSITION);
    const W = worlds[0];
    const wp = new Float64Array(pos.count * 3);
    for (let i = 0; i < pos.count; i++) {
      const p = apply(W, [pos.data[i * 3], pos.data[i * 3 + 1], pos.data[i * 3 + 2]]);
      wp[i * 3] = p[0]; wp[i * 3 + 1] = p[1]; wp[i * 3 + 2] = p[2];
      for (let c = 0; c < 3; c++) { bbMin[c] = Math.min(bbMin[c], p[c]); bbMax[c] = Math.max(bbMax[c], p[c]); }
    }
    per.push({ prim, wp, count: pos.count });
  }
  meshPos.set(mi, per);
}
const span = [bbMax[0] - bbMin[0], bbMax[1] - bbMin[1], bbMax[2] - bbMin[2]];
const L = span[0], H = span[1], S = span[2] / 2;

// ---------------- 机头方向自动判定 ----------------
// 尾部有垂尾：端部 12% 区间的最高点明显高于另一端
function topAt(x0, x1) {
  let top = -1e9, cnt = 0;
  for (const [, per] of meshPos) for (const { wp, count } of per) for (let i = 0; i < count; i++) {
    const x = wp[i * 3];
    if (x >= x0 && x <= x1) { top = Math.max(top, wp[i * 3 + 1]); cnt++; }
  }
  return { top, cnt };
}
const aEnd = topAt(bbMin[0], bbMin[0] + L * 0.12);
const bEnd = topAt(bbMax[0] - L * 0.12, bbMax[0]);
// 垂尾那一端的最高点更高；垂尾在 -X 端 → 机头朝 +X
const noseAtPlusX = aEnd.top > bEnd.top;
const NX = noseAtPlusX ? (x) => (x - bbMin[0]) / L : (x) => (bbMax[0] - x) / L; // 0=尾 1=头
const NY = (y) => (y - bbMin[1]) / H;
const NZ = (z) => z / S;

const smooth = (t) => Math.min(1, Math.max(0, t));
const band = (v, a, b, soft) => { // a..b 内为 1，两侧 soft 渐变
  if (v < a - soft || v > b + soft) return 0;
  if (v < a) return smooth((v - (a - soft)) / soft);
  if (v > b) return smooth(((b + soft) - v) / soft);
  return 1;
};

// ---------------- 机身筒体上下沿 ----------------
// 全局 H 含垂尾（A320 机身 4 m、总高 11 m），直接拿全局高度归一化会把腰线切到机身中部。
// 改用"中段、靠中轴"的顶点分位数估计筒体上下沿，分区判断都在筒体坐标里做。
const coreY = [];
for (const [, per] of meshPos) for (const { wp, count } of per) for (let i = 0; i < count; i++) {
  const fx = NX(wp[i * 3]); const fz = wp[i * 3 + 2] / S;
  if (fx > 0.25 && fx < 0.75 && Math.abs(fz) < 0.18) coreY.push(wp[i * 3 + 1]);
}
coreY.sort((a, b) => a - b);
const bodyY0 = coreY.length ? coreY[Math.floor(coreY.length * 0.02)] : bbMin[1];
const bodyY1 = coreY.length ? coreY[Math.floor(coreY.length * 0.98)] : bbMax[1];
const bodyH = Math.max(0.5, bodyY1 - bodyY0);

// ---------------- 分区权重 ----------------
// 参数以归一化机体坐标表达，常规布局（下单翼双发/四发、常规尾翼）通用。
function weightsAt(x, y, z) {
  const fx = NX(x), fz = z / S, afz = Math.abs(fz);
  const fyB = (y - bodyY0) / bodyH; // 0=机腹 1=机背
  let glass = 0, tail = 0, accent = 0, neutral = 0;

  // 1) 风挡 / 驾驶舱玻璃：机头最前段、机背偏下、窄
  glass = band(fx, 0.945, 1.0, 0.03) * band(fyB, 0.50, 0.90, 0.10) * band(afz, 0, 0.14, 0.07);

  // 2) 垂尾：尾段、机身背线以上（fyB>1 即筒体之外）
  const tailX = band(fx, 0, 0.235, 0.045);
  const tailY = smooth((fyB - 0.88) / 0.14);
  tail = tailX * tailY * (1 - glass);

  // 3) 机翼 / 短舱 / 起落架：展向远端、筒体下半
  const wingZ = smooth((afz - 0.24) / 0.05);
  const wingY = smooth((0.62 - fyB) / 0.10);
  neutral = wingZ * wingY * (1 - tail) * (1 - glass);

  // 4) 腰线 / 机腹带（机头前 6% 不刷，避免雷达罩被染色）
  const noseCut = smooth((fx - 0.06) / 0.04);
  if (STYLE === 'wide') {
    // 机腹大面积色块：分界由机头低位抬到机尾高位
    const bandY = 0.30 + 0.16 * smooth((fx - 0.35) / 0.5);
    accent = smooth((bandY - fyB) / 0.05) * smooth((fyB + 0.35) / 0.15);
  } else {
    // 细腰线：窗下沿一条带
    const lineY = 0.62 + 0.05 * smooth((fx - 0.5) / 0.5);
    accent = band(fyB, lineY - 0.025, lineY + 0.025, 0.02);
    // 机腹极浅灰（航司副色淡染）
    accent = Math.max(accent, 0.4 * smooth((0.18 - fyB) / 0.10));
  }
  accent *= noseCut * (1 - tail) * (1 - neutral) * (1 - glass);

  // 归一化，防止四通道和 > 1（权重和超 1 时片元会过曝）
  const sum = glass + tail + accent + neutral;
  if (sum > 1) { glass /= sum; tail /= sum; accent /= sum; neutral /= sum; }
  return [glass, tail, accent, neutral]; // R,G,B,A
}

// 调试色（sRGB 0-255）
const DBG = { glass: [220, 40, 40], tail: [40, 200, 90], accent: [40, 110, 230], neutral: [150, 150, 160], body: [245, 245, 248] };
const srgb2lin = (c) => { const s = c / 255; return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };

// ---------------- 清理未挂载的 mesh ----------------
// Cesium 的 Model 会为 gltf.meshes 里每个 mesh 建 primitive，即使没有任何 node 引用它，
// 也会被画在模型原点。A21N 机头前方那个 10 m 立方体就是这么来的：
// junk / lowJunk 只摘掉了 node.mesh，mesh 数据还留在数组里。必须彻底删除并重映射索引。
{
  const usedMesh = new Set();
  for (const n of gltf.nodes || []) if (n.mesh != null) usedMesh.add(n.mesh);
  if (usedMesh.size !== gltf.meshes.length) {
    const keep = [];
    const map = new Map();
    gltf.meshes.forEach((m, i) => { if (usedMesh.has(i)) { map.set(i, keep.length); keep.push(m); } });
    for (const n of gltf.nodes || []) {
      if (n.mesh == null) continue;
      const ni = map.get(n.mesh);
      if (ni == null) delete n.mesh; else n.mesh = ni;
    }
    const removed = gltf.meshes.length - keep.length;
    gltf.meshes = keep;
    const nw = new Map();
    for (const [mi, w] of meshWorlds) { const ni = map.get(mi); if (ni != null) nw.set(ni, w); }
    meshWorlds.clear();
    for (const [mi, w] of nw) meshWorlds.set(mi, w);
    console.log(`[prune] 删除 ${removed} 个未挂载 mesh`);
  }
}

// ---------------- 重建 BIN：丢掉贴图数据 ----------------
// 近景只用顶点色 + CustomShader，源 GLB 里上 MB 的 DDS→PNG 贴图数据必须剪掉，
// 否则每个机型白扛 4 MB（65 机型 ≈ 260 MB）。只保留被 accessor 引用的 bufferView。
const usedBV = new Set();
const usedAcc = new Set();
for (const mi of meshWorlds.keys()) {
  for (const p of gltf.meshes[mi]?.primitives || []) {
    for (const ai of Object.values(p.attributes || {})) usedAcc.add(ai);
    if (p.indices != null) usedAcc.add(p.indices);
  }
}
for (const ai of usedAcc) { const a = gltf.accessors[ai]; if (a && a.bufferView != null) usedBV.add(a.bufferView); }
const bvMap = new Map();
const bvParts = [];
let bvOff = 0;
const keptBV = [];
for (let i = 0; i < (gltf.bufferViews || []).length; i++) {
  if (!usedBV.has(i)) continue;
  const bv = gltf.bufferViews[i];
  const pad = (4 - (bvOff % 4)) % 4;
  if (pad) { bvParts.push(Buffer.alloc(pad)); bvOff += pad; }
  const start = bv.byteOffset || 0;
  bvParts.push(bin.subarray(start, start + bv.byteLength));
  keptBV.push({ ...bv, buffer: 0, byteOffset: bvOff });
  bvMap.set(i, keptBV.length - 1);
  bvOff += bv.byteLength;
}
gltf.bufferViews = keptBV;
(gltf.accessors || []).forEach((a) => { if (a.bufferView != null) a.bufferView = bvMap.get(a.bufferView); });
bin = Buffer.concat(bvParts);
// 扩展里可能还有 bufferView 引用（如 KHR_draco），统一清掉
for (const key of ['extensionsUsed', 'extensionsRequired']) if (Array.isArray(gltf[key])) gltf[key] = gltf[key].filter((e) => !/draco|meshopt/i.test(e));

// ---------------- 追加 / 替换 COLOR_0 ----------------
const newBufParts = [];
let appendOffset = bin.length;
const align4 = () => { const pad = (4 - (appendOffset % 4)) % 4; if (pad) { newBufParts.push(Buffer.alloc(pad)); appendOffset += pad; } };

let written = 0, verts = 0, windows = 0;
for (const [mi, per] of meshPos) {
  for (const { prim, wp, count } of per) {
    const matName = (gltf.materials?.[prim.material]?.name || '').toLowerCase();
    const isWindow = /porthole|window|glass/.test(matName);
    if (isWindow) windows++;
    const colors = Buffer.alloc(count * 4);
    for (let i = 0; i < count; i++) {
      // 舷窗条单独成 mesh（材质名 PortHole），统一标成 glass 深色，别被机身白盖掉
      const [g, t, a, n] = isWindow ? [1, 0, 0, 0] : weightsAt(wp[i * 3], wp[i * 3 + 1], wp[i * 3 + 2]);
      if (DEBUG) {
        const body = Math.max(0, 1 - (g + t + a + n));
        for (let k = 0; k < 3; k++) {
          const c = DBG.glass[k] * g + DBG.tail[k] * t + DBG.accent[k] * a + DBG.neutral[k] * n + DBG.body[k] * body;
          colors[i * 4 + k] = Math.round(Math.min(255, srgb2lin(c) * 255));
        }
      } else {
        colors[i * 4] = Math.round(g * 255); colors[i * 4 + 1] = Math.round(t * 255); colors[i * 4 + 2] = Math.round(a * 255); colors[i * 4 + 3] = Math.round(n * 255);
      }
      verts++;
    }
    align4();
    const viewIndex = gltf.bufferViews.length;
    gltf.bufferViews.push({ buffer: 0, byteOffset: appendOffset, byteLength: count * 4, target: 34962 });
    newBufParts.push(colors); appendOffset += count * 4;
    gltf.accessors.push({ bufferView: viewIndex, componentType: 5121, normalized: true, count, type: 'VEC4' });
    prim.attributes.COLOR_0 = gltf.accessors.length - 1;
    written++;
  }
}

// 材质：白基色 + 顶点色/自定义着色，禁贴图，双面（FSLTL 壳体大量反绕）
for (const mat of gltf.materials || []) {
  mat.pbrMetallicRoughness = { baseColorFactor: [1, 1, 1, 1], metallicFactor: 0.0, roughnessFactor: 0.9 };
  mat.doubleSided = true;
  // MSFS 的 livery 材质是 alphaMode=MASK（舷窗镂空）。分区权重写在 COLOR_0.a 上，
  // 若保留 MASK，alpha≈0 的机身顶点会被 alpha 测试整片裁掉（实测只剩一排舷窗）。
  mat.alphaMode = 'OPAQUE';
  delete mat.alphaCutoff;
  delete mat.normalTexture; delete mat.occlusionTexture; delete mat.emissiveTexture;
  if (mat.extensions) delete mat.extensions;
}
if (gltf.images) gltf.images = [];
if (gltf.textures) gltf.textures = [];
if (gltf.samplers) gltf.samplers = [];

const newBin = Buffer.concat([bin, Buffer.concat(newBufParts)]);
const binFinal = Buffer.concat([newBin, Buffer.alloc((4 - (newBin.length % 4)) % 4)]);
// BIN chunk 增长后必须同步 buffer.byteLength，否则 accessor 越界、Cesium 解析失败
if (gltf.buffers?.[0]) gltf.buffers[0].byteLength = binFinal.length;
const jsonStr = Buffer.from(JSON.stringify(gltf));
const jsonFinal = Buffer.concat([jsonStr, Buffer.alloc((4 - (jsonStr.length % 4)) % 4, 0x20)]);
const header = Buffer.alloc(12);
header.writeUInt32LE(0x46546c67, 0); header.writeUInt32LE(2, 4);
header.writeUInt32LE(12 + 8 + jsonFinal.length + 8 + binFinal.length, 8);
const jHead = Buffer.alloc(8); jHead.writeUInt32LE(jsonFinal.length, 0); jHead.writeUInt32LE(0x4e4f534a, 4);
const bHead = Buffer.alloc(8); bHead.writeUInt32LE(binFinal.length, 0); bHead.writeUInt32LE(0x004e4942, 4);
fs.mkdirSync(outPath.replace(/[\\/][^\\/]+$/, ''), { recursive: true });
fs.writeFileSync(outPath, Buffer.concat([header, jHead, jsonFinal, bHead, binFinal]));

console.log(JSON.stringify({
  out: outPath, mb: +(fs.statSync(outPath).size / 1048576).toFixed(2),
  style: STYLE, debug: DEBUG, noseAtPlusX, prims: written, verts,
  bbox: { min: bbMin.map((v) => +v.toFixed(2)), max: bbMax.map((v) => +v.toFixed(2)) },
  span: { L: +L.toFixed(1), H: +H.toFixed(1), wingspan: +(S * 2).toFixed(1) },
}, null, 2));
