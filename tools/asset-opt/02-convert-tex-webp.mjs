/**
 * Batch A2 fsltl/tex PNG -> WebP 转换（保持原始分辨率）
 * 参数：默认 DRY-RUN
 *       --apply           先落 .webp 再移走 .png（零缺失窗口）
 *       --sample N        分层抽样 N 张（透明/4096/2048/跨前缀 1024）
 *       --quality Q       默认 90
 *       --max-mae M       白底合成 MAE 阈值，默认 3.0
 *       --concurrency C   默认 min(4, cpu-2)
 *       --force           忽略同签名断点重跑
 *       --recover         处理同 stem .png + .webp 双存状态
 *       --rollback        先还原 PNG 再删 WebP，并归档断点
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  PATHS,
  analyzeBufferAlpha,
  appendJsonlSync,
  archiveFileIfExists,
  assertExists,
  atomicReplaceFile,
  computeImageDiff,
  defaultConcurrency,
  ensureDirSync,
  importProjectPkg,
  mapLimit,
  parseArgs,
  readJsonlSet,
  readPngDimsFast,
  walkFiles,
  writeCsv,
  writeJsonAtomic,
} from './_common.mjs';

const EXCLUDE_PREFIXES = ['a388_', 'b789_', 'su95_'];
const DEV_EXCLUDE = new Set([
  '_a320_CCA_mirror.png', '_official_a320.png', '_uv4.png', '_uvbands.png', '_uvgrid.png',
  'a320_atlas.png', 'a320_atlas_v2.png', 'a320_atlas_v3.png', 'a320_atlas_v5.png',
  'a320_atlas_v6.png', 'a320_atlas_v7.png', 'a320_atlas_v8.png',
  'cline_atlas_AAL.png', 'cline_atlas_CCA.png',
]);

const STAGING_DIR = path.join(PATHS.logsRoot, 'staging/batch-a2');
const BACKUP_DIR = path.join(PATHS.logsRoot, 'backups/batch-a2-orig-png');
const CHECKPOINT = path.join(PATHS.logsRoot, 'batch-a2-checkpoint.jsonl');
const REPORT_CSV = path.join(PATHS.reportRoot, 'batch-a2-tex-webp.csv');

async function selectStratifiedSample(targets, n, sharp) {
  if (n <= 0 || n >= targets.length) return targets;
  const dims4k = [];
  const dims2k = [];
  const other = [];
  for (const f of targets) {
    const d = readPngDimsFast(f);
    const maxDim = d ? Math.max(d.width, d.height) : 0;
    if (maxDim >= 4096) dims4k.push(f);
    else if (maxDim >= 2048) dims2k.push(f);
    else other.push(f);
  }
  const picked = new Set();
  const add = (f) => { if (picked.size < n) picked.add(f); };
  for (const f of dims4k.slice(0, 3)) add(f);
  for (const f of dims2k.slice(0, 4)) add(f);

  // 按前缀轮询寻找最多 5 张真透明贴花样本
  const byPrefix = new Map();
  for (const f of other) {
    const p = path.basename(f).split('_')[0].toLowerCase();
    if (!byPrefix.has(p)) byPrefix.set(p, []);
    byPrefix.get(p).push(f);
  }
  const prefixLists = [...byPrefix.values()];
  let alphaPicked = 0;
  let scanned = 0;
  for (let round = 0; alphaPicked < 5 && scanned < 240; round++) {
    let any = false;
    for (const list of prefixLists) {
      if (round >= list.length) continue;
      any = true;
      const f = list[round];
      if (picked.has(f)) continue;
      scanned++;
      const buf = await fsp.readFile(f);
      const a = await analyzeBufferAlpha(sharp, buf);
      if (a.hasRealAlpha) {
        add(f);
        alphaPicked++;
        if (alphaPicked >= 5 || picked.size >= n) break;
      }
    }
    if (!any || picked.size >= n) break;
  }
  // 剩余名额跨前缀轮询补齐
  for (let round = 0; picked.size < n; round++) {
    let any = false;
    for (const list of prefixLists) {
      if (round >= list.length) continue;
      any = true;
      add(list[round]);
      if (picked.size >= n) break;
    }
    if (!any) break;
  }
  return [...picked];
}

async function recover(sharp) {
  ensureDirSync(BACKUP_DIR);
  const entries = await fsp.readdir(PATHS.fsltlTex, { withFileTypes: true });
  const byStem = new Map();
  for (const ent of entries) {
    if (!ent.isFile() || !/\.(png|webp)$/i.test(ent.name)) continue;
    const stem = ent.name.replace(/\.(png|webp)$/i, '').toLowerCase();
    if (!byStem.has(stem)) byStem.set(stem, {});
    const ext = path.extname(ent.name).toLowerCase().slice(1);
    byStem.get(stem)[ext] = path.join(PATHS.fsltlTex, ent.name);
  }
  let healedToWebp = 0;
  let removedBadWebp = 0;
  for (const pair of byStem.values()) {
    if (!pair.png || !pair.webp) continue;
    try {
      const meta = await sharp(pair.webp).metadata();
      if (!meta.width || !meta.height) throw new Error('webp 宽高为空');
      await atomicReplaceFile(pair.png, path.join(BACKUP_DIR, path.basename(pair.png)));
      healedToWebp++;
    } catch {
      await fsp.unlink(pair.webp).catch(() => {});
      removedBadWebp++;
    }
  }
  console.log(`Batch A2 recover 完成: 完成切换=${healedToWebp}, 移除损坏 webp=${removedBadWebp}`);
}

async function rollback() {
  assertExists(BACKUP_DIR, 'Batch A2 backup');
  const backups = await walkFiles(BACKUP_DIR, { filter: (_, n) => n.toLowerCase().endsWith('.png') });
  let restored = 0;
  for (const bp of backups) {
    const pngName = path.basename(bp);
    const webpPath = path.join(PATHS.fsltlTex, pngName.slice(0, -4) + '.webp');
    const pngPath = path.join(PATHS.fsltlTex, pngName);
    await atomicReplaceFile(bp, pngPath); // 先还原 PNG，零缺失窗口
    if (fs.existsSync(webpPath)) await fsp.unlink(webpPath);
    restored++;
  }
  const archived = await archiveFileIfExists(CHECKPOINT);
  console.log(`Batch A2 已回滚 ${restored} 张 PNG | checkpoint 归档=${archived || 'none'}`);
}

async function main() {
  const { flags, opts } = parseArgs();
  const sharpMod = await importProjectPkg('sharp');
  const sharp = sharpMod.default || sharpMod;
  sharp.cache(false);
  sharp.concurrency(1);

  if (flags.has('rollback')) { await rollback(); return; }
  if (flags.has('recover')) { await recover(sharp); return; }

  const isApply = flags.has('apply');
  const force = flags.has('force');
  const quality = Number(opts.quality || 90);
  const maxMae = Number(opts['max-mae'] || 3.0);
  const sampleN = opts.sample ? Number(opts.sample) : 0;
  const conc = Number(opts.concurrency || defaultConcurrency(4));
  const runSig = `q${quality}|mae${maxMae}`;

  ensureDirSync(STAGING_DIR);
  ensureDirSync(BACKUP_DIR);

  const allPngs = await walkFiles(PATHS.fsltlTex, { filter: (_, n) => n.toLowerCase().endsWith('.png') });
  const baseTargets = allPngs.filter((f) => {
    const name = path.basename(f);
    return !DEV_EXCLUDE.has(name) && !EXCLUDE_PREFIXES.some((p) => name.toLowerCase().startsWith(p));
  });
  const targets = sampleN > 0 ? await selectStratifiedSample(baseTargets, sampleN, sharp) : baseTargets;
  const doneMap = isApply && !force ? readJsonlSet(CHECKPOINT, (r) => r.name) : new Map();

  console.log(`Batch A2 目标 PNG: ${targets.length} | runSig=${runSig} | 并发=${conc} | mode=${isApply ? 'APPLY' : 'DRY_RUN'}`);

  const rows = await mapLimit(targets, conc, async (pngPath) => {
    const name = path.basename(pngPath);
    const webpName = name.slice(0, -4) + '.webp';
    const prev = doneMap.get(name);
    if (isApply && !force && prev && prev.runSig === runSig && prev.status === 'SWAPPED') {
      return prev;
    }
    let origBytes = 0;
    try {
      origBytes = (await fsp.stat(pngPath)).size;
      const origBuf = await fsp.readFile(pngPath);
      const alpha = await analyzeBufferAlpha(sharp, origBuf);
      let webpBuf = alpha.hasRealAlpha
        ? await sharp(origBuf).webp({ quality, alphaQuality: 100, smartSubsample: true, effort: 4 }).toBuffer()
        : await sharp(origBuf).removeAlpha().webp({ quality, effort: 4 }).toBuffer();
      let modeUsed = alpha.hasRealAlpha ? `q${quality}_aq100` : `q${quality}_noalpha`;
      let diff = await computeImageDiff(sharp, origBuf, webpBuf, alpha.hasRealAlpha);

      if (diff.alphaMaxDelta > 0 || diff.mae > maxMae) {
        const llBuf = await sharp(origBuf).webp({ lossless: true, effort: 4 }).toBuffer();
        const llDiff = await computeImageDiff(sharp, origBuf, llBuf, alpha.hasRealAlpha);
        if (llBuf.byteLength < origBuf.byteLength && llDiff.alphaMaxDelta === 0) {
          webpBuf = llBuf;
          diff = llDiff;
          modeUsed = 'lossless_fallback';
        } else {
          const rec = {
            name, runSig, width: alpha.width, height: alpha.height, hasRealAlpha: alpha.hasRealAlpha,
            modeUsed: 'SKIPPED_QUALITY_GUARD', origBytes, webpBytes: origBytes, savedPct: 0,
            mae: diff.mae, maxDelta: diff.maxDelta, p99Delta: diff.p99Delta, highErrPct: diff.highErrPct,
            alphaMaxDelta: diff.alphaMaxDelta, status: 'KEEP_PNG', error: '',
          };
          if (isApply) appendJsonlSync(CHECKPOINT, rec);
          return rec;
        }
      }
      if (webpBuf.byteLength >= origBuf.byteLength) {
        const rec = {
          name, runSig, width: alpha.width, height: alpha.height, hasRealAlpha: alpha.hasRealAlpha,
          modeUsed: 'SKIPPED_NOT_SMALLER', origBytes, webpBytes: webpBuf.byteLength, savedPct: 0,
          mae: diff.mae, maxDelta: diff.maxDelta, p99Delta: diff.p99Delta, highErrPct: diff.highErrPct,
          alphaMaxDelta: diff.alphaMaxDelta, status: 'KEEP_PNG', error: '',
        };
        if (isApply) appendJsonlSync(CHECKPOINT, rec);
        return rec;
      }

      const rec = {
        name, runSig, width: alpha.width, height: alpha.height, hasRealAlpha: alpha.hasRealAlpha,
        modeUsed, origBytes, webpBytes: webpBuf.byteLength,
        savedPct: Number((((origBytes - webpBuf.byteLength) / origBytes) * 100).toFixed(2)),
        mae: diff.mae, maxDelta: diff.maxDelta, p99Delta: diff.p99Delta, highErrPct: diff.highErrPct,
        alphaMaxDelta: diff.alphaMaxDelta, status: isApply ? 'SWAPPED' : 'DRY_RUN_OK', error: '',
      };
      if (isApply) {
        const stagedWebp = path.join(STAGING_DIR, webpName);
        const dstWebp = path.join(PATHS.fsltlTex, webpName);
        const backupPng = path.join(BACKUP_DIR, name);
        await fsp.writeFile(stagedWebp, webpBuf);
        await atomicReplaceFile(stagedWebp, dstWebp); // 先落 webp（短暂双存，零缺失）
        try {
          await atomicReplaceFile(pngPath, backupPng); // 再移走原 png
        } catch (swapErr) {
          await fsp.unlink(dstWebp).catch(() => {});
          throw swapErr;
        }
        appendJsonlSync(CHECKPOINT, rec);
      }
      return rec;
    } catch (err) {
      const rec = {
        name, runSig, width: 0, height: 0, hasRealAlpha: false, modeUsed: 'ERROR',
        origBytes, webpBytes: 0, savedPct: 0, mae: 0, maxDelta: 0, p99Delta: 0, highErrPct: 0,
        alphaMaxDelta: 0, status: 'ERROR', error: err.message,
      };
      if (isApply) appendJsonlSync(CHECKPOINT, rec);
      return rec;
    }
  });

  await writeCsv(
    REPORT_CSV,
    ['name', 'runSig', 'width', 'height', 'hasRealAlpha', 'modeUsed', 'origBytes', 'webpBytes', 'savedPct', 'mae', 'maxDelta', 'p99Delta', 'highErrPct', 'alphaMaxDelta', 'status', 'error'],
    rows
  );
  const origSum = rows.reduce((s, r) => s + r.origBytes, 0);
  const newSum = rows.reduce((s, r) => s + (r.status === 'KEEP_PNG' || r.status === 'ERROR' ? r.origBytes : r.webpBytes), 0);
  const failedOrigBytes = rows.filter((r) => r.status === 'ERROR').reduce((s, r) => s + r.origBytes, 0);
  const keptPng = rows.filter((r) => r.status === 'KEEP_PNG').length;
  const errCount = rows.filter((r) => r.status === 'ERROR').length;
  await writeJsonAtomic(path.join(PATHS.logsRoot, 'batch-a2-summary.json'), {
    runSig, total: rows.length,
    swappedOrOk: rows.filter((r) => r.status === 'SWAPPED' || r.status === 'DRY_RUN_OK').length,
    keptPng, errors: errCount, failedOrigBytes,
    origMB: Number((origSum / 1048576).toFixed(2)),
    newMB: Number((newSum / 1048576).toFixed(2)),
    savedMB: Number(((origSum - newSum) / 1048576).toFixed(2)),
    expectedManifestFormula: `2813 = (${targets.length - keptPng} .webp) + (${145 + keptPng} .png)`,
  });
  console.log(`Batch A2 完成: errors=${errCount} | keptPng=${keptPng} | ${(origSum / 1048576).toFixed(2)} -> ${(newSum / 1048576).toFixed(2)} MB`);
  if (errCount > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
