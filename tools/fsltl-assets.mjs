#!/usr/bin/env node
/**
 * FSLTL runtime asset pack + reproducibility lock.
 *
 * Problem: public/models/fsltl (1.8GB, mostly generated texture atlases) and
 * ../02-成品资产/out/fsltl-baked (1.3GB baked liveries) are local-only. They are
 * far too large for ordinary git, so a fresh clone cannot render the same
 * aircraft. This tool records every file (size + SHA-256) in a small lock file,
 * creates a single 7z release pack outside the repo, and can verify/restore it.
 *
 * Usage:
 *   node tools/fsltl-assets.mjs scan
 *   node tools/fsltl-assets.mjs pack [--out <file.7z>]
 *   node tools/fsltl-assets.mjs verify [--allow-missing] [--pack <file.7z>]
 *   node tools/fsltl-assets.mjs restore [--pack <file.7z>] [--dest <dir>]
 *
 * Default pack: D:\FlightWeb\02-成品资产\packages\flightweb-fsltl-assets-<date>.7z
 * The archive stores paths relative to D:\FlightWeb, so restore --dest D:\FlightWeb
 * recreates both runtime roots in place.
 *
 * License: FSLTL / X-CSL models and airline paints are for local, non-commercial
 * use only. Do not publish this pack or push it to a remote.
 */
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, statSync } from 'node:fs';
import {
  mkdir,
  readFile,
  readdir,
  stat,
  writeFile,
} from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const WEB_ROOT = path.resolve(ROOT, '..', '..');
const LOCK = path.join(ROOT, 'data', 'fsltl-assets.lock.json');
const DEFAULT_PACK_DIR = path.join(WEB_ROOT, '02-成品资产', 'packages');
const SEVEN_ZIP =
  process.env.SEVEN_ZIP ||
  (existsSync('D:\\Hermes\\tools\\7z.exe')
    ? 'D:\\Hermes\\tools\\7z.exe'
    : '7z');

const ROOTS = [
  {
    id: 'public-fsltl',
    dir: path.join(ROOT, 'public', 'models', 'fsltl'),
    archivePrefix: '01-运行核心/flight-web/public/models/fsltl',
  },
  {
    id: 'fsltl-baked',
    dir: path.join(WEB_ROOT, '02-成品资产', 'out', 'fsltl-baked'),
    archivePrefix: '02-成品资产/out/fsltl-baked',
  },
];

const IGNORED_NAMES = new Set(['.DS_Store', 'Thumbs.db']);

function usage() {
  console.log(
    [
      'Usage:',
      '  node tools/fsltl-assets.mjs scan',
      '  node tools/fsltl-assets.mjs pack [--out <file.7z>]',
      '  node tools/fsltl-assets.mjs verify [--allow-missing] [--pack <file.7z>]',
      '  node tools/fsltl-assets.mjs restore [--pack <file.7z>] [--dest <dir>]',
    ].join('\n'),
  );
}

function parse(argv) {
  const opts = { cmd: argv[2] };
  for (let i = 3; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out') opts.out = argv[++i];
    else if (arg === '--pack') opts.pack = argv[++i];
    else if (arg === '--dest') opts.dest = argv[++i];
    else if (arg === '--allow-missing') opts.allowMissing = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return opts;
}

function toPosix(value) {
  return value.replaceAll('\\', '/');
}

function hashFile(file) {
  return new Promise((resolvePromise, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(file);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolvePromise(hash.digest('hex')));
  });
}

async function walk(dir, { allowMissing = false } = {}) {
  if (!existsSync(dir)) {
    if (allowMissing) return [];
    throw new Error(`asset root missing: ${dir}`);
  }
  const out = [];
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      if (IGNORED_NAMES.has(entry.name)) continue;
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(abs);
      else if (entry.isFile()) out.push(abs);
    }
  }
  return out.sort();
}

async function scan({ allowMissing = false } = {}) {
  const roots = [];
  const files = [];
  for (const root of ROOTS) {
    const absFiles = await walk(root.dir, { allowMissing });
    let bytes = 0;
    for (const abs of absFiles) {
      const info = await stat(abs);
      const rel = toPosix(path.relative(root.dir, abs));
      bytes += info.size;
      files.push({
        root: root.id,
        path: rel,
        bytes: info.size,
        sha256: await hashFile(abs),
      });
    }
    roots.push({
      id: root.id,
      archivePrefix: root.archivePrefix,
      localDir: toPosix(path.relative(WEB_ROOT, root.dir)),
      fileCount: absFiles.length,
      bytes,
    });
  }
  return {
    schemaVersion: 1,
    generatedBy: 'tools/fsltl-assets.mjs',
    note: 'Local-only FSLTL / X-CSL assets. Do not publish or push. Restore with npm run fsltl:assets:restore.',
    roots,
    files,
    packs: [],
  };
}

async function loadLock() {
  if (!existsSync(LOCK)) throw new Error(`lock file missing: ${LOCK}`);
  return JSON.parse(await readFile(LOCK, 'utf8'));
}

function lockSummary(doc) {
  return doc.roots
    .map(
      (root) =>
        `${root.id}: ${root.fileCount} files / ${(root.bytes / 1024 ** 3).toFixed(2)} GiB`,
    )
    .join('\n');
}

