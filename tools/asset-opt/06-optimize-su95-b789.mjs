/**
 * Batch D SU95 与 B789 专项
 * 子命令：
 *   su95-inspect      [--target single|all] [--file <path>]
 *   su95-tier1        [--target single|all] [--file <path>] [--quality 90] [--max-mae 3.0] [--method QUANTIZE] [--apply]
 *   su95-tier2-weld   [--target single] [--file <path>] ...   （仅写 staging，拒绝 --apply）
 *   su95-strip-cabin  [--target single] [--file <path>] [--materials SalonSSJ] [--allow-glass] （仅写 staging，拒绝 --apply）
 *   recover-su95 | rollback-su95
 *   b789-tex          [--dir <path>] [--quality 90] [--max-mae 3.0] [--concurrency 3] [--include-base] [--apply] [--force]
 *   recover-b789 | rollback-b789 [--dir <path>]
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  PATHS,
  appendJsonlSync,
  archiveFileIfExists,
  assertExists,
  assertInsideRoot,
  atomicReplaceFile,
  commitPair2PC,
  compressDocTexturesWebp,
  copyFileAtomic,
  createNodeIO,
  defaultConcurrency,
  diffGlbSemanticJson,
  diffGlbSnapshots,
  enableMeshoptCodecOnly,
  ensureDirSync,
  extractPoseNodeReport,
  loadGltfStack,
  mapLimit,
  parseArgs,
  parseGlbHeaderAndJson,
  readJsonlSet,
  recoverPair2PC,
  sha256Buffer,
  snapshotGlbJson,
  walkFiles,
  writeCsv,
  writeJsonAtomic,
} from './_common.mjs';

const STAGE_D = path.join(PATHS.logsRoot, 'staging/batch-d');
const BACKUP_D_SU95 = path.join(PATHS.logsRoot, 'backups/batch-d-su95');
const BACKUP_D_SU95_OFF = path.join(PATHS.logsRoot, 'backups/batch-d-su95-official');
const JOURNAL_SU95 = path.join(PATHS.logsRoot, 'batch-d-su95-2pc-journal.jsonl');
const BACKUP_D_B789 = path.join(PATHS.logsRoot, 'backups/batch-d-b789');
const CHECKPOINT_B789 = path.join(PATHS.logsRoot, 'batch-d-b789-checkpoint.jsonl');
const DEFAULT_B789_LIV = path.join(PATHS.b789Dir, 'liveries');
const SU95_LIVERY_DIR = path.join(PATHS.projectRoot, 'public/models/fsltl/su95/liveries');
const SU95_BASE_BAKED = path.join(PATHS.bakedDir, 'FSLTL_SU95.glb');

/**
 * SU95 的 9 套运行时涂装位于 public/models/fsltl/su95/liveries（不在 baked 顶层）；
 * baked 顶层只有官方底模 FSLTL_SU95.glb，对应 official/SU95.glb。
 * 仅官方底模做 2PC 双端镜像；涂装只写主文件。
 */
function resolveSu95OfficialMirror(file) {
  const abs = path.resolve(file);
  const dir = path.dirname(abs).toLowerCase();
  if (dir !== path.resolve(PATHS.bakedDir).toLowerCase()) return null;
  const base = path.basename(abs);
  const m = /^FSLTL_(.+\.glb)$/i.exec(base);
  const officialName = m ? m[1] : base;
  const candidate = path.join(PATHS.fsltlOfficial, officialName);
  return fs.existsSync(candidate) ? candidate : null;
}

async function findPoseJson(token) {
  const hits = await walkFiles(PATHS.projectRoot, {
    filter: (full, n) => !full.includes(`${path.sep}node_modules${path.sep}`) && n.toLowerCase() === `${token}.poses.json`,
  });
  if (hits.length === 0) throw new Error(`未找到 ${token}.poses.json`);
  return { path: hits[0], data: JSON.parse(await fsp.readFile(hits[0], 'utf8')) };
}

