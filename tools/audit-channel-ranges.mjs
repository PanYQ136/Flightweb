#!/usr/bin/env node
/** 扫描 poses 的襟翼/缝翼/扰流板/起落架轨道行程，报告异常通道。 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = 'public/models/fsltl';
const TH = { flaps: 90, slats: 60, spoiler: 55, gear: 210 };
const groups = [
  ['flaps', /flap/i, TH.flaps],
  ['slats', /slat/i, TH.slats],
  ['spoiler', /spoiler|speed.?brake/i, TH.spoiler],
  ['gear', /(^|[_\/])gear|gear_ratio|tire_vertical/i, TH.gear],
];

function qAngle(a, b) {
  const dot = Math.min(1, Math.abs(a[0]*b[0]+a[1]*b[1]+a[2]*b[2]+a[3]*b[3]));
  return 2 * Math.acos(dot) * 180 / Math.PI;
}
function trackRange(nd) {
  const rot = nd.tracks?.rotation?.keys;
  let rotDeg = 0;
  if (rot?.length > 1) {
    const first = rot[0];
    for (const k of rot) rotDeg = Math.max(rotDeg, qAngle(first.slice(1), k.slice(1)));
  }
  const tr = nd.tracks?.translation?.keys;
  let trM = 0;
  if (tr?.length > 1) {
    const first = tr[0];
    for (const k of tr) trM = Math.max(trM, Math.hypot(k[1]-first[1], k[2]-first[2], k[3]-first[3]));
  }
  return { rotDeg, trM };
}

const dirs = fs.readdirSync(ROOT, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name);
const report = { generatedAt: new Date().toISOString(), families: [] };
for (const fam of dirs) {
  const file = path.join(ROOT, fam, `${fam}.poses.json`);
  if (!fs.existsSync(file)) continue;
  const poses = JSON.parse(fs.readFileSync(file, 'utf8'));
  const rows = [];
  for (const [name, def] of Object.entries(poses.anims || {})) {
    for (const [group, re, limit] of groups) {
      if (!re.test(name)) continue;
      const bad = [];
      for (const [node, nd] of Object.entries(def.nodes || {})) {
        const r = trackRange(nd);
        if (r.rotDeg > limit || r.trM > (group === 'gear' ? 3 : 1.2)) bad.push({ node, ...r });
      }
      if (bad.length) rows.push({ group, name, tmax: def.tmax, nodes: Object.keys(def.nodes||{}).length, bad });
    }
  }
  if (rows.length) {
    report.families.push({ family: fam, rows });
    console.log(`\n${fam}`);
    for (const r of rows) console.log(`  ${r.group} ${r.name} tmax=${r.tmax} bad=${r.bad.length}/${r.nodes}`, r.bad.slice(0,3).map(b=>`${b.node}:${b.rotDeg.toFixed(0)}deg/${b.trM.toFixed(2)}m`).join(' '));
  }
}
const out = 'D:/FlightWeb/_logs/pose-ranges-r4.json';
fs.writeFileSync(out, JSON.stringify(report, null, 2));
console.log(`\nfamilies with anomalies: ${report.families.length}; json=${out}`);
