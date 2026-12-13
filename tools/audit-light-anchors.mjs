// 审计灯位锚点 vs 成品 GLB 的真实几何极值。
// 用法: node tools/audit-light-anchors.mjs [--json out.json]
// GLB raw 轴：x=机头前、y=上、z=右展向。
// 锚点表轴：[右展向, 上, 机头前] = [-z, y, x]。
import fs from 'node:fs';
import path from 'node:path';
import { NodeIO } from '@gltf-transform/core';
import { AIRCRAFT_LIGHTS } from '../src/layers/flights/aircraftLightAnchors.js';

const ROOT = path.resolve('public/models/fsltl');
const io = new NodeIO();
const args = process.argv.slice(2);
const jsonAt = args.indexOf('--json');
const outJson = jsonAt >= 0 ? args[jsonAt + 1] : null;
const onlyAt = args.indexOf('--family');
const only = onlyAt >= 0 ? args[onlyAt + 1]?.toLowerCase() : null;

function baseGlb(family) {
  for (const kind of ['wide', 'line', 'official', 'base']) {
    const p = path.join(ROOT, family, `${family}-${kind}.glb`);
    if (fs.existsSync(p)) return p;
  }
  const dir = path.join(ROOT, family);
  if (!fs.existsSync(dir)) return null;
  const all = fs.readdirSync(dir).filter((n) => n.endsWith('.glb'));
  const base = all.find((n) => !/liver|texture|tex|baked|official/i.test(n));
  return base ? path.join(dir, base) : all[0] ? path.join(dir, all[0]) : null;
}

function apply(m, v) {
  return [
    m[0] * v[0] + m[4] * v[1] + m[8] * v[2] + m[12],
    m[1] * v[0] + m[5] * v[1] + m[9] * v[2] + m[13],
    m[2] * v[0] + m[6] * v[1] + m[10] * v[2] + m[14],
  ];
}

const families = only ? [only] : Object.keys(AIRCRAFT_LIGHTS).filter((f) => baseGlb(f));
const reports = [];
for (const family of families) {
  const glb = baseGlb(family);
  if (!glb) { reports.push({ family, error: 'no-glb' }); continue; }
  const doc = await io.read(glb);
  const root = doc.getRoot();
  const bbox = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
  let wingL = null, wingR = null, tailTop = null, belly = null;
  let n = 0;
  for (const node of root.listNodes()) {
    const mesh = node.getMesh();
    if (!mesh) continue;
    const wm = node.getWorldMatrix();
    for (const prim of mesh.listPrimitives()) {
      const pos = prim.getAttribute('POSITION');
      const arr = pos?.getArray();
      if (!arr) continue;
      for (let i = 0; i < arr.length; i += 3) {
        const p = apply(wm, [arr[i], arr[i + 1], arr[i + 2]]);
        n += 1;
        for (let k = 0; k < 3; k++) {
          bbox.min[k] = Math.min(bbox.min[k], p[k]);
          bbox.max[k] = Math.max(bbox.max[k], p[k]);
        }
        // 左/右翼尖：raw z 极值。排除明显低于机身/发动机挂架的顶点。
        if (!wingL || p[2] < wingL[2]) wingL = p;
        if (!wingR || p[2] > wingR[2]) wingR = p;
        // 垂尾顶：raw y 最大，要求靠机尾（x<0），排除机头/机背高点。
        if (p[0] < 2 && (!tailTop || p[1] > tailTop[1])) tailTop = p;
        // 机腹最低点，靠近中线
        if (Math.abs(p[2]) < 1.5 && (!belly || p[1] < belly[1])) belly = p;
      }
    }
  }
  const anchors = AIRCRAFT_LIGHTS[family] || [];
  const navTail = anchors.find((a) => a.id === 'nav-tail');
  const navL = anchors.find((a) => a.id === 'nav-left');
  const navR = anchors.find((a) => a.id === 'nav-right');
  const wingSpanHalf = Math.max(Math.abs(bbox.min[2]), Math.abs(bbox.max[2]));
  const height = bbox.max[1] - bbox.min[1];
  const tailAnchor = navTail ? navTail.p : [0, 0, 0];
  const tailExpected = tailTop ? [-tailTop[2], tailTop[1], tailTop[0]] : null;
  const wingLExpected = wingL ? [-wingL[2], wingL[1], wingL[0]] : null;
  const wingRExpected = wingR ? [-wingR[2], wingR[1], wingR[0]] : null;
  reports.push({
    family,
    glb: path.relative(ROOT, glb),
    vertices: n,
    bbox: { min: bbox.min.map((v) => +v.toFixed(2)), max: bbox.max.map((v) => +v.toFixed(2)) },
    spanHalf: +wingSpanHalf.toFixed(2),
    height: +height.toFixed(2),
    navTail: {
      got: tailAnchor,
      expected: tailExpected,
      verticalPct: +(tailAnchor[1] / height * 100).toFixed(1),
      spanPct: +(Math.abs(navL?.p[0] || 0) / wingSpanHalf * 100).toFixed(1),
    },
    wingL: { got: navL?.p, expected: wingLExpected },
    wingR: { got: navR?.p, expected: wingRExpected },
  });
  const flag =
    tailAnchor[1] < height * 0.55 ||
    Math.abs(navL?.p[0] || 0) < wingSpanHalf * 0.8;
  console.log(
    `${flag ? '!!' : 'ok'} ${family.padEnd(6)} spanHalf=${wingSpanHalf.toFixed(1)} H=${height.toFixed(1)} ` +
      `tailZ=${tailAnchor[1].toFixed(2)} (${(tailAnchor[1] / height * 100).toFixed(0)}%) ` +
      `wing=${Math.abs(navL?.p[0] || 0).toFixed(1)} (${(Math.abs(navL?.p[0] || 0) / wingSpanHalf * 100).toFixed(0)}%)`,
  );
  if (flag) {
    console.log(`    tailGot=${tailAnchor.map(v=>v.toFixed(1))} expected=${tailExpected?.map(v=>v.toFixed(1))}`);
    console.log(`    wingGot=${navL?.p.map(v=>v.toFixed(1))} expected=${wingLExpected?.map(v=>v.toFixed(1))}`);
  }
}
if (outJson) {
  fs.mkdirSync(path.dirname(outJson), { recursive: true });
  fs.writeFileSync(outJson, JSON.stringify(reports, null, 2));
  console.log(`wrote ${outJson}`);
}
