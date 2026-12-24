import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { precompressDir } from '../server/precompress.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const dist = join(ROOT, 'dist');
if (process.env.FLIGHTWEB_SKIP_PRECOMPRESS === '1') {
  process.exit(0);
}
if (!existsSync(dist)) {
  console.error('[precompress] dist/ missing; run vite build first');
  process.exit(1);
}
await precompressDir(dist, {
  cacheDir:
    process.env.FLIGHTWEB_PRECOMPRESS_CACHE === '0'
      ? null
      : join(ROOT, 'node_modules', '.cache', 'flightweb-precompress'),
  log: (message) => console.log(message),
});
