/**
 * paint-near-livery.mjs —— 按机体局部坐标给 FSLTL 近景底模"刷"航司涂装（顶点色），
 * 彻底绕开源模型损坏的 UV（实测 FSLTL glTF 无论配自带贴图还是 FSLTL-Liveries 图集，
 * 机腹恒为黑色块，UV0/UV1 均为 0~0.469 异常区间）。官方依据：glTF 2.0 规范允许
 * COLOR_0 顶点色参与 baseColor 计算；Cesium Model 支持 COLOR_0（Model.js 顶点属性表）。
 *
 * 用法：
 *   node tools/paint-near-livery.mjs <in.glb> <out.glb> [scheme]
 *     scheme: csn(默认) | house
 *   node tools/paint-near-livery.mjs <in.glb> <out.glb> --palette <palette.json> --code <ICAO>
 *     从 extract-livery-palette.mjs 产出的调色板里取航司配色（批量喷绘用）
 */
import fs from "fs";

const argv = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const paletteFile = flag("--palette");
const paletteCode = flag("--code");
const positional = argv.filter((a, i) => !a.startsWith("--") && !(argv[i - 1] || "").startsWith("--"));
const [inPath, outPath, scheme = "csn"] = positional;
if (!inPath || !outPath) {
  console.error("usage: node tools/paint-near-livery.mjs <in.glb> <out.glb> [csn|house] | --palette <json> --code <ICAO>");
  process.exit(1);
}

// ---------- 调色板（sRGB 0-255） ----------
const PALETTES = {
  // 中国南方航空：白身、蓝色垂尾、蓝色腰带、红色木棉
  csn: {
    body: [246, 248, 251],
    belly: [214, 221, 230],
    band: [0, 74, 153],
    tail: [0, 74, 153],
    flower: [206, 17, 38],
    wing: [233, 236, 240],
    wingLow: [198, 204, 212],
    engine: [240, 242, 245],
    inlet: [58, 64, 72],
    radome: [176, 183, 191],
    glass: [32, 44, 60],
    gear: [120, 126, 134],
  },
  // 出厂白（无航司），作为没有涂装时的默认
  house: {
    body: [244, 246, 248],
    belly: [210, 216, 224],
    band: [140, 148, 158],
    tail: [140, 148, 158],
    flower: [160, 160, 160],
    wing: [230, 233, 237],
    wingLow: [196, 202, 210],
    engine: [238, 240, 243],
    inlet: [60, 66, 74],
    radome: [172, 179, 187],
    glass: [34, 46, 62],
    gear: [118, 124, 132],
  },
};
const DEFAULT_EXTRAS = {
  wing: [233, 236, 240],
  wingLow: [198, 204, 212],
  engine: [240, 242, 245],
  inlet: [58, 64, 72],
  radome: [176, 183, 191],
  glass: [32, 44, 60],
  gear: [120, 126, 134],
};

let P = PALETTES[scheme] || PALETTES.csn;
if (paletteFile && paletteCode) {
  const all = JSON.parse(fs.readFileSync(paletteFile, "utf8"));
  const entry = all[paletteCode];
  if (!entry) {
    console.error(`palette has no code: ${paletteCode}`);
    process.exit(1);
  }
  P = { ...DEFAULT_EXTRAS, ...entry };
}

const srgb2lin = (c) => {
  const s = c / 255;
  return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
};
const L = (rgb) => [srgb2lin(rgb[0]), srgb2lin(rgb[1]), srgb2lin(rgb[2]), 1];
const mix = (a, b, t) => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
];
const smooth = (t) => Math.min(1, Math.max(0, t));

// ---------- 读 GLB ----------
const raw = fs.readFileSync(inPath);
if (raw.readUInt32LE(0) !== 0x46546c67) throw new Error("not a glb");
const jsonLen = raw.readUInt32LE(12);
const gltf = JSON.parse(raw.subarray(20, 20 + jsonLen).toString("utf8"));
let off = 20 + jsonLen;
let bin = Buffer.alloc(0);
while (off < raw.length) {
  const len = raw.readUInt32LE(off);
  const type = raw.readUInt32LE(off + 4);
  if (type === 0x004e4942) bin = Buffer.from(raw.subarray(off + 8, off + 8 + len));
  off += 8 + len;
}

