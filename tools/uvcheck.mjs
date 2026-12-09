import fs from 'node:fs';
const f = process.argv[2];
const buf = fs.readFileSync(f);
const jsonLen = buf.readUInt32LE(12);
const json = JSON.parse(buf.subarray(20, 20 + jsonLen).toString('utf8'));
const binStart = 20 + jsonLen + 8;
let out = [];
for (const mesh of json.meshes || []) {
  for (const p of mesh.primitives) {
    const acc = p.attributes.TEXCOORD_0;
    if (acc === undefined) continue;
    const a = json.accessors[acc];
    const bv = json.bufferViews[a.bufferView];
    const off = binStart + (bv.byteOffset || 0) + (a.byteOffset || 0);
    const cnt = a.count;
    let u0 = 1e9, u1 = -1e9, v0 = 1e9, v1 = -1e9;
    for (let i = 0; i < cnt; i++) {
      const u = buf.readFloatLE(off + i * 8);
      const v = buf.readFloatLE(off + i * 8 + 4);
      if (u < u0) u0 = u; if (u > u1) u1 = u;
      if (v < v0) v0 = v; if (v > v1) v1 = v;
    }
    out.push({ verts: cnt, u: [+u0.toFixed(3), +u1.toFixed(3)], v: [+v0.toFixed(3), +v1.toFixed(3)] });
  }
}
out.sort((a, b) => b.verts - a.verts);
console.log(JSON.stringify({ file: f.split('/').pop(), meshes: json.meshes.length, biggest: out.slice(0, 4) }, null, 1));
