import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import {
  isEtagHit,
  parseAcceptEncoding,
  pickEncoding,
} from '../server/encoding.mjs';
import {
  precompressDir,
  resolveSafeCacheDir,
  writeAtomic,
} from '../server/precompress.mjs';

test('parseAcceptEncoding handles q-values, wildcard and malformed q', () => {
  const parsed = parseAcceptEncoding('br;q=0.8, gzip;q=0.5, *;q=0');
  assert.equal(parsed.get('br'), 0.8);
  assert.equal(parsed.get('gzip'), 0.5);
  assert.equal(parsed.get('*'), 0);
  assert.equal(parseAcceptEncoding('gzip;q=oops').get('gzip'), 0);
  assert.equal(parseAcceptEncoding('br;q=0, br;q=0.7').get('br'), 0.7);
  assert.equal(parseAcceptEncoding('BR;q=0.38').get('br'), 0.38);
});

test('pickEncoding negotiates br > gzip > identity and honors explicit refusals', () => {
  assert.equal(pickEncoding('gzip, deflate, br, zstd'), 'br');
  assert.equal(pickEncoding('gzip, deflate'), 'gzip');
  assert.equal(pickEncoding('identity'), 'identity');
  assert.equal(pickEncoding(''), 'identity');
  assert.equal(pickEncoding('br;q=0, gzip;q=1'), 'gzip');
  assert.equal(pickEncoding('br;q=0, gzip;q=0'), 'identity');
  assert.equal(pickEncoding('*;q=0'), 'identity');
  assert.equal(pickEncoding('identity;q=1, br;q=0.5, gzip;q=0.4'), 'identity');
  assert.equal(pickEncoding('br;q=0.5, gzip;q=0.6'), 'gzip');
  assert.equal(pickEncoding('br', { allowBr: false }), 'identity');
  assert.equal(pickEncoding('gzip;q=0.5, *;q=0'), 'gzip');
});

test('isEtagHit matches exact weak ETag, comma lists and star', () => {
  const etag = 'W/"abc-123-br"';
  assert.equal(isEtagHit(etag, etag), true);
  assert.equal(isEtagHit(`W/"x", ${etag}`, etag), true);
  assert.equal(isEtagHit('*', etag), true);
  assert.equal(isEtagHit('W/"abc-123"', etag), false);
  assert.equal(isEtagHit('', etag), false);
});

test('resolveSafeCacheDir rejects cache directories inside outDir', () => {
  assert.equal(resolveSafeCacheDir('/tmp/dist', null), null);
  assert.equal(
    resolveSafeCacheDir('/tmp/dist', '/tmp/cache'),
    resolvePath('/tmp/cache'),
  );
  assert.throws(() => resolveSafeCacheDir('/tmp/dist', '/tmp/dist/.cache'));
  assert.throws(() => resolveSafeCacheDir('/tmp/dist', '/tmp/dist'));
});

test('writeAtomic replaces content and leaves no temp files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'flight-atomic-'));
  try {
    const target = join(dir, 'asset.js.br');
    await writeAtomic(target, Buffer.from('first'));
    await writeAtomic(target, Buffer.from('second'));
    assert.equal(await readFile(target, 'utf8'), 'second');
    assert.deepEqual(await readdir(dir), ['asset.js.br']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('precompressDir writes br/gz sidecars for text assets only', async () => {
  const root = await mkdtemp(join(tmpdir(), 'flight-precompress-'));
  let cacheDir = null;
  try {
    await mkdir(join(root, 'assets'), { recursive: true });
    const js = 'export const answer = 42;\n'.repeat(120);
    const png = Buffer.alloc(4096, 7);
    await writeFile(join(root, 'assets', 'app.js'), js);
    await writeFile(join(root, 'assets', 'tiny.js'), '1+1');
    await writeFile(join(root, 'assets', 'logo.png'), png);
    await writeFile(join(root, 'assets', 'orphan.js.br'), 'stale');
    cacheDir = await mkdtemp(join(tmpdir(), 'flight-pre-cache-'));
    const stats = await precompressDir(root, { writeGzip: true, cacheDir });
    assert.equal(stats.files, 1);
    assert.equal(stats.pruned, 1);
    const br = await readFile(join(root, 'assets', 'app.js.br'));
    const gz = await readFile(join(root, 'assets', 'app.js.gz'));
    assert.equal(brotliDecompressSync(br).toString(), js);
    assert.equal(gunzipSync(gz).toString(), js);
    await assert.rejects(readFile(join(root, 'assets', 'tiny.js.br')));
    await assert.rejects(readFile(join(root, 'assets', 'logo.png.br')));
    await assert.rejects(readFile(join(root, 'assets', 'orphan.js.br')));
    // A second run must reuse cache and must not create sidecars for sidecars.
    const again = await precompressDir(root, { writeGzip: false, cacheDir });
    assert.equal(again.files, 1);
    assert.equal(again.hits, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
    if (cacheDir) await rm(cacheDir, { recursive: true, force: true });
  }
});
