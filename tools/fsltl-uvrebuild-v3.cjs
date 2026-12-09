// fsltl-uvrebuild-v2.cjs —— 按 mesh 分组 + 按部件投影 + 按左右拆 primitive
// 对照清单：按部件投影拆primitive方案-Agent版-20261130.md
// 铁律：不动 node / animations / 材质；只在同一 mesh 内把一个 primitive 拆成多个
const fs = require("fs");
const inPath = process.argv[2];
const outPath = process.argv[3];
if (!inPath || !outPath) {
  console.error("usage: node fsltl-uvrebuild-v2.cjs <in.glb> <out.glb>");
  process.exit(2);
}

const buf = fs.readFileSync(inPath);
let off = 12, json = null, bin = null;
while (off < buf.length) {
  const len = buf.readUInt32LE(off), type = buf.readUInt32LE(off + 4);
  const d = buf.subarray(off + 8, off + 8 + len);
  if (type === 0x4e4f534a) json = JSON.parse(d.toString("utf8"));
  else if (type === 0x004e4942) bin = Buffer.from(d);
  off += 8 + len;
}
const g = json;

const CT = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const NC = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
const RD = { 5120: "readInt8", 5121: "readUInt8", 5122: "readInt16LE", 5123: "readUInt16LE", 5125: "readUInt32LE", 5126: "readFloatLE" };

function accInfo(ai) {
  const a = g.accessors[ai], bv = g.bufferViews[a.bufferView];
  const nc = NC[a.type], cs = CT[a.componentType];
  return { a, nc, cs, stride: bv.byteStride || nc * cs, base: (bv.byteOffset || 0) + (a.byteOffset || 0), fn: RD[a.componentType], count: a.count };
}
function readVec(ai) {
  const o = accInfo(ai), out = [];
  for (let i = 0; i < o.count; i++) {
    const p = o.base + i * o.stride, r = [];
    for (let c = 0; c < o.nc; c++) r.push(bin[o.fn](p + c * o.cs));
    out.push(r);
  }
  return out;
}
function readIdx(ai) {
  const o = accInfo(ai), out = new Array(o.count);
  for (let i = 0; i < o.count; i++) out[i] = bin[o.fn](o.base + i * o.stride);
  return out;
}

// ---------- 实测边界（清单 §3.0 要求 bYmin/bYmax 由脚本实测） ----------
let zMin = 1e9, zMax = -1e9, yMin = 1e9, yMax = -1e9, xMax = 0, yMaxVtail = -1e9;
g.meshes.forEach((m) => m.primitives.forEach((pr) => {
  if (pr.attributes.POSITION === undefined) return;
  for (const q of readVec(pr.attributes.POSITION)) {
    zMin = Math.min(zMin, q[2]); zMax = Math.max(zMax, q[2]);
    yMin = Math.min(yMin, q[1]); yMax = Math.max(yMax, q[1]);
    xMax = Math.max(xMax, Math.abs(q[0]));
    if (q[2] < -16.6 && q[1] > 1.35) yMaxVtail = Math.max(yMaxVtail, q[1]);
  }
}));
if (yMaxVtail < -1e8) yMaxVtail = yMax;

// ---------- 清单 §2.1 base(cls)：bodyL/bodyR 合并为 body ----------
function base(p, nx) {
  const y = p[1], z = p[2], ax = Math.abs(p[0]);
  if (ax > 3.4 && ax < 7.0 && y < -1.45 && z > -6.5 && z < 4.5) return "eng";
  if (z < -16.6 && y > 2.6) return "vtail";
  if (z < -14.8 && y <= 1.35 && ax > 1.0) return "wing";
  if (ax > 6.4) return "wing";
  if (ax > 2.9 && z > -8.5) return "wing";
  if (z < -16.6) return "vtail";
  return "body";
}

// ---------- 清单 §3.0 目标矩形 ----------
const R = {
  bodyL: { u0: 0.000, u1: 0.654, v0: 0.625, v1: 0.740 },
  bodyR: { u0: 0.000, u1: 0.654, v0: 0.500, v1: 0.615 },
  wing:  { u0: 0.000, u1: 0.654, v0: 0.360, v1: 0.485 },
  eng:   { u0: 0.660, u1: 0.830, v0: 0.360, v1: 0.720 },
  vtail: { u0: 0.660, u1: 0.795, v0: 0.750, v1: 0.990 },
};
const c01 = (t) => (t < 0 ? 0 : t > 1 ? 1 : t);
const ORDER = ["body:L", "body:R", "wing:L", "wing:R", "eng:L", "eng:R", "vtail:C"];