// ---------- 读 accessor ----------
const COMP = { 5120: [Int8Array, 1], 5121: [Uint8Array, 1], 5122: [Int16Array, 2], 5123: [Uint16Array, 2], 5125: [Uint32Array, 4], 5126: [Float32Array, 4] };
const NUM = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };

function readAccessor(i, { asFloat = true } = {}) {
  const a = gltf.accessors[i];
  const n = NUM[a.type];
  const [Ctor, csize] = COMP[a.componentType];
  const bv = gltf.bufferViews[a.bufferView];
  const stride = bv.byteStride || n * csize;
  const base = (bv.byteOffset || 0) + (a.byteOffset || 0);
  const out = new Float64Array(a.count * n);
  for (let v = 0; v < a.count; v++) {
    for (let c = 0; c < n; c++) {
      const o = base + v * stride + c * csize;
      let val = new Ctor(bin.buffer, bin.byteOffset + o, 1)[0];
      if (a.normalized && a.componentType !== 5126) {
        const div = a.componentType === 5121 ? 255 : a.componentType === 5123 ? 65535 : a.componentType === 5122 ? 32767 : 127;
        val = Math.max(val / div, -1);
      }
      out[v * n + c] = asFloat ? val : val;
    }
  }
  return { data: out, n, count: a.count };
}

// ---------- 节点世界矩阵 ----------
const mul = (A, B) => {
  const R = new Array(16).fill(0);
  for (let r = 0; r < 4; r++)
    for (let c = 0; c < 4; c++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += A[k * 4 + r] * B[c * 4 + k];
      R[c * 4 + r] = s;
    }
  return R;
};
const ident = () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const trs = (node) => {
  if (node.matrix) return node.matrix.slice();
  const t = node.translation || [0, 0, 0];
  const r = node.rotation || [0, 0, 0, 1];
  const s = node.scale || [1, 1, 1];
  const [x, y, z, w] = r;
  const m = [
    (1 - 2 * (y * y + z * z)) * s[0], 2 * (x * y + z * w) * s[0], 2 * (x * z - y * w) * s[0], 0,
    2 * (x * y - z * w) * s[1], (1 - 2 * (x * x + z * z)) * s[1], 2 * (y * z + x * w) * s[1], 0,
    2 * (x * z + y * w) * s[2], 2 * (y * z - x * w) * s[2], (1 - 2 * (x * x + y * y)) * s[2], 0,
    t[0], t[1], t[2], 1,
  ];
  return m;
};
const apply = (M, p) => [
  M[0] * p[0] + M[4] * p[1] + M[8] * p[2] + M[12],
  M[1] * p[0] + M[5] * p[1] + M[9] * p[2] + M[13],
  M[2] * p[0] + M[6] * p[1] + M[10] * p[2] + M[14],
];

const nodeWorld = new Array(gltf.nodes.length).fill(null);
function walk(idx, parent) {
  const node = gltf.nodes[idx];
  const world = mul(parent, trs(node));
  nodeWorld[idx] = world;
  (node.children || []).forEach((c) => walk(c, world));
}
for (const scene of gltf.scenes || [{ nodes: gltf.scenes?.[0]?.nodes || [] }]) {
  (scene.nodes || []).forEach((n) => walk(n, ident()));
}
// 兜底：未被场景引用的节点
gltf.nodes.forEach((n, i) => { if (!nodeWorld[i]) nodeWorld[i] = ident(); });

// ---------- 机体包围盒（用于归一化各类区域判断） ----------
let bbMin = [1e9, 1e9, 1e9], bbMax = [-1e9, -1e9, -1e9];
const primPos = new Map(); // meshIndex -> {primIndex -> worldPositions}
gltf.meshes.forEach((mesh, mi) => {
  const owner = gltf.nodes.find((n, ni) => n.mesh === mi && nodeWorld[ni]);
  const W = owner ? nodeWorld[gltf.nodes.indexOf(owner)] : ident();
  mesh.primitives.forEach((prim, pi) => {
    const pos = readAccessor(prim.attributes.POSITION);
    const wp = new Float64Array(pos.count * 3);
    for (let i = 0; i < pos.count; i++) {
      const p = apply(W, [pos.data[i * 3], pos.data[i * 3 + 1], pos.data[i * 3 + 2]]);
      wp[i * 3] = p[0]; wp[i * 3 + 1] = p[1]; wp[i * 3 + 2] = p[2];
      bbMin = [Math.min(bbMin[0], p[0]), Math.min(bbMin[1], p[1]), Math.min(bbMin[2], p[2])];
      bbMax = [Math.max(bbMax[0], p[0]), Math.max(bbMax[1], p[1]), Math.max(bbMax[2], p[2])];
    }
    if (!primPos.has(mi)) primPos.set(mi, new Map());
    primPos.get(mi).set(pi, { wp, count: pos.count });
  });
});
const span = [bbMax[0] - bbMin[0], bbMax[1] - bbMin[1], bbMax[2] - bbMin[2]];
const bodyR = Math.max(span[1], span[2]) / 2; // 机身近似半径