async function resolveSu95Targets(targetFlag, explicitFile) {
  if (explicitFile) {
    const abs = path.resolve(explicitFile);
    assertInsideRoot(abs);
    assertExists(abs, '--file');
    return [abs];
  }
  assertExists(SU95_LIVERY_DIR, 'su95/liveries');
  const liveryGlbs = (await fsp.readdir(SU95_LIVERY_DIR, { withFileTypes: true }))
    .filter((e) => e.isFile() && !/^\.(tmp|recover)\./.test(e.name) && e.name.toLowerCase().endsWith('.glb'))
    .map((e) => path.join(SU95_LIVERY_DIR, e.name))
    .sort();
  if (targetFlag === 'single') {
    const sdm = liveryGlbs.filter((f) => path.basename(f).toLowerCase() === 'sdm.glb');
    if (sdm.length !== 1) throw new Error(`su95/liveries 匹配到 ${sdm.length} 个 SDM.glb，请显式传入 --file`);
    return sdm;
  }
  const all = [];
  if (fs.existsSync(SU95_BASE_BAKED)) all.push(SU95_BASE_BAKED);
  all.push(...liveryGlbs);
  if (all.length === 0) throw new Error('未找到任何 SU95 GLB（FSLTL_SU95.glb 与 su95/liveries）');
  return all;
}

function countMeshTrianglesFromDoc(mesh) {
  let tris = 0;
  for (const p of mesh.listPrimitives()) {
    const mode = p.getMode();
    const pos = p.getAttribute('POSITION');
    const idx = p.getIndices();
    const c = idx ? idx.getCount() : (pos ? pos.getCount() : 0);
    if (mode === 4) tris += c / 3;
    else if (mode === 5 || mode === 6) tris += Math.max(0, c - 2);
  }
  return tris;
}

async function su95Inspect(filePath) {
  const { path: posePath, data: poseJson } = await findPoseJson('su95');
  const { totalBytes, warnings, json } = parseGlbHeaderAndJson(filePath);
  const snap = snapshotGlbJson(json, totalBytes);
  const poseReport = extractPoseNodeReport(poseJson, new Set(snap.nodeNames.filter(Boolean)));
  const meshDetail = (json.meshes || []).map((m, mi) => {
    let verts = 0;
    let tris = 0;
    const mats = [];
    for (const p of m.primitives || []) {
      const posIdx = p.attributes?.POSITION;
      const vc = posIdx !== undefined ? (json.accessors[posIdx]?.count || 0) : 0;
      verts += vc;
      const ic = p.indices !== undefined ? (json.accessors[p.indices]?.count || 0) : vc;
      tris += (p.mode ?? 4) === 4 ? ic / 3 : Math.max(0, ic - 2);
      if (p.material !== undefined) mats.push(json.materials?.[p.material]?.name || `mat_${p.material}`);
    }
    return { meshIndex: mi, name: m.name || '', verts, tris, materials: [...new Set(mats)].join('|') };
  }).sort((a, b) => b.verts - a.verts);

  const out = path.join(PATHS.logsRoot, 'su95-inspect.json');
  await writeJsonAtomic(out, {
    file: filePath.replace(/\\/g, '/'),
    posePath: posePath.replace(/\\/g, '/'),
    totalBytes, warnings,
    nodeCount: snap.nodeCount, meshCount: snap.meshCount,
    verts: snap.vertexCount, tris: snap.triangleCount,
    vertsPerTri: Number((snap.vertexCount / Math.max(1, snap.triangleCount)).toFixed(2)),
    dualSourceTextures: snap.dualSourceTextures,
    poseMatchedCount: poseReport.matched.length,
    poseSuspectedMissing: poseReport.suspectedMissing,
    topMeshes: meshDetail.slice(0, 25),
    materials: (json.materials || []).map((m, i) => ({ index: i, name: m.name || '', alphaMode: m.alphaMode || 'OPAQUE', doubleSided: Boolean(m.doubleSided) })),
    images: (json.images || []).map((im, i) => ({ index: i, name: im.name || '', mimeType: im.mimeType })),
  });
  console.log(`SU95 检查已输出: ${out} | nodes=${snap.nodeCount} | poseMatched=${poseReport.matched.length} | suspectedMissing=${poseReport.suspectedMissing.length} | dualSource=${snap.dualSourceTextures}`);
}

