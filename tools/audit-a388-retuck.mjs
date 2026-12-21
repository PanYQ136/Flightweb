#!/usr/bin/env node
/**
 * Static gate for the retucked A388 livery set.
 * Every livery must be the same corrected 313-node Bluebell rig, carry exactly
 * 11 flap pivots at their leading edge, use the -7 degree tuck quaternion,
 * point at its own atlas, and (R25) carry exactly one lift animation:
 * `libxplanemp/controls/flap_ratio` with 11 rotation channels keyed
 * [0]=tuck rest qx(-7°), [1]=qDefl ⊗ rest (original full deflection about
 * the retucked hinge). No slat animation.
 */
import fs from 'node:fs';
import path from 'node:path';

const PROJ = 'D:/FlightWeb/01-运行核心/flight-web';
const DIR = path.join(PROJ, 'public/models/fsltl/a388/liveries');
const REPORT = 'D:/FlightWeb/_logs/a388-relift/retuck-audit.json';
const ANGLE_DEG = -7;
const Q = [Math.sin((ANGLE_DEG * Math.PI) / 360), 0, 0, Math.cos((ANGLE_DEG * Math.PI) / 360)];
const FLAP_ANIM = 'libxplanemp/controls/flap_ratio';
const A388_FLAP_FULL_DEFLECTION = {
  'node73_anim_libxplanemp/controls/flap_ratio': [0.3826788, 0.0005924, 0.0017672, 0.9238795],
  'node75_anim_libxplanemp/controls/flap_ratio': [0.38268, 0, -0.0016532, 0.9238795],
  'node77_anim_libxplanemp/controls/flap_ratio': [0.382623, 0.0027465, -0.0062309, 0.9238795],
  'node79_anim_libxplanemp/controls/flap_ratio': [0.3826788, 0.0002296, 0.0018457, 0.9238795],
  'node81_anim_libxplanemp/controls/flap_ratio': [0.3826762, 0.0006173, -0.0022862, 0.9238795],
  'node83_anim_libxplanemp/controls/flap_ratio': [0.3608395, -0.0400298, -0.1209923, 0.9238795],
  'node85_anim_libxplanemp/controls/flap_ratio': [0.3619921, 0.0378616, 0.1182147, 0.9238795],
  'node87_anim_libxplanemp/controls/flap_ratio': [0.3455203, 0.0399648, 0.1595782, 0.9238795],
  'node89_anim_libxplanemp/controls/flap_ratio': [0.3625195, 0.0735873, 0.0980358, 0.9238795],
  'node91_anim_libxplanemp/controls/flap_ratio': [0.3446485, -0.0398113, -0.1614897, 0.9238795],
  'node93_anim_libxplanemp/controls/flap_ratio': [0.3581588, -0.0851268, -0.1045101, 0.9238795],
};

function readGlb(file) {
  const b = fs.readFileSync(file);
  const total = b.readUInt32LE(8);
  let off = 12, json, bin;
  while (off < total) {
    const len = b.readUInt32LE(off), type = b.readUInt32LE(off + 4), d = b.subarray(off + 8, off + 8 + len);
    if (type === 0x4e4f534a) json = JSON.parse(d.toString('utf8').trim());
    else if (type === 0x004e4942) bin = d;
    off += 8 + len;
  }
  return { json, bin };
}

function accessorFloats(json, bin, idx) {
  const a = json.accessors[idx], bv = json.bufferViews[a.bufferView];
  const nc = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }[a.type];
  const off = (bv.byteOffset || 0) + (a.byteOffset || 0);
  const out = [];
  for (let i = 0; i < a.count; i++) {
    const row = [];
    for (let c = 0; c < nc; c++) row.push(bin.readFloatLE(off + (i * nc + c) * 4));
    out.push(nc === 1 ? row[0] : row);
  }
  return out;
}

function quatMul(a, b) {
  const [ax, ay, az, aw] = a, [bx, by, bz, bw] = b;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}
