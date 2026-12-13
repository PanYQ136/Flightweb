// 灯位锚点审计：按成品 GLB 的稳健机体尺寸检查所有灯点是否仍在机体内，
// 并校验航行灯左右位置、尾灯高度、后/腹信标和着陆灯前后关系。
// 用法: node tools/audit-light-anchors.mjs [--json out.json] [--family a320]
import fs from 'node:fs';
import path from 'node:path';
import {
  AIRCRAFT_LIGHTS,
  AIRFRAME_BOUNDS,
  anchorsForFamily,
} from '../src/layers/flights/aircraftLightAnchors.js';

const args = process.argv.slice(2);
const jsonAt = args.indexOf('--json');
const outJson = jsonAt >= 0 ? args[jsonAt + 1] : null;
const onlyAt = args.indexOf('--family');
const only = onlyAt >= 0 ? args[onlyAt + 1]?.toLowerCase() : null;

const families = Object.keys(AIRCRAFT_LIGHTS).filter(
  (family) => !only || family === only,
);
// sf34 的 CSL 帧轴与 FSLTL 成品 bounds 不同，单独校验会误报。
const SKIP = new Set(['sf34']);
const reports = [];
let failures = 0;

for (const family of families) {
  const bounds = AIRFRAME_BOUNDS[family];
  const anchors = anchorsForFamily(family) || [];
  if (!bounds || SKIP.has(family)) {
    reports.push({ family, skipped: 'special-frame' });
    console.log(`-- ${family.padEnd(6)} skipped (special frame)`);
    continue;
  }
  const height = bounds.top - bounds.bottom;
  const length = bounds.nose - bounds.tail;
  const byId = new Map(anchors.map((def) => [def.id, def]));
  const issues = [];
  const check = (id) => {
    const p = byId.get(id)?.p;
    if (!Array.isArray(p)) {
      issues.push(`${id}:missing`);
      return null;
    }
    if (p[1] < bounds.bottom - 0.2 || p[1] > bounds.top + 0.2)
      issues.push(
        `${id}:y=${p[1].toFixed(2)} outside ${bounds.bottom}..${bounds.top}`,
      );
    if (p[2] < bounds.tail - 0.2 || p[2] > bounds.nose + 0.2)
      issues.push(
        `${id}:z=${p[2].toFixed(2)} outside ${bounds.tail}..${bounds.nose}`,
      );
    if (!Number.isFinite(p[0]) || Math.abs(p[0]) > length * 1.2)
      issues.push(`${id}:x=${p[0]} invalid`);
    return p;
  };
  const navL = check('nav-left');
  const navR = check('nav-right');
  const strobeL = check('strobe-left');
  const strobeR = check('strobe-right');
  const tail = check('nav-tail');
  const beaconTail = check('beacon-tail-l');
  const belly = check('beacon-belly-l');
  const landing = check('landing-left');

  if (navL && navR) {
    if (!(navL[0] < 0 && navR[0] > 0)) issues.push('nav:left-right-sign');
    if (Math.abs(Math.abs(navL[0]) - Math.abs(navR[0])) > 0.5)
      issues.push('nav:asymmetric');
  }
  if (strobeL && strobeR) {
    if (!(strobeL[0] < 0 && strobeR[0] > 0))
      issues.push('strobe:left-right-sign');
  }
  if (tail) {
    if (tail[1] < bounds.bottom + height * 0.55)
      issues.push(`nav-tail:height=${tail[1].toFixed(2)}`);
    if (tail[2] > bounds.tail + length * 0.12)
      issues.push(`nav-tail:z=${tail[2].toFixed(2)} not at tail`);
  }
  if (beaconTail) {
    if (beaconTail[2] > bounds.tail + length * 0.35)
      issues.push(`beacon-tail:z=${beaconTail[2].toFixed(2)} not rear`);
    if (beaconTail[1] < bounds.bottom + height * 0.25)
      issues.push(`beacon-tail:y=${beaconTail[1].toFixed(2)} too low`);
  }
  if (belly && belly[1] > bounds.bottom + height * 0.3)
    issues.push(`beacon-belly:y=${belly[1].toFixed(2)} not belly`);
  if (landing) {
    if (landing[2] < bounds.nose - length * 0.3)
      issues.push(`landing:z=${landing[2].toFixed(2)} not nose`);
    if (landing[1] > bounds.bottom + height * 0.35)
      issues.push(`landing:y=${landing[1].toFixed(2)} too high`);
  }

  const report = {
    family,
    bounds,
    anchors: anchors.map((def) => ({ id: def.id, p: def.p })),
    issues,
  };
  reports.push(report);
  if (issues.length) failures += 1;
  console.log(
    `${issues.length ? '!!' : 'ok'} ${family.padEnd(6)} tail=(${tail
      ?.map((v) => v.toFixed(2))
      .join(',')}) ` +
      `beaconTail=(${beaconTail?.map((v) => v.toFixed(2)).join(',')}) ` +
      `belly=(${belly?.map((v) => v.toFixed(2)).join(',')}) ` +
      `landing=(${landing?.map((v) => v.toFixed(2)).join(',')})`,
  );
  for (const issue of issues) console.log(`    ${issue}`);
}

console.log(`families=${families.length} failures=${failures}`);
if (outJson) {
  fs.mkdirSync(path.dirname(outJson), { recursive: true });
  fs.writeFileSync(outJson, JSON.stringify(reports, null, 2));
  console.log(`wrote ${outJson}`);
}
if (failures > 0) process.exitCode = 1;