async function runSu95Transform({ mode, target, explicitFile, apply, materialsList, allowGlass, quality, maxMae, methodName }) {
  const stack = await loadGltfStack();
  const { data: poseJson } = await findPoseJson('su95');
  const files = await resolveSu95Targets(target, explicitFile);
  ensureDirSync(STAGE_D);
  ensureDirSync(BACKUP_D_SU95);
  ensureDirSync(BACKUP_D_SU95_OFF);
  const runSig = `su95-${mode}|${methodName}|q${quality}|mae${maxMae}`;
  const rows = [];
  let hasFail = false;

  for (const file of files) {
    const base = path.basename(file);
    let origBytes = 0;
    try {
      origBytes = (await fsp.stat(file)).size;
      const origBuf = await fsp.readFile(file);
      const beforeJson = parseGlbHeaderAndJson(origBuf).json;
      const beforeSnap = snapshotGlbJson(beforeJson, origBuf.byteLength);
      const poseReport = extractPoseNodeReport(poseJson, new Set(beforeSnap.nodeNames.filter(Boolean)));
      if (beforeSnap.dualSourceTextures > 0) {
        rows.push({ file: base, mode, origBytes, newBytes: origBytes, savedPct: 0, nodesBefore: beforeSnap.nodeCount, nodesAfter: beforeSnap.nodeCount, vertsBefore: beforeSnap.vertexCount, vertsAfter: beforeSnap.vertexCount, poseMatched: poseReport.matched.length, poseSuspectedMissing: poseReport.suspectedMissing.length, strippedMeshes: 0, status: 'KEEP_ORIG', error: 'dual_source_fallback' });
        continue;
      }

      const io = createNodeIO(stack);
      const doc = await io.readBinary(new Uint8Array(origBuf));
      let strippedMeshes = 0;
      let stripSpec = null;

      if (mode === 'strip-cabin') {
        const matSet = new Set(materialsList.map((s) => s.toLowerCase()));
        // 修复：匹配 /glass/i（原 'glasssj' 拼写漏掉 GlaSSJ）
        if ([...matSet].some((n) => /glass/i.test(n)) && !allowGlass) {
          throw new Error(`拒绝剥离玻璃相关材质 (${materialsList.join(',')})；如已人工截图确认，须显式加 --allow-glass。`);
        }
        const rootNodes = doc.getRoot().listNodes();
        const strippedNodeIndices = new Set();
        const candidateMeshes = new Set();
        for (let ni = 0; ni < rootNodes.length; ni++) {
          const node = rootNodes[ni];
          const mesh = node.getMesh();
          if (!mesh) continue;
          const prims = mesh.listPrimitives();
          const allMatched = prims.length > 0 && prims.every((p) => matSet.has((p.getMaterial()?.getName() || '').toLowerCase()));
          if (allMatched) {
            strippedNodeIndices.add(ni);
            candidateMeshes.add(mesh);
            node.setMesh(null); // 仅解除绑定，绝不删除 node
          }
        }
        // 只释放不再被任何节点引用的孤立 mesh 与孤立 accessor（保留全部 material 与 node）
        const stillUsedMeshes = new Set(rootNodes.map((n) => n.getMesh()).filter(Boolean));
        let expectedRemovedTris = 0;
        const candidateAccessors = new Set();
        for (const m of candidateMeshes) {
          if (stillUsedMeshes.has(m)) continue;
          expectedRemovedTris += countMeshTrianglesFromDoc(m);
          for (const p of m.listPrimitives()) {
            if (p.getIndices()) candidateAccessors.add(p.getIndices());
            for (const attr of p.listAttributes()) candidateAccessors.add(attr);
          }
          m.dispose();
          strippedMeshes++;
        }
        for (const acc of candidateAccessors) {
          const edges = doc.getGraph().listParentEdges(acc);
          if (edges.every((e) => e.getParent().propertyType === stack.PropertyType.ROOT || e.getParent().propertyType === 'Root')) {
            acc.dispose();
          }
        }
        const survivingMatNames = new Set();
        for (const m of stillUsedMeshes) {
          for (const p of m.listPrimitives()) {
            const mn = p.getMaterial()?.getName();
            if (mn) survivingMatNames.add(mn);
          }
        }
        stripSpec = { strippedNodeIndices, expectedRemovedTris, survivingMatNames };
      }

      if (mode === 'tier2-weld') {
        await doc.transform(stack.weld({ tolerance: 0 }));
      }
      const texStats = await compressDocTexturesWebp(doc, stack.sharp, stack.PropertyType, { quality, effort: 4, maxMae });
      if (texStats.converted > 0) doc.createExtension(stack.EXTTextureWebP).setRequired(true);
      enableMeshoptCodecOnly(doc, stack, methodName);

      const outU8 = await io.writeBinary(doc);
      const outBuf = Buffer.from(outU8.buffer, outU8.byteOffset, outU8.byteLength);
      const afterJson = parseGlbHeaderAndJson(outBuf).json;
      const afterSnap = snapshotGlbJson(afterJson, outBuf.byteLength);
      const allowedExts = [...(texStats.converted > 0 ? ['EXT_texture_webp'] : []), 'EXT_meshopt_compression'];
      const errors = mode === 'tier1'
        ? diffGlbSemanticJson(beforeJson, afterJson, {
            allowAddedRequiredExts: allowedExts,
            forbidDraco: true,
          })
        : diffGlbSnapshots(beforeSnap, afterSnap, {
            allowQuantize: false,
            allowVertexChange: mode === 'tier2-weld',
            allowAddedRequiredExts: allowedExts,
            stripSpec,
            forbidDraco: true,
            requiredPoseNodes: poseReport.matched,
          });

      const staged = path.join(STAGE_D, `${mode}-${base}`);
      await fsp.writeFile(staged, outBuf);
      if (errors.length > 0) hasFail = true;

      let status = errors.length === 0 ? 'STAGED_OK' : 'ASSERT_FAILED';
      if (apply && mode === 'tier1' && errors.length === 0 && outBuf.byteLength < origBuf.byteLength) {
        const mirrorPath = resolveSu95OfficialMirror(file);
        const isOfficial = Boolean(mirrorPath);
        await commitPair2PC({
          name: base, runSig, primaryPath: file,
          mirrorPath,
          outBuf, origBuf,
          backupPrimary: path.join(BACKUP_D_SU95, base),
          backupMirror: isOfficial ? path.join(BACKUP_D_SU95_OFF, base) : null,
          journalPath: JOURNAL_SU95,
        });
        status = 'COMMITTED';
      } else if (apply && mode === 'tier1' && errors.length === 0) {
        status = 'KEEP_ORIG';
      }

      rows.push({
        file: base, mode, origBytes, newBytes: outBuf.byteLength,
        savedPct: Number((((origBytes - outBuf.byteLength) / origBytes) * 100).toFixed(2)),
        nodesBefore: beforeSnap.nodeCount, nodesAfter: afterSnap.nodeCount,
        vertsBefore: beforeSnap.vertexCount, vertsAfter: afterSnap.vertexCount,
        poseMatched: poseReport.matched.length, poseSuspectedMissing: poseReport.suspectedMissing.length,
        strippedMeshes, status, error: errors.join('; '),
      });
    } catch (err) {
      hasFail = true;
      rows.push({ file: base, mode, origBytes, newBytes: origBytes, savedPct: 0, nodesBefore: 0, nodesAfter: 0, vertsBefore: 0, vertsAfter: 0, poseMatched: 0, poseSuspectedMissing: 0, strippedMeshes: 0, status: 'ERROR', error: err.message });
    }
  }

  const csv = path.join(PATHS.reportRoot, `batch-d-su95-${mode}.csv`);
  await writeCsv(csv, ['file', 'mode', 'origBytes', 'newBytes', 'savedPct', 'nodesBefore', 'nodesAfter', 'vertsBefore', 'vertsAfter', 'poseMatched', 'poseSuspectedMissing', 'strippedMeshes', 'status', 'error'], rows);
  console.log(JSON.stringify(rows, null, 2));
  if (hasFail) process.exitCode = 1;
}

