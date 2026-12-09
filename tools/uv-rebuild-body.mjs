import fs from 'node:fs';

const glbPath = process.argv[2];
const outPath = process.argv[3];
const meshIdx = Number(process.argv[4] || 72);
// 目标：图集采样区（像素，从顶部算）
const texH = 1024;
const uL = Number(process.argv[5] || 10) / 1024;
const uR = Number(process.argv[6] || 500) / 1024;
const yTop = Number(process.argv[7] || 140) / texH;   // 机身顶部
const yBot = Number(process.argv[8] || 250) / texH;   // 机身底部
const flipMode = process.argv[9] || 'side';            // side: 全360映射band1

const b = fs.readFileSync(glbPath);
const jl = b.readUInt32LE(12);
const json = JSON.parse(b.slice(20, 20 + jl).toString('utf8'));
const binStart = 20 + jl + 8;
const binLen = b.readUInt32LE(20 + jl);
const bin = Buffer.from(b.slice(binStart, binStart + binLen));

const mesh = json.meshes[meshIdx];
const p = mesh.primitives[0];
const posAcc = json.accessors[p.attributes.POSITION];
const uvAcc = json.accessors[p.attributes.TEXCOORD_0];
function layout(a) {
  const bv = json.bufferViews[a.bufferView];
  return { base: (bv.byteOffset || 0) + (a.byteOffset || 0), stride: bv.byteStride || (a.type === 'VEC3' ? 12 : 8), count: a.count };
}
const Lp = layout(posAcc), Lu = layout(uvAcc);
const P = [];
for (let k = 0; k < Lp.count; k++) P.push([bin.readFloatLE(Lp.base + k * Lp.stride), bin.readFloatLE(Lp.base + k * Lp.stride + 4), bin.readFloatLE(Lp.base + k * Lp.stride + 8)]);

// 机身轴心与范围
let z0 = 1e9, z1 = -1e9, ySum = 0, n = 0;
let tailZmin = 1e9, tailZmax = -1e9;
for (const [x, y, z] of P) {
  if (z < z0) z0 = z; if (z > z1) z1 = z;
  ySum += y; n++;
  if (y > 5.5) { if (z < tailZmin) tailZmin = z; if (z > tailZmax) tailZmax = z; }
}
const cy = ySum / n;
console.log(`z range ${z0.toFixed(2)}..${z1.toFixed(2)}  cy=${cy.toFixed(2)}  tailVertZ ${tailZmin.toFixed(2)}..${tailZmax.toFixed(2)}`);

const vTop = 1 - yTop;   // glTF v（flipY=true 时对应图像 yTop）
const vBot = 1 - yBot;
for (let k = 0; k < P.length; k++) {
  const [x, y, z] = P[k];
  const t = (z - z0) / (z1 - z0);            // 0..1
  const u = uL + t * (uR - uL);
  // 角度：0=右舷水平，逆时针；顶部=+90°
  const th = Math.atan2(y - cy, x);          // -PI..PI
  // 归一化到 [0,1]：顶部(90°) -> 0，底部(-90°) -> 1
  let s = (Math.PI / 2 - th) / Math.PI;      // th=90° -> 0 ; th=-90° -> 1
  s = ((s % 2) + 2) % 2;                      // 0..2（绕圈）
  if (s > 1) s = 2 - s;                       // 镜像回 0..1（背面复用同一行）
  const v = vTop + s * (vBot - vTop);
  const off = Lu.base + k * Lu.stride;
  bin.writeFloatLE(u, off);
  bin.writeFloatLE(v, off + 4);
}

const newBin = Buffer.concat([bin, Buffer.alloc((4 - (bin.length % 4)) % 4, 0)]);
const newJson = Buffer.from(JSON.stringify(json), 'utf8');
const jPad = (4 - (newJson.length % 4)) % 4;
const jsonBuf = Buffer.concat([newJson, Buffer.alloc(jPad, 0x20)]);
const head = Buffer.alloc(20);
head.writeUInt32LE(0x46546c67, 0); head.writeUInt32LE(2, 4);
head.writeUInt32LE(20 + 8 + jsonBuf.length + 8 + newBin.length, 8);
head.writeUInt32LE(jsonBuf.length, 12); head.writeUInt32LE(0x4e4f534a, 16);
const binHead = Buffer.alloc(8);
binHead.writeUInt32LE(newBin.length, 0); binHead.writeUInt32LE(0x004e4942, 4);
fs.writeFileSync(outPath, Buffer.concat([head, jsonBuf, binHead, newBin]));
console.log('wrote', outPath);
