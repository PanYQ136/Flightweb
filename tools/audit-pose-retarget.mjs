// 审计 poses 源节点 -> 成品 GLB 节点的重定向配对。
// 用法: node tools/audit-pose-retarget.mjs [--family b738] [--json out.json]
// 检查 buildRetargetMap 选出的成品节点 rest 是否与源 rest 一致；不一致说明
// 起落架/襟翼等通道拿到了别的零件轨道，运行时即“炸开/偏转”。
import fs from 'node:fs';
import path from 'node:path';
import { NodeIO } from '@gltf-transform/core';
import { buildRetargetMap } from '../src/layers/flights/aircraftPoseCore.js';

const ROOT = path.resolve('public/models/fsltl');
const args = process.argv.slice(2);
const jsonAt = args.indexOf('--json');
const outJson = jsonAt >= 0 ? args[jsonAt + 1] : null;
const famAt = args.indexOf('--family');
const only = famAt >= 0 ? args[famAt + 1]?.toLowerCase() : null;
const io = new NodeIO();

const qAngle = (a, b) => {
  const d = Math.min(
    1,
    Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]),
  );
  return (2 * Math.acos(d) * 180) / Math.PI;
};
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

function candidateGlbs(family) {
  const dir = path.join(ROOT, family);
  if (!fs.existsSync(dir)) return [];
  return ['wide', 'line', 'official', 'base']
    .map((kind) => path.join(dir, `${family}-${kind}.glb`))
    .filter((p) => fs.existsSync(p));
}

const families = fs
  .readdirSync(ROOT, { withFileTypes: true })
  .filter((d) => d.isDirectory() && !d.name.startsWith('_'))
  .map((d) => d.name)
  .filter((f) => !only || f === only)
  .filter((f) => fs.existsSync(path.join(ROOT, f, `${f}.poses.json`)))
  .sort();

const reports = [];
for (const family of families) {
  const posePath = path.join(ROOT, family, `${family}.poses.json`);
  const poses = JSON.parse(fs.readFileSync(posePath, 'utf8'));
  const glbs = candidateGlbs(family);
  if (!glbs.length) {
    reports.push({ family, error: 'no-base-glb' });
    continue;
  }
  const doc = await io.read(glbs[0]);
  const nodes = doc.getRoot().listNodes();
  const runtime = nodes.map((n) => ({ _name: n.getName(), node: n }));
  const byName = new Map(nodes.map((n) => [n.getName(), n]));
  const stub = {
    sceneGraph: { _runtimeNodes: runtime },
    getNode: (name) => {
      const n = byName.get(name);
      if (!n) return null;
      const t = n.getTranslation();
      const r = n.getRotation();
      return { matrix: { t, r }, _name: name, name };
    },
  };
  let retarget;
  try {
    retarget = buildRetargetMap(stub, poses);
  } catch (e) {
    reports.push({ family, error: `retarget:${e.message}` });
    continue;
  }
  let mapped = 0,
    exact = 0,
    unmatched = 0,
    bad = 0;
  let maxR = 0,
    maxT = 0;
  const worst = [];
  for (const [animName, def] of Object.entries(poses.anims || {})) {
    for (const [srcName, nd] of Object.entries(def.nodes || {})) {
      const targetName = retarget.get(srcName);
      if (!targetName) {
        exact += byName.has(srcName) ? 1 : 0;
        if (!byName.has(srcName)) unmatched += 1;
        continue;
      }
      mapped += 1;
      const target = byName.get(targetName);
      if (!target) {
        unmatched += 1;
        continue;
      }
      const t = target.getTranslation();
      const r = target.getRotation();
      const td = dist(t, nd.rest?.t || [0, 0, 0]);
      const rd = qAngle(r, nd.rest?.r || [0, 0, 0, 1]);
      maxR = Math.max(maxR, rd);
      maxT = Math.max(maxT, td);
      if (td > 0.08 || rd > 5) {
        bad += 1;
        worst.push({
          anim: animName,
          src: srcName,
          dst: targetName,
          t: +td.toFixed(3),
          rot: +rd.toFixed(1),
        });
      }
    }
  }
  worst.sort((a, b) => b.rot - a.rot || b.t - a.t);
  reports.push({
    family,
    glb: path.relative(ROOT, glbs[0]),
    mapped,
    exact,
    unmatched,
    bad,
    maxR: +maxR.toFixed(1),
    maxT: +maxT.toFixed(3),
    worst: worst.slice(0, 10),
  });
}

const bad = reports.filter((r) => !r.error && (r.bad > 0 || r.unmatched > 0));
console.log(`families=${reports.length} bad=${bad.length}`);
for (const r of reports) {
  if (r.error) {
    console.log(`${r.family}: ERROR ${r.error}`);
    continue;
  }
  const flag = r.bad > 0 || r.unmatched > 0 ? '!!' : 'ok';
  console.log(
    `${flag} ${r.family.padEnd(6)} mapped=${String(r.mapped).padStart(3)} exact=${String(r.exact).padStart(2)} unmatched=${String(r.unmatched).padStart(2)} bad=${String(r.bad).padStart(2)} maxR=${r.maxR} maxT=${r.maxT}`,
  );
  if (flag === '!!')
    for (const w of r.worst.slice(0, 5))
      console.log(`    ${w.anim} ${w.src} -> ${w.dst} rot=${w.rot} t=${w.t}`);
}
if (outJson) {
  fs.mkdirSync(path.dirname(outJson), { recursive: true });
  fs.writeFileSync(outJson, JSON.stringify(reports, null, 2));
  console.log(`wrote ${outJson}`);
}
