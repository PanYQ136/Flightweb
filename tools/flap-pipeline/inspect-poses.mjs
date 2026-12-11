import fs from 'node:fs';
import path from 'node:path';
import { POSE_ROOT } from './pipelinePaths.mjs';

const root = POSE_ROOT;
for (const code of process.argv.slice(2) || ['a332','b744','at75','e290']) {
  const file = path.join(root, code, `${code}.poses.json`);
  const pose = JSON.parse(fs.readFileSync(file, 'utf8'));
  console.log('\n===', code, 'tmax?', Object.keys(pose).join(','));
  for (const [name, def] of Object.entries(pose.anims || {})) {
    const nodes = Object.entries(def.nodes || {});
    const tracks = new Set();
    for (const nd of nodes) for (const k of Object.keys(nd[1].tracks || {})) tracks.add(k);
    console.log(`${name} | nodes=${nodes.length} tmax=${def.tmax} tracks=${[...tracks].join(',')}`);
  }
}
