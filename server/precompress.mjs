/**
 * Build-time sidecar compression for `dist/`.
 *
 * Writes `<file>.br` and `<file>.gz` next to text-like build assets. server.mjs
 * serves a matching sidecar (when its mtime is not older than the source) and
 * falls back to the existing streaming gzip when no sidecar exists. Binary
 * models/images are never compressed here.
 */
import { createHash } from 'node:crypto';
import {
  mkdir,
  readFile,
  readdir,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib';
import { promisify } from 'node:util';

const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

export const PRECOMPRESS_EXTENSIONS = new Set([
  '.html',
  '.js',
  '.mjs',
  '.css',
  '.json',
  '.map',
  '.svg',
  '.xml',
  '.txt',
  '.gltf',
]);

const MIN_BYTES = 1024;
// q11 on every 200KB airport shard would slow ordinary dev builds without
// changing the wire budget much; keep q11 for the big runtime assets and use
// q9 for the many small files. CI can force a single quality via env.
const LARGE_FILE_BYTES = 64 * 1024;
const DEFAULT_BROTLI_QUALITY = 11;
const DEFAULT_SMALL_BROTLI_QUALITY = 9;
const CONCURRENCY = 4;

async function walk(dir, out = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) await walk(abs, out);
    else if (entry.isFile()) out.push(abs);
  }
  return out;
}

async function mapLimit(items, limit, worker) {
  let next = 0;
  const runners = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (next < items.length) {
        const index = next++;
        await worker(items[index], index);
      }
    },
  );
  await Promise.all(runners);
}

let tmpSeq = 0;

export async function writeAtomic(path, bytes) {
  const tmp = `${path}.${process.pid}.${++tmpSeq}.tmp`;
  await writeFile(tmp, bytes);
  await rename(tmp, path);
}

async function cachedRead(cachePath) {
  if (!cachePath) return null;
  return readFile(cachePath).catch(() => null);
}

async function cachedWrite(cachePath, bytes) {
  if (!cachePath) return;
  await writeAtomic(cachePath, bytes).catch(() => {});
}

/**
 * Resolve an optional cache directory and refuse one nested inside outDir.
 * Otherwise `pruneStaleSidecars` would treat cached `.br`/`.gz` files as
 * orphans and delete them.
 */
export function resolveSafeCacheDir(outDir, cacheDir) {
  if (!cacheDir) return null;
  const absOut = resolve(outDir);
  const absCache = resolve(cacheDir);
  const rel = relative(absOut, absCache);
  if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) {
    throw new Error(
      `precompress cacheDir must be outside outDir (got ${absCache})`,
    );
  }
  return absCache;
}

/**
 * Remove `.br`/`.gz` sidecars whose source is missing or no longer eligible.
 * Headless builds can leave stale sidecars when public assets are replaced;
 * pruning keeps the served tree consistent with the current source list.
 */
async function pruneStaleSidecars(allFiles, eligible, stats) {
  const eligibleSet = new Set(eligible);
  for (const file of allFiles) {
    const isBr = file.endsWith('.br');
    const isGz = file.endsWith('.gz');
    if (!isBr && !isGz) continue;
    const source = file.slice(0, -3);
    if (eligibleSet.has(source)) continue;
    await unlink(file).catch(() => {});
    stats.pruned++;
  }
}

export async function precompressDir(
  outDir,
  {
    minBytes = MIN_BYTES,
    brotliQuality = Number(process.env.FLIGHTWEB_BROTLI_QUALITY) || null,
    smallBrotliQuality = Number(process.env.FLIGHTWEB_BROTLI_SMALL_QUALITY) ||
      DEFAULT_SMALL_BROTLI_QUALITY,
    writeGzip = process.env.FLIGHTWEB_PRECOMPRESS_GZIP !== '0',
    // Optional content-addressed cache outside dist (e.g.
    // node_modules/.cache/flightweb-precompress). It makes repeat builds fast
    // while unchanged hashed assets still produce fresh, compatible sidecars.
    cacheDir = null,
    log = () => {},
  } = {},
) {
  const allFiles = await walk(outDir);
  const sources = allFiles.filter((abs) => {
    const ext = extname(abs).toLowerCase();
    return (
      PRECOMPRESS_EXTENSIONS.has(ext) &&
      !abs.endsWith('.br') &&
      !abs.endsWith('.gz')
    );
  });
  const eligible = [];
  const skipped = new Map();
  for (const abs of sources) {
    const info = await stat(abs).catch(() => null);
    if (!info || info.size <= minBytes) skipped.set(abs, info);
    else eligible.push(abs);
  }

  const stats = {
    files: 0,
    brBytes: 0,
    gzBytes: 0,
    rawBytes: 0,
    skipped: skipped.size,
    hits: 0,
    misses: 0,
    pruned: 0,
  };
  await pruneStaleSidecars(allFiles, eligible, stats);
  const safeCacheDir = resolveSafeCacheDir(outDir, cacheDir);
  if (safeCacheDir) {
    await mkdir(safeCacheDir, { recursive: true }).catch(() => {});
  }

  await mapLimit(eligible, CONCURRENCY, async (abs) => {
    const info = await stat(abs);
    const raw = await readFile(abs);
    const quality =
      brotliQuality ??
      (info.size >= LARGE_FILE_BYTES
        ? DEFAULT_BROTLI_QUALITY
        : smallBrotliQuality);
    const key = createHash('sha256').update(raw).digest('hex');
    const brCache = safeCacheDir
      ? join(safeCacheDir, `${key}-q${quality}.br`)
      : null;
    const gzCache = safeCacheDir ? join(safeCacheDir, `${key}-gz9.gz`) : null;
    const brCached = await cachedRead(brCache);
    const gzCached = writeGzip ? await cachedRead(gzCache) : null;
    if (brCached && (!writeGzip || gzCached)) stats.hits++;
    else stats.misses++;

    let br = brCached;
    if (!br) {
      br = await brotliAsync(raw, {
        params: { [zlibConstants.BROTLI_PARAM_QUALITY]: quality },
      });
      await cachedWrite(brCache, br);
    }
    await writeAtomic(`${abs}.br`, br);
    stats.brBytes += br.length;

    if (writeGzip) {
      let gz = gzCached;
      if (!gz) {
        gz = await gzipAsync(raw, { level: 9 });
        await cachedWrite(gzCache, gz);
      }
      await writeAtomic(`${abs}.gz`, gz);
      stats.gzBytes += gz.length;
    }
    stats.rawBytes += info.size;
    stats.files++;
  });
  log(
    `[precompress] ${stats.files} files: raw ${(stats.rawBytes / 1048576).toFixed(2)} MiB -> br ${(stats.brBytes / 1048576).toFixed(2)} MiB` +
      (writeGzip ? ` / gz ${(stats.gzBytes / 1048576).toFixed(2)} MiB` : '') +
      (stats.hits ? `, cache ${stats.hits}/${stats.files}` : '') +
      (stats.skipped ? `, ${stats.skipped} skipped` : '') +
      (stats.pruned ? `, ${stats.pruned} stale removed` : ''),
  );
  return stats;
}
