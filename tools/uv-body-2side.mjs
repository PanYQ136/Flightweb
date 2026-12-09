import fs from 'node:fs';

/**
 * 双舷几何重建 UV（右舷用正向行，左舷用另一正向行）
 * node tools/uv-body-2side.mjs <glb> <meshIdx> <uHead> <uTail> <vTopR> <vBotR> <vTopL> <vBotL>
 * uHead/uTail 为图集坐标（机头/机尾）；v 为 glTF 坐标（已含 flipY 变换后的值）
 */
const [glbPath, miS, uHeadS, uTailS, vTopRS, vBotRS, vTopLS, vBotLS] = process.argv.slice(2);
const meshIdx = Number(miS);
const uHead = Number(uHeadS), uTail = Number(uTailS);
const vTopR = Number(vTopRS), vBotR = Number(vBotRS);
const vTopL = Number(vTopLS), vBotL = Number(vBotLS);

const b = fs.readFileSync(glbPath);
const jl = b.readUInt32LE(12);
const json = JSON.parse(b.slice(20, 20 + jl).toString('utf8'));
const binStart = 20 + jl + 8;
const bin = Buffer.from(b.slice(binStart, binStart + b.readUInt32LE(20 + jl)));

const p = json.meshes[meshIdx].primitives[0];
const posAcc = json.accessors[p.attributes.POSITION];
const uvAcc = json.accessors[p.attributes.TEXCOORD_0];
const lay = (a) => { const bv = json.bufferViews[a.bufferView]; return { base: (bv.byteOffset || 0) + (a.byteOffset || 0), stride: bv.byteStride || (a.type === 'VEC3' ? 12 : 8), count: a.count }; };
const Lp = lay(posAcc), Lu = lay(uvAcc);
const P = [];
for (let k = 0; k < Lp.count; k++) P.push([bin.readFloatLE(Lp.base + k * Lp.stride), bin.readFloatLE(Lp.base + k * Lp.stride + 4), bin.readFloatLE(Lp.base + k * Lp.stride + 8)]);

let z0 = 1e9, z1 = -1e9, yS = 0;
for (const [, y, z] of P) { if (z < z0) z0 = z; if (z > z1) z1 = z; yS += y; }
const cy = 0;

let nR = 0, nL = 0;
for (let k = 0; k < P.length; k++) {
  const [x, y, z] = P[k];
  const t = (z - z0) / (z1 - z0);
  const th = Math.atan2(y - cy, x);
  // s: 0=顶 1=底（在当前侧）
  let s = Math.abs(Math.PI / 2 - Math.abs(th)) / Math.PI * 2 / 1; // placeholder
  // 直接用 |sin| 更稳：顶部 y-cy 最大 -> s=0 ; 底部 -> s=1
  const dy = y - cy;
  const R = Math.hypot(x, dy) || 1;
  const cosA = dy / R;              // 1=顶, -1=底
  s = (1 - cosA) / 2;               // 0..1
  const right = x >= 0;
  const u = right ? (uTail + t * (uHead - uTail)) : (uHead + t * (uTail - uHead));
  const vTop = right ? vTopR : vTopL;
  const vBot = right ? vBotR : vBotL;
  const v = vTop + s * (vBot - vTop);
  const off = Lu.base + k * Lu.stride;
  bin.writeFloatLE(u, off);
  bin.writeFloatLE(v, off + 4);
  if (right) nR++; else nL++;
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
console.log(`2side ok  right=${nR} left=${nL}  z ${z0.toFixed(1)}..${z1.toFixed(1)} cy ${cy.toFixed(2)}`);