async function writeLock(doc) {
  await writeFile(LOCK, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
}

function run7z(args, label) {
  const result = spawnSync(SEVEN_ZIP, args, {
    cwd: WEB_ROOT,
    stdio: 'inherit',
    windowsHide: true,
  });
  if (result.error) throw new Error(`${label}: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`${label}: 7z exit ${result.status}`);
}

function localDateStamp() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
}

async function pack(opts) {
  const doc = await scan();
  const date = localDateStamp();
  const out = path.resolve(
    opts.out ||
      path.join(DEFAULT_PACK_DIR, `flightweb-fsltl-assets-${date}.7z`),
  );
  await mkdir(path.dirname(out), { recursive: true });
  if (existsSync(out)) throw new Error(`refusing to overwrite existing pack: ${out}`);
  const archivePaths = ROOTS.map((root) => root.archivePrefix);
  console.log(`packing ${archivePaths.join(', ')} -> ${out}`);
  run7z(
    ['a', '-t7z', '-mx=3', '-mmt=on', '-y', out, ...archivePaths],
    'pack',
  );
  const info = statSync(out);
  doc.packs = [
    {
      id: 'flightweb-fsltl-assets',
      file: toPosix(path.relative(WEB_ROOT, out)),
      bytes: info.size,
      sha256: await hashFile(out),
      format: '7z',
      extractRoot: '.',
      createdAt: new Date().toISOString(),
    },
  ];
  await writeLock(doc);
  console.log(lockSummary(doc));
  console.log(`pack: ${out}`);
  console.log(`sha256: ${doc.packs[0].sha256}`);
}

async function verify(opts) {
  const doc = await loadLock();
  const errors = [];
  let checked = 0;
  let missing = 0;
  let total = 0;
  for (const root of doc.roots) {
    const absRoot = path.join(WEB_ROOT, root.localDir);
    if (!existsSync(absRoot)) {
      if (opts.allowMissing) {
        missing += root.fileCount;
        continue;
      }
      errors.push(`missing root: ${root.localDir}`);
      continue;
    }
    for (const file of doc.files.filter((entry) => entry.root === root.id)) {
      const abs = path.join(absRoot, file.path);
      if (!existsSync(abs)) {
        missing++;
        if (!opts.allowMissing) errors.push(`missing file: ${root.localDir}/${file.path}`);
        continue;
      }
      const info = statSync(abs);
      if (info.size !== file.bytes) {
        errors.push(`size mismatch: ${root.localDir}/${file.path}`);
        continue;
      }
      const sha = await hashFile(abs);
      if (sha !== file.sha256) {
        errors.push(`sha256 mismatch: ${root.localDir}/${file.path}`);
        continue;
      }
      checked++;
      total += info.size;
    }
  }

  if (opts.pack) {
    const packAbs = path.resolve(opts.pack);
    if (!existsSync(packAbs)) errors.push(`missing pack: ${packAbs}`);
    else {
      const meta = doc.packs.find(
        (entry) => path.resolve(WEB_ROOT, entry.file) === packAbs,
      );
      if (meta) {
        const info = statSync(packAbs);
        if (info.size !== meta.bytes) errors.push(`pack size mismatch: ${packAbs}`);
        if ((await hashFile(packAbs)) !== meta.sha256)
          errors.push(`pack sha256 mismatch: ${packAbs}`);
      }
    }
  }

  for (const error of errors) console.error(`FAIL ${error}`);
  if (errors.length) {
    console.error(
      `verify failed: ${errors.length} error(s), ${checked} file(s) ok, ${missing} missing`,
    );
    process.exitCode = 1;
    return;
  }
  console.log(
    `asset lock verified: ${checked} file(s), ${(total / 1024 ** 3).toFixed(2)} GiB${missing ? `, ${missing} missing (allowed)` : ''}`,
  );
}

async function restore(opts) {
  const doc = await loadLock();
  const packMeta = opts.pack
    ? doc.packs.find(
        (entry) =>
          path.resolve(WEB_ROOT, entry.file) === path.resolve(opts.pack),
      )
    : doc.packs[0];
  if (!packMeta) throw new Error('no pack recorded in lock file; run pack first');
  const packAbs = path.resolve(WEB_ROOT, packMeta.file);
  if (!existsSync(packAbs)) throw new Error(`pack missing: ${packAbs}`);
  const sha = await hashFile(packAbs);
  if (sha !== packMeta.sha256) throw new Error(`pack sha256 mismatch: ${packAbs}`);
  const dest = path.resolve(opts.dest || WEB_ROOT);
  console.log(`restoring ${packMeta.file} -> ${dest}`);
  run7z(['x', '-y', `-o${dest}`, packAbs], 'restore');
  await verify({ pack: packAbs });
}

async function main() {
  const opts = parse(process.argv);
  if (!opts.cmd || opts.cmd === '--help' || opts.cmd === '-h') {
    usage();
    return;
  }
  if (opts.cmd === 'scan') {
    const doc = await scan();
    await writeLock(doc);
    console.log(lockSummary(doc));
    console.log(`lock: ${LOCK}`);
    return;
  }
  if (opts.cmd === 'pack') return pack(opts);
  if (opts.cmd === 'verify') return verify(opts);
  if (opts.cmd === 'restore') return restore(opts);
  throw new Error(`unknown command: ${opts.cmd}`);
}

await main();
