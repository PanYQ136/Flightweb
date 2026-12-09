import fs from 'node:fs';

const glbPath = process.argv[2];
const outPath = process.argv[3];
const meshIdx = Number(process.argv[4] || 72);
const vNew0 = Number(process.argv[5]);
const vNew1 = Number(process.argv[6]);

const b = fs.readFileSync(glbPath);
const total = b.readUInt32LE(8);
const jl = b.readUInt32LE(12);
const json = JSON.parse(b.slice(20, 20 + jl).toString('utf8'));
const binStart = 20 + jl + 8;
const binLen = b.readUInt32LE(20 + jl);
const bin = Buffer.from(b.slice(binStart, binStart + binLen));

const p = json.meshes[meshIdx].primitives[0];
const ai = p.attributes.TEXCOORD_0;
const a = json.accessors[ai];
const bv = json.bufferViews[a.bufferView];
const base = (bv.byteOffset || 0) + (a.byteOffset || 0);
const stride = bv.byteStride || 8;

let v0 = 1e9, v1 = -1e9;
for (let k = 0; k < a.count; k++) { const v = bin.readFloatLE(base + k * stride + 4); if (v < v0) v0 = v; if (v > v1) v1 = v; }
console.log(`mesh${meshIdx} uv v range [${v0.toFixed(4)},${v1.toFixed(4)}] -> [${vNew0},${vNew1}]  stride=${stride} comp=${a.componentType}`);

if (a.componentType !== 5126 || stride % 4 !== 0) { console.error('only float uv supported'); process.exit(1); }

for (let k = 0; k < a.count; k++) {
  const off = base + k * stride + 4;
  const v = bin.readFloatLE(off);
  const t = (v - v0) / (v1 - v0);
  bin.writeFloatLE(vNew0 + t * (vNew1 - vNew0), off);
}

const newBin = Buffer.concat([bin, Buffer.alloc((4 - (bin.length % 4)) % 4, 0)]);
json.buffers = json.buffers || [{ byteLength: newBin.length }];
json.buffers[0].byteLength = newBin.length;
const newJson = Buffer.from(JSON.stringify(json), 'utf8');
const jPad = (4 - (newJson.length % 4)) % 4;
const jsonBuf = Buffer.concat([newJson, Buffer.alloc(jPad, 0x20)]);
const head = Buffer.alloc(12);
head.writeUInt32LE(0x46546c67, 0);
head.writeUInt32LE(2, 4);
head.writeUInt32LE(12 + 8 + jsonBuf.length + 8 + newBin.length, 8);
const jHead = Buffer.alloc(8);
jHead.writeUInt32LE(jsonBuf.length, 0);
jHead.writeUInt32LE(0x4e4f534a, 4);
const binHead = Buffer.alloc(8);
binHead.writeUInt32LE(newBin.length, 0);
binHead.writeUInt32LE(0x004e4942, 4);
fs.writeFileSync(outPath, Buffer.concat([head, jHead, jsonBuf, binHead, newBin]));
console.log('wrote', outPath, fs.statSync(outPath).size);