// ---------- bYmin/bYmax：只在 base()==="body" 的顶点上实测 ----------
let bYmin = 1e9, bYmax = -1e9, bodies = 0;
g.meshes.forEach((m) => m.primitives.forEach((pr) => {
  if (pr.attributes.POSITION === undefined) return;
  const pos = readVec(pr.attributes.POSITION);
  const nrm = pr.attributes.NORMAL !== undefined ? readVec(pr.attributes.NORMAL) : null;
  for (let i = 0; i < pos.length; i++) {
    const q = pos[i];
    if (base(q, nrm ? nrm[i][0] : 0) !== "body") continue;
    bodies++;
    bYmin = Math.min(bYmin, q[1]); bYmax = Math.max(bYmax, q[1]);
  }
}));
console.log("bounds", JSON.stringify({ xMax: +xMax.toFixed(2), yMin: +yMin.toFixed(2), yMax: +yMax.toFixed(2), yMaxVtail: +yMaxVtail.toFixed(2), zMin: +zMin.toFixed(2), zMax: +zMax.toFixed(2) }));
console.log("bodyY", +bYmin.toFixed(2), +bYmax.toFixed(2), "bodyVerts", bodies);

// ---------- buffer 追加器 ----------
const chunks = [bin];
let total = bin.length;
function addBufferView(data) {
  const pad = (4 - (total % 4)) % 4;
  if (pad) { chunks.push(Buffer.alloc(pad)); total += pad; }
  const byteOffset = total;
  chunks.push(data); total += data.length;
  g.bufferViews.push({ buffer: 0, byteOffset, byteLength: data.length });
  return g.bufferViews.length - 1;
}
function addAccessor(arr, type, componentType, nc, extra) {
  const data = Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength);
  const bv = addBufferView(Buffer.from(data));
  const acc = { bufferView: bv, componentType, count: arr.length / nc, type };
  if (extra) Object.assign(acc, extra);
  g.accessors.push(acc);
  return g.accessors.length - 1;
}

// ---------- 4.2 vtail 真实 z 跨度：全局扫 base==="vtail" 且 y>2.6 的顶点，禁止写死 ----------
// 注：vtail 被拆到多个 mesh，若在组内扫会遇到"全是尾锥、无高处垂尾"的空组 → 必须全局一次
let zMinV = Infinity, zMaxV = -Infinity;
g.meshes.forEach((m) => m.primitives.forEach((pr) => {
  if (pr.attributes.POSITION === undefined) return;
  for (const p of readVec(pr.attributes.POSITION)) {
    if (base(p, 0) === "vtail" && p[1] > 2.6) {
      if (p[2] < zMinV) zMinV = p[2];
      if (p[2] > zMaxV) zMaxV = p[2];
    }
  }
}));
if (!(zMaxV > zMinV)) throw new Error("invalid vtail z span");
// 同理：真垂尾 y 也须实测（实测 3.61-8.41，若按 1.2 起算只会采到凤凰上部）
let yMinV = Infinity, yMaxVe = -Infinity;
g.meshes.forEach((m) => m.primitives.forEach((pr) => {
  if (pr.attributes.POSITION === undefined) return;
  for (const p of readVec(pr.attributes.POSITION)) {
    if (base(p, 0) === "vtail" && p[1] > 2.6) {
      if (p[1] < yMinV) yMinV = p[1];
      if (p[1] > yMaxVe) yMaxVe = p[1];
    }
  }
}));
if (!(yMaxVe > yMinV)) throw new Error("invalid vtail y span");
console.log("vtail y span", +yMinV.toFixed(3), +yMaxVe.toFixed(3), "delta", +(yMaxVe - yMinV).toFixed(3));
console.log("vtail z span", +zMinV.toFixed(3), +zMaxV.toFixed(3), "delta", +(zMaxV - zMinV).toFixed(3));

// ---------- 清单 §2.2 side(tri) / §2.3 组键 ----------
const gstats = {};
let triTotal = 0, vOrig = 0, vNew = 0, primOut = 0, primIn = 0;

