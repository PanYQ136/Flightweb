import fs from 'node:fs';
// node tools/uv-affine.mjs <glb> <meshIdx|all> <a> <b> <c> <d>
// u' = a*u+b ; v' = c*v+d
const [glbPath, meshSel, aS, bS, cS, dS] = process.argv.slice(2);
const a = Number(aS), bq = Number(bS), c = Number(cS), d = Number(dS);

const buf = fs.readFileSync(glbPath);
const jl = buf.readUInt32LE(12);
const json = JSON.parse(buf.slice(20, 20 + jl).toString('utf8'));
const binStart = 20 + jl + 8;
const binLen = buf.readUInt32LE(20 + jl);
const bin = Buffer.from(buf.slice(binStart, binStart + binLen));

const targets = meshSel === 'all' ? json.meshes.map((_, i) => i) : meshSel.split(',').map(Number);
let touched = 0, verts = 0;
for (const mi of targets) {
  for (const p of json.meshes[mi].primitives) {
    const ai = p.attributes.TEXCOORD_0;
    if (ai === undefined) continue;
    const acc = json.accessors[ai];
    const bv = json.bufferViews[acc.bufferView];
    const base = (bv.byteOffset || 0) + (acc.byteOffset || 0);
    const stride = bv.byteStride || 8;
    if (acc.componentType !== 5126) { console.warn('skip non-float', mi); continue; }
    for (let k = 0; k < acc.count; k++) {
      const off = base + k * stride;
      bin.writeFloatLE(a * bin.readFloatLE(off) + bq, off);
      bin.writeFloatLE(c * bin.readFloatLE(off + 4) + d, off + 4);
    }
    touched++; verts += acc.count;
  }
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
console.log(`affine u'=${a}u+${bq} v'=${c}v+${d}  prims=${touched} verts=${verts}`);