async function rollbackSu95() {
  const latest = readJsonlSet(JOURNAL_SU95, (r) => r.name);
  let n = 0;
  if (fs.existsSync(BACKUP_D_SU95)) {
    for (const name of await fsp.readdir(BACKUP_D_SU95)) {
      const rec = latest.get(name);
      let dest = rec?.primaryPath || null;
      if (!dest) {
        const liveryCandidate = path.join(SU95_LIVERY_DIR, name);
        dest = fs.existsSync(liveryCandidate) ? liveryCandidate : path.join(PATHS.bakedDir, name);
      }
      await copyFileAtomic(path.join(BACKUP_D_SU95, name), dest, rec?.origHash || null, [PATHS.workspaceRoot]);
      n++;
    }
  }
  if (fs.existsSync(BACKUP_D_SU95_OFF)) {
    for (const name of await fsp.readdir(BACKUP_D_SU95_OFF)) {
      const rec = latest.get(name);
      const fallbackName = /^FSLTL_/i.test(name) ? name.replace(/^FSLTL_/i, '') : name;
      const dest = rec?.mirrorPath || path.join(PATHS.fsltlOfficial, fallbackName);
      await copyFileAtomic(path.join(BACKUP_D_SU95_OFF, name), dest, rec?.origHash || null, [PATHS.workspaceRoot]);
      n++;
    }
  }
  await recoverPair2PC({ journalPath: JOURNAL_SU95, backupPrimaryDir: BACKUP_D_SU95, backupMirrorDir: BACKUP_D_SU95_OFF, scanDirs: [PATHS.bakedDir, PATHS.fsltlOfficial, SU95_LIVERY_DIR] });
  const archived = await archiveFileIfExists(JOURNAL_SU95);
  console.log(`SU95 已原子回滚 ${n} 个文件 | journal 归档=${archived || 'none'}`);
}