// ---------- 逐顶点上色 ----------
const C_BODY = L(P.body), C_BELLY = L(P.belly), C_BAND = L(P.band), C_TAIL = L(P.tail);
const C_FLOWER = L(P.flower), C_WING = L(P.wing), C_WINGLOW = L(P.wingLow), C_ENG = L(P.engine);
const C_INLET = L(P.inlet), C_RADOME = L(P.radome), C_GLASS = L(P.glass), C_GEAR = L(P.gear);

// 涂装版式：wide=南航式大面积机腹色块；line=国航/东航式白身细腰线
const STYLE = P.style === "line" ? "line" : "wide";

function colorAt(x, y, z) {
  const absZ = Math.abs(z);
  const tTail = smooth((28.2 - x) / 63.2); // 0=机头 1=机尾
  const NOSE = 25.4, TAILX = -23.5;

  // 1) 垂尾（尾段高位）整片航司色 + 徽记色圆斑
  if (x < TAILX && y > 1.0) {
    const d = Math.hypot(x + 29.0, y - 6.6);
    if (d < 1.45) return mix(C_TAIL, C_FLOWER, 0.95);
    return C_TAIL;
  }
  // 2) 机翼平面（展向远端、竖向薄）
  if (absZ > 9 && Math.abs(y) < 1.6) {
    if (absZ > 26.0) return C_BAND; // 翼梢小翼
    return y >= 0 ? C_WING : mix(C_WING, C_WINGLOW, 0.5);
  }
  // 3) 发动机短舱（吊在机翼下、离机身 7~12.5m）
  if (absZ > 7 && absZ < 12.5 && y < -1.2) {
    if (y < -3.1) return C_INLET;
    return C_ENG;
  }
  // 4) 机头：驾驶舱风挡 + 雷达罩
  if (x > NOSE) {
    if (y > 0.5 && y < 2.1 && absZ < 1.8) return C_GLASS;
    return C_RADOME;
  }
  if (STYLE === "line") {
    // 5L) 白身 + 细腰线（窗下沿）+ 浅灰机腹
    const lineY = 0.15 + 0.35 * smooth((tTail - 0.55) / 0.45);
    const half = 0.42;
    const d = Math.abs(y - lineY);
    if (y < -2.35 && absZ < 3.6) return mix(C_BELLY, C_BODY, 0.35);
    if (d < half) return C_BAND;
    if (d < half + 0.35) return mix(C_BAND, C_BODY, (d - half) / 0.35);
    return C_BODY;
  }
  // 5W) 机身：下缘"飘带"分界线，从机头低位爬升到机尾高位
  const up = smooth((tTail - 0.42) / 0.58); // 0..1 后段加速抬升
  const yb = -2.15 + 4.55 * up; // 分界高度
  const soft = 1.15;
  if (y < yb) return C_BAND;
  if (y < yb + soft) return mix(C_BAND, C_BODY, (y - yb) / soft);
  // 机腹极低处略带浅灰（近地阴影感）
  if (y < -2.6 && absZ < 3.6) return mix(C_BODY, C_BELLY, 0.45);
  return C_BODY;
}

// ---------- 追加 COLOR_0 ----------
const newViews = [];
const newBufParts = [];
let appendOffset = bin.length;
const align4 = () => { const pad = (4 - (appendOffset % 4)) % 4; if (pad) { newBufParts.push(Buffer.alloc(pad)); appendOffset += pad; } };