g.meshes.forEach((mesh) => {
  const newPrims = [];
  mesh.primitives.forEach((pr) => {
    primIn++;
    const P = readVec(pr.attributes.POSITION);
    const N = pr.attributes.NORMAL !== undefined ? readVec(pr.attributes.NORMAL) : null;
    const TG = pr.attributes.TANGENT !== undefined ? readVec(pr.attributes.TANGENT) : null;
    const UV = readVec(pr.attributes.TEXCOORD_0);
    const IDX = readIdx(pr.indices);
    vOrig += P.length;

    const clsOf = P.map((p, i) => base(p, N ? N[i][0] : 0));
    const groups = {};
    for (let t = 0; t < IDX.length; t += 3) {
      const i0 = IDX[t], i1 = IDX[t + 1], i2 = IDX[t + 2];
      const votes = {};
      [i0, i1, i2].forEach((i) => { votes[clsOf[i]] = (votes[clsOf[i]] || 0) + 1; });
      let best = "body", bc = -1;
      for (const k in votes) if (votes[k] > bc) { bc = votes[k]; best = k; }
      const cx = (P[i0][0] + P[i1][0] + P[i2][0]) / 3;
      let side;
      if (cx < -0.05) side = "L";
      else if (cx > 0.05) side = "R";
      else {
        const nx = ((N ? N[i0][0] : 0) + (N ? N[i1][0] : 0) + (N ? N[i2][0] : 0)) / 3;
        side = nx < 0 ? "L" : "R";
      }
      const key = best === "vtail" ? "vtail:C" : best + ":" + side;
      (groups[key] || (groups[key] = [])).push(t);
    }

    ORDER.forEach((key) => {
      const tris = groups[key];
      if (!tris || !tris.length) return;
      const map = new Map();
      const nP = [], nN = [], nT = [], nUV = [], nI = [];
      let cnt = 0;
      tris.forEach((t) => {
        for (let k = 0; k < 3; k++) {
          const oi = IDX[t + k];
          let ni = map.get(oi);
          if (ni === undefined) {
            ni = cnt++; map.set(oi, ni);
            nP.push(P[oi]); nUV.push(UV[oi]);
            if (N) nN.push(N[oi]);
            if (TG) nT.push(TG[oi]);
          }
          nI.push(ni);
        }
      });

      const part = key.slice(0, key.indexOf(":"));
      const side = key.slice(key.indexOf(":") + 1);
      const rk = part === "body" ? (side === "L" ? "bodyL" : "bodyR") : part;
      const r = R[rk];


      for (let i = 0; i < nP.length; i++) {
        const p = nP[i];
        let u, v;
        if (part === "body") {
          // 3.1 机身侧视
          let tu = c01((zMax - p[2]) / (zMax - zMin));
          const headT = c01((0.14 - tu) / 0.14);
          const hs = headT * headT * (3 - 2 * headT);
          tu = (0.14 + tu * 0.86) * (1 - hs) + (0.22 + 0.06 * (1 - tu)) * hs;
          // B.1 实测结论：图集 bodyR 带已是 bodyL 的水平镜像，UV 再加 1-tu 会双重翻转
          // → 右舷文字退回镜像（A 失败）。故此处不翻，与 v2 已验证基线一致。
          u = r.u0 + tu * (r.u1 - r.u0);
          let tv = c01((p[1] - bYmin) / (bYmax - bYmin));
          const tzH = c01((zMax - p[2]) / (zMax - zMin));
          const hr = c01((0.16 - tzH) / 0.16);
          const head = hr * hr * (3 - 2 * hr);
          tv = 0.12 + head * 0.50 + tv * (0.76 - head * 0.68);
          v = r.v0 + tv * (r.v1 - r.v0);
        } else if (part === "wing") {
          // 3.2 机翼俯视
          const tx = c01((Math.abs(p[0]) - 2.6) / (xMax - 2.6));
          const tz = c01((p[2] + 8.0) / 12.0);
          u = r.u0 + tx * (r.u1 - r.u0);
          v = r.v0 + tz * (r.v1 - r.v0);
        } else if (part === "vtail") {
          // 3.3 垂尾侧视（tz 分母用 4.2 实测真实跨度，不再写死 -16.6）
          const tz = c01((p[2] - zMinV) / (zMaxV - zMinV));
          // 【3 红即停后回退】y 归一化实测跨度过窄（8.15-8.41，仅 0.259），会把凤凰压到倒置错位；
          // 改用 v4 首版映射：凤凰完整，代价是根部残留细红纹（已记录为 S5 未过项）
          const ty = c01((p[1] - 1.2) / (yMaxVtail - 1.2));
          const tyAdj = p[1] < 2.6 ? ty * 0.045 : 0.05 + ty * 0.95;
          u = r.u0 + tz * (r.u1 - r.u0);
          v = r.v0 + tyAdj * (r.v1 - r.v0);
        } else {
          // 3.4 发动机圆柱展开
          const tz = c01((p[2] + 6.0) / 10.0);
          const ang = Math.atan2(p[1] + 1.55, Math.abs(p[0]) - 5);
          const ta = c01((ang + Math.PI) / (2 * Math.PI));
          u = r.u0 + tz * (r.u1 - r.u0);
          v = r.v0 + ta * (r.v1 - r.v0) * 0.5;
        }
        nUV[i] = [u, v];
      }

      // ---- 写 accessor ----
      const f3 = new Float32Array(nP.length * 3);
      const mn = [1e9, 1e9, 1e9], mx = [-1e9, -1e9, -1e9];
      for (let i = 0; i < nP.length; i++) {
        for (let c = 0; c < 3; c++) {
          const val = nP[i][c];
          f3[i * 3 + c] = val;
          if (val < mn[c]) mn[c] = val;
          if (val > mx[c]) mx[c] = val;
        }
      }
      const attrs = {
        POSITION: addAccessor(f3, "VEC3", 5126, 3, { min: mn, max: mx }),
      };
      if (N) {
        const f = new Float32Array(nN.length * 3);
        for (let i = 0; i < nN.length; i++) for (let c = 0; c < 3; c++) f[i * 3 + c] = nN[i][c];
        attrs.NORMAL = addAccessor(f, "VEC3", 5126, 3);
      }
      if (TG) {
        const f = new Float32Array(nT.length * 4);
        for (let i = 0; i < nT.length; i++) for (let c = 0; c < 4; c++) f[i * 4 + c] = nT[i][c];
        attrs.TANGENT = addAccessor(f, "VEC4", 5126, 4);
      }
      const f2 = new Float32Array(nUV.length * 2);
      for (let i = 0; i < nUV.length; i++) { f2[i * 2] = nUV[i][0]; f2[i * 2 + 1] = nUV[i][1]; }
      attrs.TEXCOORD_0 = addAccessor(f2, "VEC2", 5126, 2);

      const idxArr = cnt < 65536 ? new Uint16Array(nI) : new Uint32Array(nI);
      const idxAcc = addAccessor(idxArr, "SCALAR", cnt < 65536 ? 5123 : 5125, 1);

      const np = { attributes: attrs, indices: idxAcc, material: pr.material, mode: pr.mode === undefined ? 4 : pr.mode };
      newPrims.push(np);
      primOut++;
      triTotal += tris.length;
      vNew += cnt;
      gstats[key] = gstats[key] || { verts: 0, tris: 0 };
      gstats[key].verts += cnt;
      gstats[key].tris += tris.length;
    });
  });
  mesh.primitives = newPrims;
});