const closeQ = (a, b, tol = 1e-4) => a.every((v, i) => Math.abs(v - b[i]) < tol);

function flapAnimOk(json, bin, pivotIdx) {
  const liftAnims = (json.animations || []).filter((a) => /flap_ratio|slat_ratio/i.test(a.name));
  if (liftAnims.length !== 1 || liftAnims[0].name !== FLAP_ANIM) return { ok: false, reason: 'liftAnims!=1' };
  const anim = liftAnims[0];
  if ((anim.channels || []).length !== 11) return { ok: false, reason: 'channels!=11' };
  const seen = new Set();
  for (const ch of anim.channels) {
    if (ch.target?.path !== 'rotation' || !pivotIdx.has(ch.target.node)) return { ok: false, reason: 'badTarget' };
    seen.add(ch.target.node);
    const s = anim.samplers[ch.sampler];
    const times = accessorFloats(json, bin, s.input);
    const vals = accessorFloats(json, bin, s.output);
    if (times.length !== 2 || Math.abs(times[0]) > 1e-6 || Math.abs(times[1] - 1) > 1e-6) return { ok: false, reason: 'badTimes' };
    if (vals.length !== 2) return { ok: false, reason: 'badKeys' };
    const node = json.nodes[ch.target.node];
    const rest = node.rotation || [0, 0, 0, 1];
    const defl = A388_FLAP_FULL_DEFLECTION[node.name];
    const full = quatMul(defl, rest);
    const n = Math.hypot(...full) || 1;
    if (!closeQ(vals[0], rest) || !closeQ(vals[1], full.map((v) => v / n))) return { ok: false, reason: 'badQuat:' + node.name };
  }
  if (seen.size !== 11) return { ok: false, reason: 'uniqueTargets!=11' };
  return { ok: true };
}

const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.glb')).sort();
const rows = [];
const errors = [];
for (const f of files) {
  const code = path.basename(f, '.glb');
  const { json, bin } = readGlb(path.join(DIR, f));
  const pivots = [];
  const pivotIdx = new Set();
  for (let i = 0; i < json.nodes.length; i++) {
    const node = json.nodes[i];
    if (!node.name || !node.name.includes('_anim_') || !node.name.includes('flap_ratio') || node.name.endsWith('_geom')) continue;
    const gi = (node.children || [])[0];
    const G = gi == null ? null : json.nodes[gi];
    const qOk = node.rotation && node.rotation.every((v, k) => Math.abs(v - Q[k]) < 1e-5);
    const invOk = G && node.translation && G.translation &&
      G.translation.every((v, k) => Math.abs(v + node.translation[k]) < 1e-5);
    pivotIdx.add(i);
    pivots.push({ node: node.name, qOk, invOk });
  }
  const lift = flapAnimOk(json, bin, pivotIdx);
  const atlas = json.images?.[0]?.uri || '';
  const expectedAtlas = `../../tex/a388_${code}_full.png`;
  const checks = {
    nodes313: json.nodes.length === 313,
    animations16: (json.animations || []).length === 16,
    pivots11: pivots.length === 11,
    pivotsAllTucked: pivots.every((p) => p.qOk && p.invOk),
    flapAnimOk: lift.ok,
    atlasMatches: atlas === expectedAtlas,
  };
  const ok = Object.values(checks).every(Boolean);
  if (!ok) errors.push({ code, checks, reason: lift.reason, atlas });
  rows.push({ code, ok, checks, pivots: pivots.length });
}
const report = { generatedAt: new Date().toISOString(), angleDeg: ANGLE_DEG, files: files.length, errors, rows };
fs.mkdirSync(path.dirname(REPORT), { recursive: true });
fs.writeFileSync(REPORT, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ files: files.length, passed: rows.filter((r) => r.ok).length, errors }, null, 2));
if (errors.length) process.exit(1);