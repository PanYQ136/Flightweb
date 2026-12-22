/**
 * Batch C out/fsltl-baked（排除 su95/b789/a388/asobo/generic_medium）贴图-only WebP + 双份 official 2PC
 * 参数：默认 DRY-RUN
 *       --quality Q       默认 90
 *       --max-mae M       默认 3.0
 *       --concurrency C   默认 min(3, cpu-2)
 *       --apply           走 commitPair2PC 原子双端提交
 *       --force           忽略同签名 COMMITTED 记录重跑
 *       --recover         回滚 PENDING 事务并清理 .tmp.* / .recover.*
 *       --rollback        原子还原双端备份并归档 journal
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  PATHS,
  archiveFileIfExists,
  commitPair2PC,
  compressDocTexturesWebp,
  copyFileAtomic,
  createNodeIO,
  defaultConcurrency,
  diffGlbSemanticJson,
  ensureDirSync,
  loadGltfStack,
  mapLimit,
  parseArgs,
  parseGlbHeaderAndJson,
  readJsonlSet,
  recoverPair2PC,
  sha256File,
  snapshotGlbJson,
  writeCsv,
  writeJsonAtomic,
} from './_common.mjs';

const BACKUP_BAKED = path.join(PATHS.logsRoot, 'backups/batch-c-baked');
const BACKUP_OFFICIAL = path.join(PATHS.logsRoot, 'backups/batch-c-official');
const JOURNAL = path.join(PATHS.logsRoot, 'batch-c-2pc-journal.jsonl');
const REPORT_CSV = path.join(PATHS.reportRoot, 'batch-c-baked-webp.csv');
const EXCLUDE_SUBSTRINGS = ['su95', 'b789', 'a388', 'asobo', 'generic_medium'];

async function rollbackAll() {
  const latest = readJsonlSet(JOURNAL, (r) => r.name);
  let restored = 0;
  if (fs.existsSync(BACKUP_BAKED)) {
    for (const name of await fsp.readdir(BACKUP_BAKED)) {
      const rec = latest.get(name);
      await copyFileAtomic(path.join(BACKUP_BAKED, name), path.join(PATHS.bakedDir, name), rec?.origHash || null, [PATHS.workspaceRoot]);
      restored++;
    }
  }
  if (fs.existsSync(BACKUP_OFFICIAL)) {
    const officialNames = (await fsp.readdir(PATHS.fsltlOfficial)).filter((n) => n.toLowerCase().endsWith('.glb'));
    const officialMap = new Map(officialNames.map((n) => [`fsltl_${n}`.toLowerCase(), n]));
    for (const name of await fsp.readdir(BACKUP_OFFICIAL)) {
      const rec = latest.get(name);
      const officialName = rec?.mirrorPath ? path.basename(rec.mirrorPath) : officialMap.get(name.toLowerCase());
      if (!officialName) continue;
      await copyFileAtomic(path.join(BACKUP_OFFICIAL, name), path.join(PATHS.fsltlOfficial, officialName), rec?.origHash || null, [PATHS.workspaceRoot]);
    }
  }
  const clean = await recoverPair2PC({
    journalPath: JOURNAL, backupPrimaryDir: BACKUP_BAKED, backupMirrorDir: BACKUP_OFFICIAL,
    scanDirs: [PATHS.bakedDir, PATHS.fsltlOfficial],
  });
  const archived = await archiveFileIfExists(JOURNAL);
  console.log(`Batch C 已原子回滚 ${restored} 个文件 | 清理 tmp=${clean.cleanedTmp} | journal 归档=${archived || 'none'}`);
}

async function main() {
  const { flags, opts } = parseArgs();
  if (flags.has('recover')) {
    const res = await recoverPair2PC({
      journalPath: JOURNAL, backupPrimaryDir: BACKUP_BAKED, backupMirrorDir: BACKUP_OFFICIAL,
      scanDirs: [PATHS.bakedDir, PATHS.fsltlOfficial],
    });
    console.log(`Batch C recover 完成: ${JSON.stringify(res)}`);
    return;
  }
  if (flags.has('rollback')) { await rollbackAll(); return; }

  const isApply = flags.has('apply');
  const force = flags.has('force');
  const quality = Number(opts.quality || 90);
  const maxMae = Number(opts['max-mae'] || 3.0);
  const conc = Number(opts.concurrency || defaultConcurrency(3));
  const runSig = `baked-tex|q${quality}|mae${maxMae}`;

  const stack = await loadGltfStack();
  ensureDirSync(BACKUP_BAKED);
  ensureDirSync(BACKUP_OFFICIAL);

  const officialSet = new Set((await fsp.readdir(PATHS.fsltlOfficial)).filter((n) => n.toLowerCase().endsWith('.glb')));
  // out/fsltl-baked 的官方底模命名为 FSLTL_<TYPE>.glb，而 public/models/fsltl/official 为 <TYPE>.glb。
  const officialMap = new Map([...officialSet].map((n) => [`fsltl_${n}`.toLowerCase(), n]));
  const topEntries = await fsp.readdir(PATHS.bakedDir, { withFileTypes: true });
  const targets = topEntries
    .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.glb') && !/^\.(tmp|recover)\./.test(e.name))
    .map((e) => e.name)
    .filter((n) => !EXCLUDE_SUBSTRINGS.some((s) => n.toLowerCase().includes(s)))
    .sort();

  const journalMap = isApply && !force ? readJsonlSet(JOURNAL, (r) => r.name) : new Map();
  console.log(`Batch C 目标 GLB: ${targets.length} | official=${targets.filter((n) => officialMap.has(n.toLowerCase())).length} | runSig=${runSig} | 并发=${conc} | apply=${isApply}`);

  const rows = await mapLimit(targets, conc, async (name) => {
    const bakedPath = path.join(PATHS.bakedDir, name);
    const officialName = officialMap.get(name.toLowerCase()) || null;
    const isOfficial = Boolean(officialName);
    const officialPath = officialName ? path.join(PATHS.fsltlOfficial, officialName) : null;
    const prev = journalMap.get(name);
    if (isApply && !force && prev && prev.state === 'COMMITTED' && prev.runSig === runSig) {
      return { name, runSig, isOfficial, origBytes: prev.origBytes, newBytes: prev.newBytes, savedPct: 0, texConverted: 0, status: 'ALREADY_COMMITTED', error: '' };
    }
    let origBytes = 0;
    try {
      origBytes = (await fsp.stat(bakedPath)).size;
      const origBuf = await fsp.readFile(bakedPath);
      if (isOfficial) {
        const offHash = await sha256File(officialPath);
        const bakHash = await sha256File(bakedPath);
        if (offHash !== bakHash) throw new Error(`前置校验失败：baked 与 official 哈希不一致`);
      }
      const beforeSnap = snapshotGlbJson(parseGlbHeaderAndJson(origBuf).json, origBuf.byteLength);
      if (beforeSnap.extensionsUsed.includes('KHR_draco_mesh_compression')) {
        return { name, runSig, isOfficial, origBytes, newBytes: origBytes, savedPct: 0, texConverted: 0, status: 'KEEP_ORIG', error: 'has_draco' };
      }
      if (beforeSnap.dualSourceTextures > 0) {
        return { name, runSig, isOfficial, origBytes, newBytes: origBytes, savedPct: 0, texConverted: 0, status: 'KEEP_ORIG', error: 'dual_source_fallback' };
      }

      const beforeJson = parseGlbHeaderAndJson(origBuf).json;
      const io = createNodeIO(stack);
      const doc = await io.readBinary(new Uint8Array(origBuf));
      const texStats = await compressDocTexturesWebp(doc, stack.sharp, stack.PropertyType, { quality, effort: 4, maxMae });
      if (texStats.converted === 0) {
        return { name, runSig, isOfficial, origBytes, newBytes: origBytes, savedPct: 0, texConverted: 0, status: 'KEEP_ORIG', error: 'no_convertible_tex' };
      }
      doc.createExtension(stack.EXTTextureWebP).setRequired(true);
      const outU8 = await io.writeBinary(doc);
      const outBuf = Buffer.from(outU8.buffer, outU8.byteOffset, outU8.byteLength);
      const afterJson = parseGlbHeaderAndJson(outBuf).json;

      const errors = diffGlbSemanticJson(beforeJson, afterJson, {
        allowAddedRequiredExts: ['EXT_texture_webp'],
        forbidDraco: true,
      });
      if (errors.length > 0 || outBuf.byteLength >= origBuf.byteLength) {
        return {
          name, runSig, isOfficial, origBytes, newBytes: origBytes, savedPct: 0,
          texConverted: texStats.converted, status: 'KEEP_ORIG', error: errors.join('; ') || 'not_smaller',
        };
      }
      const savedPct = Number((((origBytes - outBuf.byteLength) / origBytes) * 100).toFixed(2));
      if (isApply) {
        await commitPair2PC({
          name, runSig, primaryPath: bakedPath,
          mirrorPath: isOfficial ? officialPath : null,
          outBuf, origBuf,
          backupPrimary: path.join(BACKUP_BAKED, name),
          backupMirror: isOfficial ? path.join(BACKUP_OFFICIAL, name) : null,
          journalPath: JOURNAL,
        });
      }
      return { name, runSig, isOfficial, origBytes, newBytes: outBuf.byteLength, savedPct, texConverted: texStats.converted, status: isApply ? 'COMMITTED' : 'DRY_RUN_OK', error: '' };
    } catch (err) {
      return { name, runSig, isOfficial, origBytes, newBytes: origBytes, savedPct: 0, texConverted: 0, status: 'ERROR', error: err.message };
    }
  });

  await writeCsv(REPORT_CSV, ['name', 'runSig', 'isOfficial', 'origBytes', 'newBytes', 'savedPct', 'texConverted', 'status', 'error'], rows);
  const origSum = rows.reduce((s, r) => s + r.origBytes, 0);
  const newSum = rows.reduce((s, r) => s + r.newBytes, 0);
  const errRows = rows.filter((r) => r.status === 'ERROR');
  await writeJsonAtomic(path.join(PATHS.logsRoot, 'batch-c-summary.json'), {
    runSig, total: rows.length,
    committedOrOk: rows.filter((r) => r.status === 'COMMITTED' || r.status === 'DRY_RUN_OK').length,
    keptOrig: rows.filter((r) => r.status === 'KEEP_ORIG').length,
    errors: errRows.length,
    failedOrigBytes: errRows.reduce((s, r) => s + r.origBytes, 0),
    origMB: Number((origSum / 1048576).toFixed(2)),
    newMB: Number((newSum / 1048576).toFixed(2)),
    savedMB: Number(((origSum - newSum) / 1048576).toFixed(2)),
  });
  console.log(`Batch C 完成: errors=${errRows.length} | ${(origSum / 1048576).toFixed(2)} -> ${(newSum / 1048576).toFixed(2)} MB`);
  if (errRows.length > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
