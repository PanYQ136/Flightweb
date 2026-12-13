// 审计 FSLTL poses 表与成品 GLB 的 rest 差异。
// 用法: node tools/audit-pose-rest.mjs [--json out.json] [--family b738]
// 目的：找出“源轨道按绝对 TRS 覆盖成品节点”时会常驻错位的通道。
import fs from 'node:fs';
import path from 'node:path';
import { NodeIO } from '@gltf-transform/core';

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
  const byName = new Map(
    doc
      .getRoot()
      .listNodes()
      .map((n) => [n.getName(), n]),
  );
  const channelStats = [];
  let total = 0;
  let missing = 0;
  let t10 = 0;
  let r10 = 0;
  let r30 = 0;
  let firstKeyMismatch = 0;
  let maxRot = 0;
  let maxTrans = 0;
  const worst = [];
  for (const [animName, def] of Object.entries(poses.anims || {})) {
    const nodes = [];
    for (const [srcName, nd] of Object.entries(def.nodes || {})) {
      total += 1;
      const node = byName.get(srcName);
      if (!node) {
        missing += 1;
        continue;
      }
      const t = node.getTranslation();
      const r = node.getRotation();
      const sr = nd.rest?.r || [0, 0, 0, 1];
      const st = nd.rest?.t || [0, 0, 0];
      const td = dist(t, st);
      const rd = qAngle(r, sr);
      maxTrans = Math.max(maxTrans, td);
      maxRot = Math.max(maxRot, rd);
      if (td > 0.1) t10 += 1;
      if (rd > 10) r10 += 1;
      if (rd > 30) r30 += 1;
      // 轨道首帧 vs 声明 rest：首帧本身不是 rest 的通道不能用 0..1 直接驱动
      const rk = nd.tracks?.rotation?.keys?.[0];
      if (rk && qAngle(rk.slice(1, 5), sr) > 10) firstKeyMismatch += 1;
      if (td > 0.05 || rd > 3) {
        worst.push({
          anim: animName,
          node: srcName,
          t: +td.toFixed(3),
          rot: +rd.toFixed(1),
          first: rk ? +qAngle(rk.slice(1, 5), sr).toFixed(1) : null,
        });
      }
      nodes.push({ srcName, td, rd });
    }
    if (nodes.length) {
      channelStats.push({
        anim: animName,
        nodes: nodes.length,
        maxT: +Math.max(...nodes.map((n) => n.td)).toFixed(3),
        maxR: +Math.max(...nodes.map((n) => n.rd)).toFixed(1),
      });
    }
  }
  worst.sort((a, b) => b.rot - a.rot || b.t - a.t);
  reports.push({
    family,
    glb: path.relative(ROOT, glbs[0]),
    poses: path.relative(ROOT, posePath),
    channels: Object.keys(poses.anims || {}).length,
    total,
    missing,
    t10,
    r10,
    r30,
    firstKeyMismatch,
    maxRot: +maxRot.toFixed(1),
    maxTrans: +maxTrans.toFixed(3),
    worst: worst.slice(0, 8),
    heavyChannels: channelStats
      .filter((c) => c.maxR > 10 || c.maxT > 0.15)
      .sort((a, b) => b.maxR - a.maxR)
      .slice(0, 8),
  });
}

const bad = reports.filter(
  (r) => !r.error && (r.r10 > 0 || r.missing > 0 || r.firstKeyMismatch > 0),
);
console.log(`families=${reports.length} bad=${bad.length}`);
for (const r of reports) {
  if (r.error) {
    console.log(`${r.family}: ERROR ${r.error}`);
    continue;
  }
  const flag =
    r.r10 > 0 || r.missing > 0 || r.firstKeyMismatch > 0 ? '!!' : 'ok';
  console.log(
    `${flag} ${r.family.padEnd(6)} nodes=${String(r.total).padStart(3)} miss=${String(r.missing).padStart(2)} rot>10=${String(r.r10).padStart(2)} >30=${String(r.r30).padStart(2)} trans>0.1=${String(r.t10).padStart(2)} first!=rest=${String(r.firstKeyMismatch).padStart(2)} maxR=${r.maxRot} maxT=${r.maxTrans}`,
  );
  if (flag === '!!') {
    for (const w of r.worst.slice(0, 4))
      console.log(
        `    ${w.anim} ${w.node} rot=${w.rot} t=${w.t} first=${w.first}`,
      );
  }
}
if (outJson) {
  fs.mkdirSync(path.dirname(outJson), { recursive: true });
  fs.writeFileSync(outJson, JSON.stringify(reports, null, 2));
  console.log(`wrote ${outJson}`);
}