async function runB789Tex({ dir, apply, force, includeBase, quality, maxMae, conc }) {
  assertExists(dir, 'B789 目录（可通过 --dir 指定）');
  const stack = await loadGltfStack();
  const { data: poseJson } = await findPoseJson('b789');
  const glbs = await walkFiles(dir, {
    filter: (_, n) => {
      if (!n.toLowerCase().endsWith('.glb') || /^\.(tmp|recover)\./.test(n)) return false;
      if (!includeBase && /^(b789-anim|b789-wide)\.glb$/i.test(n)) return false;
      return true;
    },
  });
  ensureDirSync(BACKUP_D_B789);
  const runSig = `b789-tex|q${quality}|mae${maxMae}`;
  const doneMap = apply && !force ? readJsonlSet(CHECKPOINT_B789, (r) => r.rel) : new Map();

  const rows = await mapLimit(glbs, conc, async (file) => {
    const rel = path.relative(dir, file).replace(/\\/g, '/');
    const prev = doneMap.get(rel);
    if (apply && !force && prev && prev.runSig === runSig && prev.status === 'REPLACED') return prev;
    let origBytes = 0;
    try {
      origBytes = (await fsp.stat(file)).size;
      const origBuf = await fsp.readFile(file);
      const beforeJson = parseGlbHeaderAndJson(origBuf).json;
      const beforeSnap = snapshotGlbJson(beforeJson, origBuf.byteLength);
      const poseReport = extractPoseNodeReport(poseJson, new Set(beforeSnap.nodeNames.filter(Boolean)));
      if (beforeSnap.dualSourceTextures > 0) {
        return { rel, runSig, origBytes, newBytes: origBytes, savedPct: 0, poseMatched: poseReport.matched.length, poseSuspectedMissing: poseReport.suspectedMissing.length, status: 'KEEP_ORIG', error: 'dual_source_fallback' };
      }
      const io = createNodeIO(stack);
      const doc = await io.readBinary(new Uint8Array(origBuf));
      const texStats = await compressDocTexturesWebp(doc, stack.sharp, stack.PropertyType, { quality, effort: 4, maxMae });
      if (texStats.converted === 0) {
        return { rel, runSig, origBytes, newBytes: origBytes, savedPct: 0, poseMatched: poseReport.matched.length, poseSuspectedMissing: poseReport.suspectedMissing.length, status: 'KEEP_ORIG', error: 'no_convertible_tex' };
      }
      doc.createExtension(stack.EXTTextureWebP).setRequired(true);
      const outU8 = await io.writeBinary(doc);
      const outBuf = Buffer.from(outU8.buffer, outU8.byteOffset, outU8.byteLength);
      const afterJson = parseGlbHeaderAndJson(outBuf).json;
      const errors = diffGlbSemanticJson(beforeJson, afterJson, {
        allowAddedRequiredExts: ['EXT_texture_webp'],
        forbidDraco: true,
      });
      if (errors.length > 0) {
        return { rel, runSig, origBytes, newBytes: origBytes, savedPct: 0, poseMatched: poseReport.matched.length, poseSuspectedMissing: poseReport.suspectedMissing.length, status: 'ASSERT_FAILED', error: errors.join('; ') };
      }
      if (outBuf.byteLength >= origBuf.byteLength) {
        return { rel, runSig, origBytes, newBytes: origBytes, savedPct: 0, poseMatched: poseReport.matched.length, poseSuspectedMissing: poseReport.suspectedMissing.length, status: 'KEEP_ORIG', error: 'not_smaller' };
      }
      const rec = {
        rel, runSig, origBytes, newBytes: outBuf.byteLength,
        savedPct: Number((((origBytes - outBuf.byteLength) / origBytes) * 100).toFixed(2)),
        poseMatched: poseReport.matched.length, poseSuspectedMissing: poseReport.suspectedMissing.length,
        status: apply ? 'REPLACED' : 'DRY_RUN_OK', error: '',
      };
      if (apply) {
        const bak = path.join(BACKUP_D_B789, rel);
        if (!fs.existsSync(bak)) await copyFileAtomic(file, bak, sha256Buffer(origBuf));
        const tmpDst = path.join(path.dirname(file), `.tmp.${process.pid}.${path.basename(file)}`);
        try {
          await fsp.writeFile(tmpDst, outBuf);
          await atomicReplaceFile(tmpDst, file);
        } finally {
          if (fs.existsSync(tmpDst)) await fsp.unlink(tmpDst).catch(() => {});
        }
        appendJsonlSync(CHECKPOINT_B789, rec);
      }
      return rec;
    } catch (err) {
      const rec = { rel, runSig, origBytes, newBytes: origBytes, savedPct: 0, poseMatched: 0, poseSuspectedMissing: 0, status: 'ERROR', error: err.message };
      if (apply) appendJsonlSync(CHECKPOINT_B789, rec);
      return rec;
    }
  });

  const csv = path.join(PATHS.reportRoot, 'batch-d-b789-tex.csv');
  await writeCsv(csv, ['rel', 'runSig', 'origBytes', 'newBytes', 'savedPct', 'poseMatched', 'poseSuspectedMissing', 'status', 'error'], rows);
  const origSum = rows.reduce((s, r) => s + r.origBytes, 0);
  const newSum = rows.reduce((s, r) => s + r.newBytes, 0);
  const bad = rows.filter((r) => r.status === 'ERROR' || r.status === 'ASSERT_FAILED').length;
  console.log(`B789 完成: ${rows.length} 套 | bad=${bad} | ${(origSum / 1048576).toFixed(2)} -> ${(newSum / 1048576).toFixed(2)} MB | 报告=${csv}`);
  if (bad > 0) process.exitCode = 1;
}

