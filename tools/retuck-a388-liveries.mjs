#!/usr/bin/env node
/**
 * Re-tuck every A388 livery flap group around its real leading edge.
 *
 * Problem: the Bluebell A388 CSL was authored with flap groups hanging at a
 * positive static deflection. The old conversion rig rotated each group around
 * an arbitrary span-end pivot, so at flap=0 the panels still drooped below the
 * wing and left a permanent sawtooth shadow/gap along the trailing edge.
 *
 * Fix: for each of the 11 flap_ratio groups, find the group's leading-edge
 * contact with the main wing (minimum local Z), put the pivot at that edge at
 * mid-span, and rotate the group up by 7 degrees around that edge. The leading
 * edge stays glued to the wing and only the trailing edge tucks under it.
 *
 * Flap animation channels are removed so the corrected rest pose is what the
 * loader sees. Slats keep their rest pose.
 *
 * R25 follow-up: after retuck, run `node tools/relift-a388-liveries.mjs --all`
 * to rebuild the `flap_ratio` glTF animation (rotation-only, 11 pivots, t=0 =
 * rest qx(-7°), t=1 = full deflection) so the runtime ModelAnimation path can
 * drive flaps again on the retucked rig.
 *
 * All 32 liveries share the same Bluebell A388 rig and differ only by their
 * external atlas, so the corrected ANA_KAI backup is used as the geometry
 * template and each livery's `images[0].uri` is re-pointed.
 *
 *   node tools/retuck-a388-liveries.mjs --all
 *   node tools/retuck-a388-liveries.mjs --code BAW
 *   node tools/retuck-a388-liveries.mjs --all --dry-run
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = 'D:/FlightWeb';
const PROJ = path.join(ROOT, '01-运行核心/flight-web');
const LIVERY_DIR = path.join(PROJ, 'public/models/fsltl/a388/liveries');
const TEMPLATE = path.join(ROOT, '_logs/a388-rebake/backup/ANA_KAI.glb');
const BACKUP_DIR = path.join(ROOT, '_logs/a388-rebake/backup-retuck');
const REPORT = path.join(ROOT, '_logs/a388-rebake/retuck-report.json');
const ANGLE_DEG = -7;

function readGlb(file) {
  const b = fs.readFileSync(file);
  if (b.readUInt32LE(0) !== 0x46546c67) throw new Error(`${file}: not GLB`);
  const total = b.readUInt32LE(8);
  let off = 12, json, bin;
  while (off < total) {
    const len = b.readUInt32LE(off), type = b.readUInt32LE(off + 4), d = b.subarray(off + 8, off + 8 + len);
    if (type === 0x4e4f534a) json = JSON.parse(d.toString('utf8').trim());
    else if (type === 0x004e4942) bin = Buffer.from(d);
    off += 8 + len;
  }
  if (!json) throw new Error(`${file}: missing JSON`);
  return { json, bin };
}

function writeGlb(json, bin) {
  const s = JSON.stringify(json);
  const jb = Buffer.concat([Buffer.from(s), Buffer.alloc((4 - s.length % 4) % 4, 0x20)]);
  const bb = Buffer.concat([bin, Buffer.alloc((4 - bin.length % 4) % 4, 0)]);
  const h = Buffer.alloc(12);
  h.writeUInt32LE(0x46546c67, 0);
  h.writeUInt32LE(2, 4);
  h.writeUInt32LE(12 + 8 + jb.length + 8 + bb.length, 8);
  const jh = Buffer.alloc(8);
  jh.writeUInt32LE(jb.length, 0);
  jh.writeUInt32LE(0x4e4f534a, 4);
  const bh = Buffer.alloc(8);
  bh.writeUInt32LE(bb.length, 0);
  bh.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([h, jh, jb, bh, bb]);
}

function nodeMatrix(n) {
  const t = n.translation || [0, 0, 0];
  const r = n.rotation || [0, 0, 0, 1];
  const s = n.scale || [1, 1, 1];
  const [x, y, z, w] = r;
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2;
  const yy = y * y2, yz = y * z2, zz = z * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;
  return [
    (1 - (yy + zz)) * s[0], (xy + wz) * s[0], (xz - wy) * s[0], 0,
    (xy - wz) * s[1], (1 - (xx + zz)) * s[1], (yz + wx) * s[1], 0,
    (xz + wy) * s[2], (yz - wx) * s[2], (1 - (xx + yy)) * s[2], 0,
    t[0], t[1], t[2], 1,
  ];
}

function mul(a, b) {
  const c = new Array(16).fill(0);
  for (let i = 0; i < 4; i++)
    for (let k = 0; k < 4; k++)
      for (let z = 0; z < 4; z++) c[i * 4 + k] += a[z * 4 + k] * b[i * 4 + z];
  return c;
}

function apply(m, p) {
  return [
    m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
    m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
    m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14],
  ];
}

function invert(m) {
  const a = m, o = new Array(16);
  o[0] = a[5] * a[10] - a[6] * a[9]; o[1] = a[2] * a[9] - a[1] * a[10]; o[2] = a[1] * a[6] - a[2] * a[5]; o[3] = 0;
  o[4] = a[6] * a[8] - a[4] * a[10]; o[5] = a[0] * a[10] - a[2] * a[8]; o[6] = a[2] * a[4] - a[0] * a[6]; o[7] = 0;
  o[8] = a[4] * a[9] - a[5] * a[8]; o[9] = a[1] * a[8] - a[0] * a[9]; o[10] = a[0] * a[5] - a[1] * a[4]; o[11] = 0;
  o[12] = -(a[12] * o[0] + a[13] * o[4] + a[14] * o[8]);
  o[13] = -(a[12] * o[1] + a[13] * o[5] + a[14] * o[9]);
  o[14] = -(a[12] * o[2] + a[13] * o[6] + a[14] * o[10]);
  o[15] = 1;
  return o;
}

function worldMatrices(json) {
  const out = new Map();
  const I = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  function walk(i, m) {
    const w = mul(m, nodeMatrix(json.nodes[i]));
    out.set(i, w);
    for (const c of json.nodes[i].children || []) walk(c, w);
  }
  for (const r of json.scenes[json.scene || 0].nodes) walk(r, I);
  return out;
}

function meshVertices(json, bin, meshNodeIndex, rel) {
  const node = json.nodes[meshNodeIndex];
  const a = json.accessors[json.meshes[node.mesh].primitives[0].attributes.POSITION];
  const bv = json.bufferViews[a.bufferView];
  const base = (bv.byteOffset || 0) + (a.byteOffset || 0);
  const out = [];
  for (let k = 0; k < a.count; k++) {
    out.push(apply(rel, [
      bin.readFloatLE(base + k * 12),
      bin.readFloatLE(base + k * 12 + 4),
      bin.readFloatLE(base + k * 12 + 8),
    ]));
  }
  return out;
}

function retuck(json, bin) {
  const world = worldMatrices(json);
  const rad = (ANGLE_DEG * Math.PI) / 180;
  const quat = [Math.sin(rad / 2), 0, 0, Math.cos(rad / 2)];
  const panels = [];
  for (let ai = 0; ai < json.nodes.length; ai++) {
    const A = json.nodes[ai];
    if (!A.name || !A.name.includes('flap_ratio') || !A.name.includes('_anim_')) continue;
    const pi = json.nodes.findIndex((n) => (n.children || []).includes(ai));
    if (pi < 0) continue;
    const gi = (A.children || [])[0];
    const G = json.nodes[gi];
    const mi = G && (G.children || [])[0];
    if (!G || mi == null || !json.nodes[mi]?.mesh) continue;
    const rel = mul(invert(world.get(pi)), world.get(mi));
    const verts = meshVertices(json, bin, mi, rel);
    const xs = verts.map((p) => p[0]);
    const zs = verts.map((p) => p[2]);
    const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
    const zMin = Math.min(...zs);
    let lead = verts[0], best = Infinity;
    for (const p of verts) {
      if (p[2] > zMin + 0.2) continue;
      const d = Math.abs(p[0] - cx);
      if (d < best) { best = d; lead = p; }
    }
    const H = [cx, lead[1], zMin];
    A.translation = H;
    A.rotation = quat;
    G.translation = [-H[0], -H[1], -H[2]];
    panels.push({
      node: A.name,
      hinge: H.map((v) => +v.toFixed(3)),
      hingeSpreadMeters: +(Math.max(...xs) - Math.min(...xs)).toFixed(2),
    });
  }
  // Keep the corrected rest pose authoritative: drop the flap channel, and
  // drop slats too so a future runtime change cannot pull them off the wing.
  json.animations = (json.animations || []).filter(
    (a) => !/flap_ratio|slat_ratio/i.test(a.name),
  );
  return panels;
}

function main() {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes('--dry-run');
  const all = argv.includes('--all');
  const codeIndex = argv.indexOf('--code');
  const codes = all
    ? fs.readdirSync(LIVERY_DIR).filter((f) => f.endsWith('.glb')).map((f) => path.basename(f, '.glb')).sort()
    : codeIndex >= 0 ? [argv[codeIndex + 1]] : [];
  if (!codes.length) {
    console.error('usage: node tools/retuck-a388-liveries.mjs --all | --code BAW [--dry-run]');
    process.exit(2);
  }
  if (!fs.existsSync(TEMPLATE)) throw new Error(`missing template ${TEMPLATE}`);
  const template = readGlb(TEMPLATE);
  fs.mkdirSync(path.dirname(REPORT), { recursive: true });
  if (!dryRun) fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const rows = [];
  for (const code of codes) {
    const out = path.join(LIVERY_DIR, `${code}.glb`);
    const atlas = `../../tex/a388_${code}_full.png`;
    const atlasPath = path.join(PROJ, 'public/models/fsltl/tex', `a388_${code}_full.png`);
    if (!fs.existsSync(atlasPath)) throw new Error(`${code}: missing atlas`);
    const json = structuredClone(template.json);
    let bin = Buffer.from(template.bin);
    const panels = retuck(json, bin);
    if (panels.length !== 11) throw new Error(`${code}: expected 11 flap groups, got ${panels.length}`);
    json.images[0].uri = atlas;
    json.buffers[0].byteLength = bin.length;
    const buf = writeGlb(json, bin);
    if (!dryRun) {
      if (fs.existsSync(out)) fs.copyFileSync(out, path.join(BACKUP_DIR, `${code}.glb`));
      fs.writeFileSync(out, buf);
    }
    rows.push({
      code,
      bytes: buf.length,
      nodes: json.nodes.length,
      animations: json.animations.length,
      panels: panels.length,
      angleDeg: ANGLE_DEG,
      maxHingeSpreadMeters: Math.max(...panels.map((p) => p.hingeSpreadMeters)),
    });
  }
  fs.writeFileSync(REPORT, JSON.stringify({
    generatedAt: new Date().toISOString(),
    template: path.relative(ROOT, TEMPLATE).replaceAll('\\', '/'),
    angleDeg: ANGLE_DEG,
    rows,
  }, null, 2));
  console.log(JSON.stringify({ angleDeg: ANGLE_DEG, count: rows.length, dryRun, sample: rows[0] }, null, 2));
}
main();