console.log("groups", JSON.stringify(gstats));
console.log("prim", primIn, "->", primOut, "| tri", triTotal, "| verts", vOrig, "->", vNew);
console.log("bodyR u-flip compensation (B.1 opt A): OFF (kept, no UV flip)");

// ---------- 输出 ----------
g.buffers[0].byteLength = total;
g.images[0].uri = "../tex/a320_atlas_v3.png";

function padTo4(b, fill) { const r = b.length % 4; return r === 0 ? b : Buffer.concat([b, Buffer.alloc(4 - r, fill)]); }
const js = padTo4(Buffer.from(JSON.stringify(g), "utf8"), 0x20);
const bs = padTo4(Buffer.concat(chunks), 0);
const tot = 12 + 8 + js.length + 8 + bs.length;
const head = Buffer.alloc(12);
head.writeUInt32LE(0x46546c67, 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(tot, 8);
const jh = Buffer.alloc(8); jh.writeUInt32LE(js.length, 0); jh.writeUInt32LE(0x4e4f534a, 4);
const bh = Buffer.alloc(8); bh.writeUInt32LE(bs.length, 0); bh.writeUInt32LE(0x004e4942, 4);
fs.writeFileSync(outPath, Buffer.concat([head, jh, js, bh, bs]));
console.log("wrote", outPath, (tot / 1048576).toFixed(2) + "MB", "animations=" + (g.animations || []).length, "nodes=" + (g.nodes || []).length, "meshes=" + g.meshes.length);




