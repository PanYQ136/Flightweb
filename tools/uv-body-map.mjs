import fs from 'node:fs';

/**
 * 按几何重建机身筒体 UV（单侧验证版）
 * node tools/uv-body-map.mjs <glb> <meshIdx> <uHead> <uTail> <vTop> <vBot> <vFlip> <uFlip>
 * 参数均为图集采样坐标（0-1，v 以 glTF 左下为原点时需自行传入 flipY 后的值）
 */
const [glbPath, meshIdxS, uHeadS, uTailS, vTopS, vBotS, vFlipS, uFlipS] = process.argv.slice(2);
const meshIdx = Number(meshIdxS);
const uHead = Number(uHeadS), uTail = Number(uTailS);
const vTop = Number(vTopS), vBot = Number(vBotS);
const vFlip = vFlipS === '1';
const uFlip = uFlipS === '1';

const b = fs.readFileSync(glbPath);
const jl = b.readUInt32LE(12);
const json = JSON.parse(b.slice(20, 20 + jl).toString('utf8'));
const binStart = 20 + jl + 8;
const binLen = b.readUInt32LE(20 + jl);
const bin = Buffer.from(b.slice(binStart, binStart + binLen));

const p = json.meshes[meshIdx].primitives[0];
const posAcc = json.accessors[p.attributes.POSITION];
const uvAcc = json.accessors[p.attributes.TEXCOORD_0];
const lay = (a) => { const bv = json.bufferViews[a.bufferView]; return { base: (bv.byteOffset || 0) + (a.byteOffset || 0), stride: bv.byteStride || (a.type === 'VEC3' ? 12 : 8), count: a.count }; };
const Lp = lay(posAcc), Lu = lay(uvAcc);
const P = [];
for (let k = 0; k < Lp.count; k++) P.push([bin.readFloatLE(Lp.base + k * Lp.stride), bin.readFloatLE(Lp.base + k * Lp.stride + 4), bin.readFloatLE(Lp.base + k * Lp.stride + 8)]);

let z0 = 1e9, z1 = -1e9, ySum = 0;
for (const [x, y, z] of P) { if (z < z0) z0 = z; if (z > z1) z1 = z; ySum += y; }
const cy = ySum / P.length;
console.log(`z ${z0.toFixed(2)}..${z1.toFixed(2)} cy ${cy.toFixed(2)}`);

for (let k = 0; k < P.length; k++) {
  const [x, y, z] = P[k];
  const t = (z - z0) / (z1 - z0);                 // 0=zmin, 1=zmax
  const uBase = uTail + t * (uHead - uTail);      // t=1 -> uHead
  const u = uFlip ? (uHead + uTail - uBase) : uBase;
  const th = Math.atan2(y - cy, x);
  let s = (Math.PI / 2 - th) / Math.PI;           // 顶部 0，底部 1
  s = ((s % 2) + 2) % 2;
  if (s > 1) s = 2 - s;
  const v = vFlip ? (vBot + s * (vTop - vBot)) : (vTop + s * (vBot - vTop));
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
console.log('ok', glbPath);
