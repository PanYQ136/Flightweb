/**
 * Batch B public/models/liveries 程序化压缩（禁用 prune/dedup/join/flatten/instance/palette）
 * 参数：默认 DRY-RUN
 *       --mode codec|quantize   默认 codec（零节点/accessor 变化）；quantize 失败自动降级 codec
 *       --method QUANTIZE|FILTER 默认 QUANTIZE
 *       --quality Q             默认 90
 *       --max-mae M             默认 3.0
 *       --families a,b,c        限定家族（样本验收用）
 *       --max-per-family N      每家族最多处理 N 个
 *       --concurrency C         默认 min(4, cpu-2)
 *       --apply                 先 copyFileAtomic 备份，再同目录 .tmp 单次原子覆盖
 *       --force                 忽略同签名断点重跑
 *       --recover               清理 liveries 下残留 .tmp.* / .recover.*
 *       --rollback              从备份还原并归档断点
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  PATHS,
  appendJsonlSync,
  archiveFileIfExists,
  assertExists,
  atomicReplaceFile,
  compressDocTexturesWebp,
  copyFileAtomic,
  createNodeIO,
  defaultConcurrency,
  diffGlbSnapshots,
  enableMeshoptCodecOnly,
  ensureDirSync,
  loadGltfStack,
  mapLimit,
  parseArgs,
  parseGlbHeaderAndJson,
  readJsonlSet,
  sha256Buffer,
  snapshotGlbJson,
  walkFiles,
  writeCsv,
  writeJsonAtomic,
} from './_common.mjs';

const BACKUP_DIR = path.join(PATHS.logsRoot, 'backups/batch-b-orig-liveries');
const CHECKPOINT = path.join(PATHS.logsRoot, 'batch-b-checkpoint.jsonl');
const REPORT_CSV = path.join(PATHS.reportRoot, 'batch-b-liveries.csv');

function hasInvalidTextureRefs(json) {
  const textures = json.textures || [];
  const images = json.images || [];
  for (const t of textures) {
    const src = t.extensions?.EXT_texture_webp?.source ?? t.source;
    if (src === undefined || src < 0 || src >= images.length) return true;
  }
  const visit = (v) => {
    if (!v || typeof v !== 'object') return false;
    if (Array.isArray(v)) return v.some(visit);
    for (const [k, val] of Object.entries(v)) {
      if (k === 'index' && typeof val === 'number' && (val < 0 || val >= textures.length)) return true;
      if (visit(val)) return true;
    }
    return false;
  };
  return (json.materials || []).some(visit);
}

async function encodeCandidate(stack, inBuf, beforeSnap, { mode, methodName, quality, maxMae }) {
  const io = createNodeIO(stack);
  const doc = await io.readBinary(new Uint8Array(inBuf));
  const texStats = await compressDocTexturesWebp(doc, stack.sharp, stack.PropertyType, { quality, effort: 4, maxMae });
  if (texStats.converted > 0) doc.createExtension(stack.EXTTextureWebP).setRequired(true);

  if (mode === 'quantize') {
    await doc.transform(
      stack.reorder({ encoder: stack.MeshoptEncoder }),
      stack.quantize({
        quantizePosition: 14,
        quantizeNormal: 10,
        quantizeTexcoord: 14,
        quantizeColor: 8,
        quantizeGeneric: 12,
      })
    );
  }
  enableMeshoptCodecOnly(doc, stack, methodName);
  const outU8 = await io.writeBinary(doc);
  const outBuf = Buffer.from(outU8.buffer, outU8.byteOffset, outU8.byteLength);
  const afterSnap = snapshotGlbJson(parseGlbHeaderAndJson(outBuf).json, outBuf.byteLength);
  const allowAddedRequiredExts = [
    ...(texStats.converted > 0 ? ['EXT_texture_webp'] : []),
    'EXT_meshopt_compression',
    ...(mode === 'quantize' ? ['KHR_mesh_quantization'] : []),
  ];
  const errors = diffGlbSnapshots(beforeSnap, afterSnap, {
    allowQuantize: mode === 'quantize',
    allowAddedRequiredExts,
    forbidDraco: true,
  });
  return { outBuf, afterSnap, errors, texStats };
}

async function recover() {
  const leftovers = await walkFiles(PATHS.liveries, { filter: (_, n) => /^\.(tmp|recover)\./.test(n) });
  for (const f of leftovers) await fsp.unlink(f).catch(() => {});
  console.log(`Batch B recover 完成：清理残留临时文件 ${leftovers.length} 个`);
}

async function rollback() {
  assertExists(BACKUP_DIR, 'Batch B backup');
  const backups = await walkFiles(BACKUP_DIR, { filter: (_, n) => n.toLowerCase().endsWith('.glb') });
  let count = 0;
  for (const bp of backups) {
    const rel = path.relative(BACKUP_DIR, bp);
    await copyFileAtomic(bp, path.join(PATHS.liveries, rel), null, [PATHS.workspaceRoot]);
    count++;
  }
  await recover();
  const archived = await archiveFileIfExists(CHECKPOINT);
  console.log(`Batch B 已回滚 ${count} 个 GLB | checkpoint 归档=${archived || 'none'}`);
}

async function main() {
  const { flags, opts } = parseArgs();
  if (flags.has('rollback')) { await rollback(); return; }
  if (flags.has('recover')) { await recover(); return; }

  const isApply = flags.has('apply');
  const force = flags.has('force');
  const requestedMode = opts.mode || 'codec';
  if (requestedMode !== 'codec' && requestedMode !== 'quantize') {
    throw new Error(`非法 --mode "${requestedMode}"，仅允许 codec | quantize`);
  }
  const methodName = opts.method || 'QUANTIZE';
  const quality = Number(opts.quality || 90);
  const maxMae = Number(opts['max-mae'] || 3.0);
  const families = opts.families ? opts.families.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean) : null;
  const maxPerFamily = opts['max-per-family'] ? Number(opts['max-per-family']) : 0;
  const conc = Number(opts.concurrency || defaultConcurrency(4));
  const runSig = `${requestedMode}|${methodName}|q${quality}|mae${maxMae}`;

  const stack = await loadGltfStack();
  ensureDirSync(BACKUP_DIR);

  const allGlbs = await walkFiles(PATHS.liveries, { filter: (_, n) => n.toLowerCase().endsWith('.glb') && !/^\.(tmp|recover)\./.test(n) });
  const familyBuckets = new Map();
  const targets = [];
  for (const f of allGlbs) {
    const rel = path.relative(PATHS.liveries, f).replace(/\\/g, '/');
    const fam = rel.split('/')[0].toLowerCase();
    if (families && !families.includes(fam)) continue;
    const cnt = familyBuckets.get(fam) || 0;
    if (maxPerFamily > 0 && cnt >= maxPerFamily) continue;
    familyBuckets.set(fam, cnt + 1);
    targets.push({ file: f, rel, fam });
  }

  const doneMap = isApply && !force ? readJsonlSet(CHECKPOINT, (r) => r.rel) : new Map();
  console.log(`Batch B 目标 GLB: ${targets.length} | runSig=${runSig} | 并发=${conc} | apply=${isApply}`);

  const rows = await mapLimit(targets, conc, async ({ file, rel, fam }) => {
    const prev = doneMap.get(rel);
    if (isApply && !force && prev && prev.runSig === runSig && prev.status === 'REPLACED') return prev;
    let origBytes = 0;
    try {
      origBytes = (await fsp.stat(file)).size;
      const origBuf = await fsp.readFile(file);
      const beforeSnap = snapshotGlbJson(parseGlbHeaderAndJson(origBuf).json, origBuf.byteLength);

      const skipWith = (modeUsed, reason) => ({
        rel, fam, runSig, origBytes, newBytes: origBytes, savedPct: 0, modeUsed,
        texConverted: 0, texSkippedWebp: 0, nodes: beforeSnap.nodeCount, tris: beforeSnap.triangleCount,
        status: reason === 'already_meshopt' || reason === 'invalid_texture_ref' ? 'SKIPPED' : 'KEEP_ORIG',
        error: reason,
      });
      if (hasInvalidTextureRefs(parseGlbHeaderAndJson(origBuf).json)) {
        return skipWith('INVALID_TEXTURE_REF', 'invalid_texture_ref');
      }
      if (beforeSnap.extensionsUsed.includes('EXT_meshopt_compression')) return skipWith('ALREADY_MESHOPT', 'already_meshopt');
      if (beforeSnap.extensionsUsed.includes('KHR_draco_mesh_compression')) return skipWith('HAS_DRACO', 'has_draco');
      if (beforeSnap.dualSourceTextures > 0) return skipWith('DUAL_SOURCE_FALLBACK', 'dual_source_fallback');

      let chosen = null;
      let modeUsed = requestedMode;
      let fallbackReason = '';
      if (requestedMode === 'quantize') {
        try {
          const aq = await encodeCandidate(stack, origBuf, beforeSnap, { mode: 'quantize', methodName, quality, maxMae });
          if (aq.errors.length === 0 && aq.outBuf.byteLength < origBuf.byteLength) chosen = aq;
          else fallbackReason = aq.errors.join('; ') || 'quantize_not_smaller';
        } catch (qErr) {
          fallbackReason = `quantize_err:${qErr.message}`;
        }
      }
      if (!chosen) {
        const ac = await encodeCandidate(stack, origBuf, beforeSnap, { mode: 'codec', methodName, quality, maxMae });
        modeUsed = requestedMode === 'quantize' ? 'codec_fallback' : 'codec';
        if (ac.errors.length === 0 && ac.outBuf.byteLength < origBuf.byteLength) chosen = ac;
        else {
          return {
            rel, fam, runSig, origBytes, newBytes: origBytes, savedPct: 0, modeUsed: 'KEEP_ORIG',
            texConverted: ac.texStats.converted, texSkippedWebp: ac.texStats.skippedWebp,
            nodes: beforeSnap.nodeCount, tris: beforeSnap.triangleCount, status: 'KEEP_ORIG',
            error: ac.errors.join('; ') || fallbackReason || 'not_smaller',
          };
        }
      }

      const newBytes = chosen.outBuf.byteLength;
      const rec = {
        rel, fam, runSig, origBytes, newBytes,
        savedPct: Number((((origBytes - newBytes) / origBytes) * 100).toFixed(2)),
        modeUsed, texConverted: chosen.texStats.converted, texSkippedWebp: chosen.texStats.skippedWebp,
        nodes: chosen.afterSnap.nodeCount, tris: chosen.afterSnap.triangleCount,
        status: isApply ? 'REPLACED' : 'DRY_RUN_OK', error: fallbackReason,
      };
      if (isApply) {
        const backup = path.join(BACKUP_DIR, rel);
        if (!fs.existsSync(backup)) await copyFileAtomic(file, backup, sha256Buffer(origBuf));
        const tmpDst = path.join(path.dirname(file), `.tmp.${process.pid}.${path.basename(file)}`);
        try {
          await fsp.writeFile(tmpDst, chosen.outBuf);
          await atomicReplaceFile(tmpDst, file); // 单次同目录原子覆盖，零缺失窗口
        } finally {
          if (fs.existsSync(tmpDst)) await fsp.unlink(tmpDst).catch(() => {});
        }
        appendJsonlSync(CHECKPOINT, rec);
      }
      return rec;
    } catch (err) {
      const rec = {
        rel, fam, runSig, origBytes, newBytes: origBytes, savedPct: 0, modeUsed: 'ERROR',
        texConverted: 0, texSkippedWebp: 0, nodes: 0, tris: 0, status: 'ERROR', error: err.message,
      };
      if (isApply) appendJsonlSync(CHECKPOINT, rec);
      return rec;
    }
  });

  await writeCsv(
    REPORT_CSV,
    ['rel', 'fam', 'runSig', 'origBytes', 'newBytes', 'savedPct', 'modeUsed', 'texConverted', 'texSkippedWebp', 'nodes', 'tris', 'status', 'error'],
    rows
  );
  const origSum = rows.reduce((s, r) => s + r.origBytes, 0);
  const newSum = rows.reduce((s, r) => s + r.newBytes, 0);
  const errRows = rows.filter((r) => r.status === 'ERROR');
  await writeJsonAtomic(path.join(PATHS.logsRoot, 'batch-b-summary.json'), {
    runSig, total: rows.length,
    replacedOrOk: rows.filter((r) => r.status === 'REPLACED' || r.status === 'DRY_RUN_OK').length,
    fallbackToCodecCount: rows.filter((r) => r.modeUsed === 'codec_fallback').length,
    keptOrig: rows.filter((r) => r.status === 'KEEP_ORIG').length,
    skipped: rows.filter((r) => r.status === 'SKIPPED').length,
    errors: errRows.length,
    failedOrigBytes: errRows.reduce((s, r) => s + r.origBytes, 0),
    origMB: Number((origSum / 1048576).toFixed(2)),
    newMB: Number((newSum / 1048576).toFixed(2)),
    savedMB: Number(((origSum - newSum) / 1048576).toFixed(2)),
  });
  console.log(`Batch B 完成: errors=${errRows.length} | fallbackCodec=${rows.filter((r) => r.modeUsed === 'codec_fallback').length} | ${(origSum / 1048576).toFixed(2)} -> ${(newSum / 1048576).toFixed(2)} MB`);
  if (errRows.length > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
