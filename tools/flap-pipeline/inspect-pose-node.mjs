import fs from 'node:fs';
import { POSE_ROOT } from './pipelinePaths.mjs';
const root = POSE_ROOT;
const [code, match] = process.argv.slice(2);
const pose = JSON.parse(fs.readFileSync(`${root}/${code}/${code}.poses.json`, 'utf8'));
for (const [name, def] of Object.entries(pose.anims||{})) {
  if (!match || name.toLowerCase().includes(match.toLowerCase())) {
    console.log('\nANIM', name, 'tmax', def.tmax);
    for (const [node, nd] of Object.entries(def.nodes||{})) {
      console.log('NODE', node, 'rest', nd.rest, 'tracks', Object.keys(nd.tracks||{}));
      if (nd.tracks?.rotation) console.log(' rot keys', nd.tracks.rotation.keys.slice(0,5));
      if (nd.tracks?.translation) console.log(' trans keys', nd.tracks.translation.keys.slice(0,5));
    }
  }
}
