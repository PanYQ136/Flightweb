import fs from 'node:fs';
import path from 'node:path';
import { POSE_ROOT } from './pipelinePaths.mjs';

const root = POSE_ROOT;
const codes = fs.readdirSync(root).filter(d => fs.statSync(path.join(root,d)).isDirectory());
const groups = { flap: [], gear: [], spinner: [], reverse: [], unknown: [] };
for (const code of codes) {
  const file = path.join(root, code, `${code}.poses.json`);
  if (!fs.existsSync(file)) continue;
  const pose = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const [name, def] of Object.entries(pose.anims || {})) {
    const n = name;
    let g = 'unknown';
    if (/REVERS|THRUST_REV|REVERSER/i.test(n)) g='reverse';
    else if (/TRAILING_EDGE_FLAPS|^flaps?$|^FLAPS/i.test(n)) g='flap';
    else if (/GEAR|tire|wheel_roll/i.test(n)) g='gear';
    else if (/N1|ENG_SPIN|FAN|PROP|ROTATION_ANGLE|blur|blurred/i.test(n)) g='spinner';
    groups[g].push(`${code}:${name}(${Object.keys(def.nodes||{}).length})`);
  }
}
for (const [g, arr] of Object.entries(groups)) {
  console.log('\n##', g, arr.length);
  console.log([...new Set(arr)].slice(0,200).join('\n'));
}
