/**
 * Batch A1 开发残留审计与隔离清除
 * 参数：默认 DRY-RUN
 *       --apply           移入隔离区（不直接删，合并 manifest）
 *       --allow-asobo     将 FSLTL_Asobo_*.glb 纳入候选（须先人工核实非 GA 回退）
 *       --allow-generic   将 FSLTL_Generic_Medium.glb 纳入候选
 *       --tex-json <path> 可选指定 fsltlTextures.json
 *       --rollback        从隔离区恢复（若已 --purge 则拒绝）
 *       --purge           彻底删除隔离区（不进回收站，写入 purgedAt）
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  PATHS,
  assertInsideRoot,
  atomicReplaceFile,
  ensureDirSync,
  parseArgs,
  sha256File,
  walkFiles,
  writeCsv,
  writeJsonAtomic,
} from './_common.mjs';

const DEV_TEX_WHITELIST = [
  '_a320_CCA_mirror.png', '_official_a320.png', '_uv4.png', '_uvbands.png', '_uvgrid.png',
  'a320_atlas.png', 'a320_atlas_v2.png', 'a320_atlas_v3.png', 'a320_atlas_v5.png',
  'a320_atlas_v6.png', 'a320_atlas_v7.png', 'a320_atlas_v8.png',
  'cline_atlas_AAL.png', 'cline_atlas_CCA.png',
];

const BAKED_DEV_DIRS = ['shots', '_broken', '_propfix_backup_20261208', 'verify-new', 'su95-official2'];
const B789_EXP_RE = /(?:^|[._-])(before_hinge|hinged_v1|hinged|cut|flaps|split|wing)(?:[._-]|$)/i;
const PROTECTED_BAKED_NAMES = new Set([
  'FSLTL_B789.glb', 'FSLTL_SU95.glb', 'FSLTL_A388.glb', 'b789-anim.glb', 'b789-wide.glb',
]);

const QUARANTINE_DIR = path.join(PATHS.logsRoot, 'quarantine-batch-a1');
const MANIFEST_JSON = path.join(PATHS.logsRoot, 'batch-a1-manifest.json');
const REPORT_CSV = path.join(PATHS.reportRoot, 'batch-a1-cleanup.csv');
const SKIPPED_LARGE_CSV = path.join(PATHS.reportRoot, 'batch-a1-skipped-large.csv');
const ASSET_OPT_PREFIX = (path.resolve(PATHS.projectRoot, 'tools/asset-opt').toLowerCase() + path.sep);
const EXCLUDE_GENERATED = new Set(['fsltltextures.json', 'fsltl-assets.lock.json', 'glb-uv-audit.json']);
const TEXT_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.vue', '.json', '.md', '.yml', '.yaml',
  '.html', '.css', '.scss', '.ps1', '.bat', '.sh', '.toml', '.ini', '.txt', '.env',
]);
const MAX_SCAN_BYTES = 5 * 1024 * 1024;

async function collectRepoTextCorpus() {
  const scanRoots = [
    'src', 'tools', 'scripts', 'test', 'tests', 'e2e', 'data',
    'public', 'config', 'plugins', 'api', '.github',
  ].map((d) => path.join(PATHS.projectRoot, d));
  const rootFiles = [
    'index.html', 'server.mjs', 'package.json',
    'vite.config.js', 'vite.config.ts', 'vite.config.mjs',
  ].map((f) => path.join(PATHS.projectRoot, f)).filter((f) => fs.existsSync(f));

  const files = [...rootFiles];
  for (const r of scanRoots) {
    if (!fs.existsSync(r)) continue;
    const found = await walkFiles(r, {
      filter: (full, name) => {
        const low = path.resolve(full).toLowerCase();
        if (low.includes(`${path.sep}node_modules${path.sep}`)) return false;
        if (low.startsWith(ASSET_OPT_PREFIX)) return false;
        if (EXCLUDE_GENERATED.has(name.toLowerCase())) return false;
        if (name.toLowerCase().startsWith('.env')) return true;
        return TEXT_EXTS.has(path.extname(name).toLowerCase());
      },
    });
    files.push(...found);
  }
  const seen = new Set();
  const corpus = [];
  const skippedLarge = [];
  for (const f of files) {
    const key = path.resolve(f).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const st = await fsp.stat(f);
    if (st.size > MAX_SCAN_BYTES) {
      skippedLarge.push({ file: f.replace(/\\/g, '/'), bytes: st.size });
      continue;
    }
    corpus.push({ file: f.replace(/\\/g, '/'), content: await fsp.readFile(f, 'utf8') });
  }
  return { corpus, skippedLarge };
}

function findNeedles(needles, corpus) {
  const hits = new Set();
  for (const item of corpus) {
    for (const nd of needles) {
      if (nd && item.content.includes(nd)) {
        hits.add(item.file);
        break;
      }
    }
  }
  return [...hits].sort();
}

async function buildCandidates({ allowAsobo, allowGeneric }) {
  const items = [];
  for (const name of DEV_TEX_WHITELIST) {
    const full = path.join(PATHS.fsltlTex, name);
    if (fs.existsSync(full)) {
      const st = await fsp.stat(full);
      items.push({ category: 'dev-tex', full, rel: `fsltl/tex/${name}`, bytes: st.size, needles: [name, path.parse(name).name] });
    }
  }
  for (const d of BAKED_DEV_DIRS) {
    const dirFull = path.join(PATHS.bakedDir, d);
    if (!fs.existsSync(dirFull)) continue;
    const subFiles = await walkFiles(dirFull);
    for (const sf of subFiles) {
      const st = await fsp.stat(sf);
      const rel = path.relative(PATHS.bakedDir, sf).replace(/\\/g, '/');
      const dirNeedles = [`fsltl-baked/${d}`, `fsltl-baked\\${d}`, ...(d === 'shots' ? [] : [d, path.basename(sf)])];
      items.push({ category: `baked-dir:${d}`, full: sf, rel: `baked/${rel}`, bytes: st.size, needles: dirNeedles });
    }
  }
  const officialNames = new Set((await fsp.readdir(PATHS.fsltlOfficial)).map((n) => n.toLowerCase()));
  const topEntries = await fsp.readdir(PATHS.bakedDir, { withFileTypes: true });
  for (const ent of topEntries) {
    if (!ent.isFile() || !ent.name.toLowerCase().endsWith('.glb')) continue;
    if (officialNames.has(ent.name.toLowerCase()) || PROTECTED_BAKED_NAMES.has(ent.name)) continue;
    const full = path.join(PATHS.bakedDir, ent.name);
    const stem = path.parse(ent.name).name;
    const lower = ent.name.toLowerCase();
    const isAsobo = ent.name.startsWith('FSLTL_Asobo_');
    const isGeneric = ent.name === 'FSLTL_Generic_Medium.glb';
    const isB789Exp = lower.includes('b789') && B789_EXP_RE.test(stem);
    if (isAsobo && allowAsobo) {
      items.push({ category: 'baked-asobo', full, rel: `baked/${ent.name}`, bytes: (await fsp.stat(full)).size, needles: [ent.name, stem] });
    } else if (isGeneric && allowGeneric) {
      items.push({ category: 'baked-generic', full, rel: `baked/${ent.name}`, bytes: (await fsp.stat(full)).size, needles: [ent.name, stem] });
    } else if (isB789Exp) {
      items.push({ category: 'baked-b789-exp', full, rel: `baked/${ent.name}`, bytes: (await fsp.stat(full)).size, needles: [ent.name, stem] });
    }
  }
  return items;
}

async function removeEmptyDirsBottomUp(dir) {
  if (!fs.existsSync(dir)) return;
  for (const ent of await fsp.readdir(dir, { withFileTypes: true })) {
    if (ent.isDirectory()) await removeEmptyDirsBottomUp(path.join(dir, ent.name));
  }
  if ((await fsp.readdir(dir)).length === 0) await fsp.rmdir(dir);
}

async function main() {
  const { flags, opts } = parseArgs();
  if (flags.has('rollback')) {
    if (!fs.existsSync(MANIFEST_JSON)) throw new Error(`未找到 manifest: ${MANIFEST_JSON}`);
    const manifest = JSON.parse(await fsp.readFile(MANIFEST_JSON, 'utf8'));
    if (manifest.purgedAt) {
      throw new Error(`隔离区已于 ${manifest.purgedAt} 彻底删除（不进回收站），不可回滚。`);
    }
    let restored = 0;
    for (const rec of manifest.moved || []) {
      if (fs.existsSync(rec.quarantinePath) && !fs.existsSync(rec.origPath)) {
        await atomicReplaceFile(rec.quarantinePath, rec.origPath);
        restored++;
      }
    }
    console.log(`Batch A1 已从隔离区回滚 ${restored} 个文件`);
    return;
  }

  if (flags.has('purge')) {
    assertInsideRoot(QUARANTINE_DIR);
    let count = 0;
    let bytes = 0;
    if (fs.existsSync(QUARANTINE_DIR)) {
      const files = await walkFiles(QUARANTINE_DIR);
      count = files.length;
      for (const f of files) bytes += (await fsp.stat(f)).size;
      await fsp.rm(QUARANTINE_DIR, { recursive: true, force: true });
    }
    const prev = fs.existsSync(MANIFEST_JSON) ? JSON.parse(await fsp.readFile(MANIFEST_JSON, 'utf8')) : { moved: [] };
    await writeJsonAtomic(MANIFEST_JSON, { ...prev, purgedAt: new Date().toISOString(), purgedFiles: count, purgedBytes: bytes });
    console.log(`已彻底删除隔离区（不进回收站）：${count} 文件 / ${(bytes / 1048576).toFixed(2)} MB`);
    return;
  }

  const isApply = flags.has('apply');
  const allowAsobo = flags.has('allow-asobo');
  const allowGeneric = flags.has('allow-generic');
  const texJsonPath = opts['tex-json'] ? path.resolve(opts['tex-json']) : path.join(PATHS.projectRoot, 'src/layers/flights/assets/fsltlTextures.json');
  const texJsonSet = fs.existsSync(texJsonPath) ? new Set(JSON.parse(await fsp.readFile(texJsonPath, 'utf8'))) : new Set();

  const { corpus, skippedLarge } = await collectRepoTextCorpus();
  if (skippedLarge.length > 0) {
    console.warn(`[告警] 跳过 ${skippedLarge.length} 个超过 5 MB 的文本文件，详见 ${SKIPPED_LARGE_CSV}`);
    await writeCsv(SKIPPED_LARGE_CSV, ['file', 'bytes'], skippedLarge);
  }

  const candidates = await buildCandidates({ allowAsobo, allowGeneric });
  const rows = [];
  const blocked = [];
  for (const c of candidates) {
    const refs = findNeedles(c.needles, corpus);
    const inTexJson = c.category === 'dev-tex' ? texJsonSet.has(path.basename(c.full)) : false;
    const row = {
      category: c.category,
      rel: c.rel,
      origPath: c.full.replace(/\\/g, '/'),
      bytes: c.bytes,
      inTexJson,
      refCount: refs.length,
      refs: refs.slice(0, 5).join(' | '),
      action: refs.length > 0 ? 'BLOCKED_REFERENCED' : (isApply ? 'QUARANTINED' : 'DRY_RUN_WOULD_MOVE'),
    };
    rows.push(row);
    if (refs.length > 0) blocked.push(row);
  }
  await writeCsv(REPORT_CSV, ['category', 'rel', 'origPath', 'bytes', 'inTexJson', 'refCount', 'refs', 'action'], rows);

  const totalBytes = rows.reduce((s, r) => s + r.bytes, 0);
  const glbCount = rows.filter((r) => r.rel.toLowerCase().endsWith('.glb')).length;
  console.log(`候选文件: ${rows.length}（其中 GLB=${glbCount}）/ ${(totalBytes / 1048576).toFixed(2)} MB | 被引用跳过: ${blocked.length} | 跳过大文件: ${skippedLarge.length}`);
  if (blocked.length > 0) {
    console.warn('存在代码/配置引用，以下文件将保留不移动，详见:', REPORT_CSV);
  }
  if (!isApply) {
    console.log(`DRY-RUN 完成: ${REPORT_CSV}（Asobo/Generic 需显式传 --allow-asobo / --allow-generic）`);
    return;
  }

  ensureDirSync(QUARANTINE_DIR);
  const prevManifest = fs.existsSync(MANIFEST_JSON) ? JSON.parse(await fsp.readFile(MANIFEST_JSON, 'utf8')) : { moved: [] };
  const merged = new Map((prevManifest.moved || []).map((r) => [path.resolve(r.origPath).toLowerCase(), r]));
  const blockedSet = new Set(blocked.map((r) => path.resolve(r.origPath).toLowerCase()));
  let newlyMoved = 0;
  for (const c of candidates) {
    if (blockedSet.has(path.resolve(c.full).toLowerCase())) continue;
    const qPath = path.join(QUARANTINE_DIR, c.rel);
    const hash = await sha256File(c.full);
    await atomicReplaceFile(c.full, qPath);
    merged.set(path.resolve(c.full).toLowerCase(), {
      category: c.category, origPath: c.full, quarantinePath: qPath, bytes: c.bytes, sha256: hash, movedAt: new Date().toISOString(),
    });
    newlyMoved++;
  }
  for (const d of BAKED_DEV_DIRS) await removeEmptyDirsBottomUp(path.join(PATHS.bakedDir, d));
  await writeJsonAtomic(MANIFEST_JSON, { updatedAt: new Date().toISOString(), purgedAt: null, moved: [...merged.values()] });
  console.log(`已隔离新增 ${newlyMoved} 个文件到 ${QUARANTINE_DIR}；验收后再执行 --purge 彻底删除。`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
