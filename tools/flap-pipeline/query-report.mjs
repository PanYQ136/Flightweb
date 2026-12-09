import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const r = JSON.parse(fs.readFileSync(path.join(HERE, 'output', 'flap-scan-report.json'), 'utf8'));
const names = process.argv.slice(2);
for (const name of names) {
  const x = r.find((z) => z.file === name);
  if (!x) continue;
  console.log('\n##', name, x.nodeCount);
  for (const n of x.nodes) {
    console.log(n.role.padEnd(13), n.name, '|', n.parent, '| mesh', n.mesh);
  }
}