for (const [mi, prims] of primPos) {
  const mesh = gltf.meshes[mi];
  // 判断部件类别
  const all = [...prims.values()];
  let mn = [1e9, 1e9, 1e9], mx = [-1e9, -1e9, -1e9];
  for (const { wp, count } of all)
    for (let i = 0; i < count; i++)
      for (let c = 0; c < 3; c++) {
        const v = wp[i * 3 + c];
        mn[c] = Math.min(mn[c], v); mx[c] = Math.max(mx[c], v);
      }
  const ext = [mx[0] - mn[0], mx[1] - mn[1], mx[2] - mn[2]];
  const isWing = ext[2] > span[2] * 0.5 && ext[1] < span[1] * 0.10;
  const isTail = ext[1] > span[1] * 0.30 && ext[0] < span[0] * 0.22 && mx[0] < bbMax[0] - span[0] * 0.55;
  const isEngine = ext[0] > span[0] * 0.03 && ext[0] < span[0] * 0.14 && Math.abs((mn[2] + mx[2]) / 2) > span[2] * 0.18 && (mn[1] + mx[1]) / 2 < 0;
  const isFuselage = ext[0] > span[0] * 0.35;

  for (const [pi, { wp, count }] of prims) {
    const prim = mesh.primitives[pi];
    const colors = Buffer.alloc(count * 4);
    for (let i = 0; i < count; i++) {
      const c = colorAt(wp[i * 3], wp[i * 3 + 1], wp[i * 3 + 2]);
      colors[i * 4] = Math.round(Math.min(1, Math.max(0, c[0])) * 255);
      colors[i * 4 + 1] = Math.round(Math.min(1, Math.max(0, c[1])) * 255);
      colors[i * 4 + 2] = Math.round(Math.min(1, Math.max(0, c[2])) * 255);
      colors[i * 4 + 3] = 255;
    }
    align4();
    const viewIndex = gltf.bufferViews.length;
    gltf.bufferViews.push({ buffer: 0, byteOffset: appendOffset, byteLength: count * 4, target: 34962 });
    newBufParts.push(colors);
    appendOffset += count * 4;
    gltf.accessors.push({ bufferView: viewIndex, componentType: 5121, normalized: true, count, type: "VEC4" });
    prim.attributes.COLOR_0 = gltf.accessors.length - 1;
  }
}

// 材质：纯白基色 × 顶点色，禁用贴图，双面
for (const mat of gltf.materials || []) {
  mat.pbrMetallicRoughness = { baseColorFactor: [1, 1, 1, 1], metallicFactor: 0.0, roughnessFactor: 0.92 };
  delete mat.pbrMetallicRoughness.baseColorTexture;
  delete mat.normalTexture;
  delete mat.occlusionTexture;
  delete mat.emissiveTexture;
  mat.doubleSided = true;
  if (mat.extensions) delete mat.extensions;
}
if (gltf.images) gltf.images = [];
if (gltf.textures) gltf.textures = [];
if (gltf.samplers) gltf.samplers = [];

// ---------- 重新打包 ----------
const newBin = Buffer.concat([bin, Buffer.concat(newBufParts)]);
const binPad = (4 - (newBin.length % 4)) % 4;
const binFinal = Buffer.concat([newBin, Buffer.alloc(binPad)]);

const jsonStr = Buffer.from(JSON.stringify(gltf));
const jsonPad = (4 - (jsonStr.length % 4)) % 4;
const jsonFinal = Buffer.concat([jsonStr, Buffer.alloc(jsonPad, 0x20)]);

const header = Buffer.alloc(12);
header.writeUInt32LE(0x46546c67, 0);
header.writeUInt32LE(2, 4);
header.writeUInt32LE(12 + 8 + jsonFinal.length + 8 + binFinal.length, 8);

const jHead = Buffer.alloc(8);
jHead.writeUInt32LE(jsonFinal.length, 0);
jHead.writeUInt32LE(0x4e4f534a, 4);

const bHead = Buffer.alloc(8);
bHead.writeUInt32LE(binFinal.length, 0);
bHead.writeUInt32LE(0x004e4942, 4);

fs.writeFileSync(outPath, Buffer.concat([header, jHead, jsonFinal, bHead, binFinal]));
console.log(
  JSON.stringify({
    out: outPath,
    scheme,
    mb: +(fs.statSync(outPath).size / 1048576).toFixed(2),
    bbox: { min: bbMin.map((v) => +v.toFixed(2)), max: bbMax.map((v) => +v.toFixed(2)) },
    meshes: gltf.meshes.length,
  })
);
