#!/usr/bin/env node
/**
 * Static gate for the retucked A388 livery set.
 * Every livery must be the same corrected 313-node Bluebell rig, carry exactly
 * 11 flap pivots at their leading edge, use the -7 degree tuck quaternion,
 * contain no flap/slat animation channel, and point at its own atlas.
 */
import fs from 'node:fs';
import path from 'node:path';

const PROJ = 'D:/FlightWeb/01-运行核心/flight-web';
const DIR = path.join(PROJ, 'public/models/fsltl/a388/liveries');
const REPORT = 'D:/FlightWeb/_logs/a388-rebake/retuck-audit.json';
const ANGLE_DEG = -7;
const Q = [Math.sin((ANGLE_DEG * Math.PI) / 360), 0, 0, Math.cos((ANGLE_DEG * Math.PI) / 360)];

function readGlb(file) {
  const b = fs.readFileSync(file);
  const total = b.readUInt32LE(8);
  let off = 12, json;
  while (off < total) {
    const len = b.readUInt32LE(off), type = b.readUInt32LE(off + 4), d = b.subarray(off + 8, off + 8 + len);
    if (type === 0x4e4f534a) json = JSON.parse(d.toString('utf8').trim());
    off += 8 + len;
  }
  return json;
}

const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.glb')).sort();
const rows = [];
const errors = [];
for (const f of files) {
  const code = path.basename(f, '.glb');
  const json = readGlb(path.join(DIR, f));
  const pivots = [];
  for (const node of json.nodes) {
    if (!node.name || !node.name.includes('_anim_') || !node.name.includes('flap_ratio') || node.name.endsWith('_geom')) continue;
    const gi = (node.children || [])[0];
    const G = gi == null ? null : json.nodes[gi];
    const qOk = node.rotation && node.rotation.every((v, i) => Math.abs(v - Q[i]) < 1e-5);
    const invOk = G && node.translation && G.translation &&
      G.translation.every((v, i) => Math.abs(v + node.translation[i]) < 1e-5);
    pivots.push({ node: node.name, qOk, invOk });
  }
  const liftAnims = (json.animations || []).filter((a) => /flap_ratio|slat_ratio/i.test(a.name));
  const atlas = json.images?.[0]?.uri || '';
  const expectedAtlas = `../../tex/a388_${code}_full.png`;
  const checks = {
    nodes313: json.nodes.length === 313,
    animations15: (json.animations || []).length === 15,
    pivots11: pivots.length === 11,
    pivotsAllTucked: pivots.every((p) => p.qOk && p.invOk),
    noLiftAnimation: liftAnims.length === 0,
    atlasMatches: atlas === expectedAtlas,
  };
  const ok = Object.values(checks).every(Boolean);
  if (!ok) errors.push({ code, checks, atlas, liftAnims: liftAnims.map((a) => a.name) });
  rows.push({ code, ok, checks, pivots: pivots.length });
}
const report = { generatedAt: new Date().toISOString(), angleDeg: ANGLE_DEG, files: files.length, errors, rows };
fs.mkdirSync(path.dirname(REPORT), { recursive: true });
fs.writeFileSync(REPORT, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ files: files.length, passed: rows.filter((r) => r.ok).length, errors }, null, 2));
if (errors.length) process.exit(1);
