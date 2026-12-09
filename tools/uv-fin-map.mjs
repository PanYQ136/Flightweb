import fs from 'node:fs';

/**
 * 垂尾 UV 重建：把 y>yThresh 的顶点映射到图集尾翼 logo 区
 * node tools/uv-fin-map.mjs <glb> <meshIdx> <uL> <uR> <vB> <vT> [yThresh] [xAbs]
 * uL/uR: 图集 u 左右；vB/vT: 图集 v 底/顶（glTF 坐标）
 */
const [glbPath, miS, uLS, uRS, vBS, vTS, yTS, xAS] = process.argv.slice(2);
const meshIdx = Number(miS);
const uL = Number(uLS), uR = Number(uRS), vB = Number(vBS), vT = Number(vTS);
const yThresh = Number(yTS || 3.0), xAbs = Number(xAS || 1.0);

const b = fs.readFileSync(glbPath);
const jl = b.readUInt32LE(12);
const json = JSON.parse(b.slice(20, 20 + jl).toString('utf8'));
const bin = Buffer.from(b.slice(20 + jl + 8, 20 + jl + 8 + b.readUInt32LE(20 + jl)));
const p = json.meshes[meshIdx].primitives[0];
const lay = (a) => { const bv = json.bufferViews[a.bufferView]; return { base: (bv.byteOffset || 0) + (a.byteOffset || 0), stride: bv.byteStride || (a.type === 'VEC3' ? 12 : 8), count: a.count }; };
const Lp = lay(json.accessors[p.attributes.POSITION]);
const Lu = lay(json.accessors[p.attributes.TEXCOORD_0]);
const P = [];
for (let k = 0; k < Lp.count; k++) P.push([bin.readFloatLE(Lp.base + k * Lp.stride), bin.readFloatLE(Lp.base + k * Lp.stride + 4), bin.readFloatLE(Lp.base + k * Lp.stride + 8)]);

let z0 = 1e9, z1 = -1e9, y0 = 1e9, y1 = -1e9, n = 0;
for (const [x, y, z] of P) if (y > yThresh && Math.abs(x) < xAbs) { if (z < z0) z0 = z; if (z > z1) z1 = z; if (y < y0) y0 = y; if (y > y1) y1 = y; n++; }
console.log(`fin verts=${n} z ${z0.toFixed(2)}..${z1.toFixed(2)} y ${y0.toFixed(2)}..${y1.toFixed(2)}`);
if (!n) process.exit(1);

for (let k = 0; k < P.length; k++) {
  const [x, y, z] = P[k];
  if (!(y > yThresh && Math.abs(x) < xAbs)) continue;
  const tz = (z - z0) / (z1 - z0 || 1);      // 0=后缘 1=前缘
  const ty = (y - y0) / (y1 - y0 || 1);      // 0=根 1=顶
  const u = x >= 0 ? (uL + tz * (uR - uL)) : (uR - tz * (uR - uL));
  const v = vB + ty * (vT - vB);
  const off = Lu.base + k * Lu.stride;
  bin.writeFloatLE(u, off);
  bin.writeFloatLE(v, off + 4);
}

const newBin = Buffer.concat([bin, Buffer.alloc((4 - (bin.length % 4)) % 4, 0)]);
json.buffers[0].byteLength = newBin.length;
const newJson = Buffer.from(JSON.stringify(json), 'utf8');
const jPad = (4 - (newJson.length % 4)) % 4;
const jsonBuf = Buffer.concat([newJson, Buffer.alloc(jPad, 0x20)]);
const head = Buffer.alloc(12);
head.writeUInt32LE(0x46546c67, 0); head.writeUInt32LE(2, 4);
head.writeUInt32LE(12 + 8 + jsonBuf.length + 8 + newBin.length, 8);
const jHead = Buffer.alloc(8);
jHead.writeUInt32LE(jsonBuf.length, 0); jHead.writeUInt32LE(0x4e4f534a, 4);
const binHead = Buffer.alloc(8);
binHead.writeUInt32LE(newBin.length, 0); binHead.writeUInt32LE(0x004e4942, 4);
fs.writeFileSync(glbPath, Buffer.concat([head, jHead, jsonBuf, binHead, newBin]));
console.log('fin mapped', glbPath);