async function main() {
  const { flags, opts, rest } = parseArgs();
  const cmd = rest[0];
  const apply = flags.has('apply');
  const force = flags.has('force');
  const quality = Number(opts.quality || 90);
  const maxMae = Number(opts['max-mae'] || 3.0);
  const methodName = opts.method || 'QUANTIZE';
  const target = opts.target || 'single';
  const b789Dir = opts.dir ? path.resolve(opts.dir) : DEFAULT_B789_LIV;

  if (cmd === 'su95-inspect') {
    const files = await resolveSu95Targets(target, opts.file);
    await su95Inspect(files[0]);
  } else if (cmd === 'su95-tier1' || cmd === 'su95-tier2-weld' || cmd === 'su95-strip-cabin') {
    if (apply && cmd !== 'su95-tier1') throw new Error(`${cmd} 属实验模式，仅写 staging 供肉眼验收，拒绝 --apply`);
    const mode = cmd === 'su95-tier1' ? 'tier1' : (cmd === 'su95-tier2-weld' ? 'tier2-weld' : 'strip-cabin');
    const materialsList = (opts.materials || 'SalonSSJ').split(',').map((s) => s.trim()).filter(Boolean);
    await runSu95Transform({ mode, target, explicitFile: opts.file, apply, materialsList, allowGlass: flags.has('allow-glass'), quality, maxMae, methodName });
  } else if (cmd === 'recover-su95') {
    console.log(await recoverPair2PC({ journalPath: JOURNAL_SU95, backupPrimaryDir: BACKUP_D_SU95, backupMirrorDir: BACKUP_D_SU95_OFF, scanDirs: [PATHS.bakedDir, PATHS.fsltlOfficial, SU95_LIVERY_DIR] }));
  } else if (cmd === 'rollback-su95') {
    await rollbackSu95();
  } else if (cmd === 'b789-tex') {
    await runB789Tex({ dir: b789Dir, apply, force, includeBase: flags.has('include-base'), quality, maxMae, conc: Number(opts.concurrency || defaultConcurrency(3)) });
  } else if (cmd === 'recover-b789') {
    const leftovers = await walkFiles(b789Dir, { filter: (_, n) => /^\.(tmp|recover)\./.test(n) });
    for (const f of leftovers) await fsp.unlink(f).catch(() => {});
    console.log(`B789 recover 完成：清理 ${leftovers.length} 个临时文件`);
  } else if (cmd === 'rollback-b789') {
    assertExists(BACKUP_D_B789, 'B789 backup');
    const baks = await walkFiles(BACKUP_D_B789, { filter: (_, n) => n.toLowerCase().endsWith('.glb') });
    for (const bp of baks) await copyFileAtomic(bp, path.join(b789Dir, path.relative(BACKUP_D_B789, bp)), null, [PATHS.workspaceRoot]);
    const archived = await archiveFileIfExists(CHECKPOINT_B789);
    console.log(`B789 已回滚 ${baks.length} 个文件 | checkpoint 归档=${archived || 'none'}`);
  } else {
    throw new Error('用法: su95-inspect | su95-tier1 | su95-tier2-weld | su95-strip-cabin | recover-su95 | rollback-su95 | b789-tex | recover-b789 | rollback-b789');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
