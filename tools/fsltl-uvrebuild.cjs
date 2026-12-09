const fs = require("fs");
const argv = process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith("--")));
const FLIPU = flags.has("--flipu");
const FLIPV = flags.has("--flipv");
const SWAP = flags.has("--swap-lr");
const inPath = argv[0];
const outPath = argv[1];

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

let zMin = 1e9, zMax = -1e9, yMin = 1e9, yMax = -1e9, xMax = 0;
g.meshes.forEach((m) => m.primitives.forEach((pr) => {
  if (pr.attributes.POSITION === undefined) return;
  for (const q of readVec(pr.attributes.POSITION)) {
    zMin = Math.min(zMin, q[2]); zMax = Math.max(zMax, q[2]);
    yMin = Math.min(yMin, q[1]); yMax = Math.max(yMax, q[1]);
    xMax = Math.max(xMax, Math.abs(q[0]));
  }
}));

const R = {
  bodyL: { u0: 0.000, u1: 0.654, v0: 0.625, v1: 0.740 },
  bodyR: { u0: 0.000, u1: 0.654, v0: 0.500, v1: 0.615 },
  vtail: { u0: 0.660, u1: 0.795, v0: 0.750, v1: 0.990 },
  wing:  { u0: 0.000, u1: 0.654, v0: 0.360, v1: 0.485 },
  eng:   { u0: 0.660, u1: 0.830, v0: 0.360, v1: 0.720 },
};
const c01 = (t) => (t < 0 ? 0 : t > 1 ? 1 : t);

function classify(p, nx) {
  const x = p[0], y = p[1], z = p[2];
  const ax = Math.abs(x);
  if (ax > 3.4 && ax < 7.0 && y < -1.45 && z > -6.5 && z < 4.5) return "eng";
  if (z < -16.6 && y > 1.35) return "vtail";
  if (z < -14.8 && y <= 1.35 && ax > 1.0) return "wing";
  if (ax > 6.4) return "wing";
  if (ax > 2.9 && z > -8.5) return "wing";
  if (z < -16.6) return "vtail";
  const isLeft = nx < 0;
  const left = SWAP ? !isLeft : isLeft;
  return left ? "bodyL" : "bodyR";
}

let bYmin = 1e9, bYmax = -1e9;
g.meshes.forEach((m) => m.primitives.forEach((pr) => {
  if (pr.attributes.POSITION === undefined) return;
  const pos = readVec(pr.attributes.POSITION);
  const nrm = pr.attributes.NORMAL !== undefined ? readVec(pr.attributes.NORMAL) : null;
  for (let i = 0; i < pos.length; i++) {
    const q = pos[i], c = classify(q, nrm ? nrm[i][0] : 0);
    if (c !== "bodyL" && c !== "bodyR") continue;
    bYmin = Math.min(bYmin, q[1]); bYmax = Math.max(bYmax, q[1]);
  }
}));
console.log("bounds", JSON.stringify({ xMax: +xMax.toFixed(2), yMin: +yMin.toFixed(2), yMax: +yMax.toFixed(2), zMin: +zMin.toFixed(2), zMax: +zMax.toFixed(2) }));
console.log("bodyY", +bYmin.toFixed(2), +bYmax.toFixed(2));

