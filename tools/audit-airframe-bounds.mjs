// 成品 GLB 机体包围盒/稳健尺寸审计。输出每族真实机身尺寸：
// spanHalf（取左右灯位最大绝对值以外的几何水平半宽仅作参考）、bottomY/topY、
// tailZ/noseZ（1%/99% 顶点分位，排除偶发飞点）、长度。灯光锚点用这些值
// 把机尾/机腹/着陆灯夹回机体范围，避免落到机头或机身外。
// 用法: node tools/audit-airframe-bounds.mjs [--json out.json]
import fs from 'node:fs';
import path from 'node:path';
import { NodeIO } from '@gltf-transform/core';

const ROOT = path.resolve('public/models/fsltl');
const io = new NodeIO();
const args = process.argv.slice(2);
const jsonAt = args.indexOf('--json');
const outJson = jsonAt >= 0 ? args[jsonAt + 1] : null;

function candidateGlbs(family) {
  const dir = path.join(ROOT, family);
  return ['wide', 'line', 'official', 'base']
    .map((kind) => path.join(dir, `${family}-${kind}.glb`))
    .filter((p) => fs.existsSync(p));
}

function transformPoint(m, p) {
  return [
    m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
    m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
    m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14],
  ];
}

const families = fs
  .readdirSync(ROOT, { withFileTypes: true })
  .filter((d) => d.isDirectory() && !d.name.startsWith('_'))
  .map((d) => d.name)
  .filter((f) => fs.existsSync(path.join(ROOT, f, `${f}.poses.json`)))
  .sort();

const out = {};
for (const family of families) {
  const glbs = candidateGlbs(family);
  if (!glbs.length) {
    out[family] = { error: 'no-base-glb' };
    continue;
  }
  const doc = await io.read(glbs[0]);
  const xs = [];
  const ys = [];
  const zs = [];
  for (const node of doc.getRoot().listNodes()) {
    const mesh = node.getMesh();
    if (!mesh) continue;
    const world = node.getWorldMatrix();
    for (const prim of mesh.listPrimitives()) {
      const pos = prim.getAttribute('POSITION');
      if (!pos) continue;
      const count = pos.getCount();
      const step = Math.max(1, Math.floor(count / 2500));
      for (let i = 0; i < count; i += step) {
        const p = pos.getElement(i, []);
        const q = transformPoint(world, p);
        xs.push(q[0]);
        ys.push(q[1]);
        zs.push(q[2]);
      }
    }
  }
  if (!xs.length) {
    out[family] = { error: 'no-geometry' };
    continue;
  }
  const pct = (arr, p) => {
    const sorted = arr.slice().sort((a, b) => a - b);
    return sorted[
      Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))
    ];
  };
  const topY = Math.max(...ys);
  const bottomY = Math.min(...ys);
  const tailZ = pct(zs, 0.01);
  const noseZ = pct(zs, 0.99);
  out[family] = {
    spanHalf: +Math.max(
      Math.abs(pct(xs, 0.01)),
      Math.abs(pct(xs, 0.99)),
    ).toFixed(2),
    bottomY: +bottomY.toFixed(2),
    topY: +topY.toFixed(2),
    tailZ: +tailZ.toFixed(2),
    noseZ: +noseZ.toFixed(2),
    length: +(noseZ - tailZ).toFixed(2),
    glb: path.relative(ROOT, glbs[0]),
  };
}

console.log(JSON.stringify(out, null, 2));
if (outJson) {
  fs.mkdirSync(path.dirname(outJson), { recursive: true });
  fs.writeFileSync(outJson, JSON.stringify(out, null, 2));
  console.log(`wrote ${outJson}`);
}