const stats = {};
let touched = 0;
g.meshes.forEach((m) => m.primitives.forEach((pr) => {
  const uvIdx = pr.attributes.TEXCOORD_0;
  if (uvIdx === undefined || pr.attributes.POSITION === undefined) return;
  const pos = readVec(pr.attributes.POSITION);
  const nrm = pr.attributes.NORMAL !== undefined ? readVec(pr.attributes.NORMAL) : null;
  const uvA = accInfo(uvIdx);
  if (uvA.a.componentType !== 5126) return;
  for (let i = 0; i < pos.length; i++) {
    const p = pos[i];
    const cls = classify(p, nrm ? nrm[i][0] : 0);
    const r = R[cls];
    if (!r) { console.warn("未定义类别", cls); continue; }
    stats[cls] = (stats[cls] || 0) + 1;
    let u, v;
    if (cls === "vtail") {
      let tz = c01((p[2] - zMin) / (-16.6 - zMin)); if (FLIPU) tz = 1 - tz;
      u = r.u0 + tz * (r.u1 - r.u0);
      let ty = c01((p[1] - 1.2) / (yMax - 1.2)); if (FLIPV) ty = 1 - ty;
      v = r.v0 + ty * (r.v1 - r.v0);
    } else if (cls === "wing") {
      let tx = c01((Math.abs(p[0]) - 2.6) / (xMax - 2.6)); if (FLIPU) tx = 1 - tx;
      u = r.u0 + tx * (r.u1 - r.u0);
      let tz = c01((p[2] + 8.0) / 12.0); if (FLIPV) tz = 1 - tz;
      v = r.v0 + tz * (r.v1 - r.v0);
    } else if (cls === "eng") {
      let tz = c01((p[2] + 6.0) / 10.0); if (FLIPU) tz = 1 - tz;
      u = r.u0 + tz * (r.u1 - r.u0);
      const cy = -1.55;
      const ang = Math.atan2(p[1] - cy, Math.abs(p[0]) - 5);
      let ta = c01((ang + Math.PI) / (2 * Math.PI)); if (FLIPV) ta = 1 - ta;
      v = r.v0 + ta * (r.v1 - r.v0) * 0.5;
    } else {
      let tu = c01((zMax - p[2]) / (zMax - zMin));
      if (FLIPU) tu = 1 - tu;
      // G1：图集带左端(u<0.14)是机头俯视/风挡素材，机身侧面用不到；机头段拉回中段纯白区
      const headT = c01((0.14 - tu) / 0.14);
      const hs = headT * headT * (3 - 2 * headT);
      tu = (0.14 + tu * 0.86) * (1 - hs) + (0.22 + 0.06 * (1 - tu)) * hs;
      u = r.u0 + tu * (r.u1 - r.u0);
      let tv = c01((p[1] - bYmin) / (bYmax - bYmin)); if (FLIPV) tv = 1 - tv;
      // G1：机头段(前 12% 机身)把 v 压到实测纯白区 v0.768-0.790（tv 0.62-0.80），渐进过渡到中段 0.12-0.88
      const tzHead = c01((zMax - p[2]) / (zMax - zMin));
      const headRaw = c01((0.16 - tzHead) / 0.16);
      const head = headRaw * headRaw * (3 - 2 * headRaw);
      const span = 0.76 - head * 0.68;
      tv = 0.12 + head * 0.50 + tv * span;
      v = r.v0 + tv * (r.v1 - r.v0);
    }
    const addr = uvA.base + i * uvA.stride;
    bin.writeFloatLE(u, addr);
    bin.writeFloatLE(v, addr + 4);
    touched++;
  }
}));
console.log("stats", JSON.stringify(stats), "touched", touched);

function padTo4(b, fill) { const r = b.length % 4; return r === 0 ? b : Buffer.concat([b, Buffer.alloc(4 - r, fill)]); }
const js = padTo4(Buffer.from(JSON.stringify(g), "utf8"), 0x20);
const bs = padTo4(bin, 0);
const total = 12 + 8 + js.length + 8 + bs.length;
const head = Buffer.alloc(12);
head.writeUInt32LE(0x46546c67, 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(total, 8);
const jh = Buffer.alloc(8); jh.writeUInt32LE(js.length, 0); jh.writeUInt32LE(0x4e4f534a, 4);
const bh = Buffer.alloc(8); bh.writeUInt32LE(bs.length, 0); bh.writeUInt32LE(0x004e4942, 4);
fs.writeFileSync(outPath, Buffer.concat([head, jh, js, bh, bs]));
console.log("wrote", outPath, (total / 1048576).toFixed(2) + "MB", "animations=" + (g.animations || []).length, "nodes=" + (g.nodes || []).length, "meshes=" + g.meshes.length);









