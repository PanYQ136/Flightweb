/**
 * 基线快照脚本
 * 参数：--strict（official parity 不为 100% 或 glbErrors > 0 时返回非零退出码）
 *       --tex-json <path>（可选指定 fsltlTextures.json 路径）
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  PATHS,
  assertExists,
  defaultConcurrency,
  mapLimit,
  parseArgs,
  parseGlbHeaderAndJson,
  readPngDimsFast,
  sha256File,
  snapshotGlbJson,
  walkFiles,
  writeCsv,
  writeJsonAtomic,
} from './_common.mjs';

async function summarizeDir(dir) {
  assertExists(dir);
  const files = await walkFiles(dir);
  let totalBytes = 0;
  const exts = {};
  for (const f of files) {
    const st = await fsp.stat(f);
    totalBytes += st.size;
    const ext = path.extname(f).toLowerCase() || '(none)';
    if (!exts[ext]) exts[ext] = { files: 0, bytes: 0 };
    exts[ext].files++;
    exts[ext].bytes += st.size;
  }
  return { dir, fileCount: files.length, totalBytes, exts, files };
}

async function discoverPaths(explicitTexJson) {
  const candidates = await walkFiles(PATHS.projectRoot, {
    filter: (full, name) => {
      if (full.includes(`${path.sep}node_modules${path.sep}`) || full.includes(`${path.sep}_logs${path.sep}`)) return false;
      return /^(fsltlTextures\.json|su95\.poses\.json|b789\.poses\.json|su95-line\.glb|su95-wide\.glb|liveryManifest\.(js|mjs|json))$/i.test(name);
    },
  });
  const byName = (re) => candidates.filter((f) => re.test(path.basename(f))).map((f) => f.replace(/\\/g, '/'));
  const defaultTexJson = explicitTexJson ? path.resolve(explicitTexJson) : path.join(PATHS.projectRoot, 'src/layers/flights/assets/fsltlTextures.json');
  const b789Liveries = path.join(PATHS.b789Dir, 'liveries');
  return {
    fsltlTexturesJson: fs.existsSync(defaultTexJson) ? defaultTexJson.replace(/\\/g, '/') : (byName(/^fsltlTextures\.json$/i)[0] || null),
    allFsltlTexturesJson: byName(/^fsltlTextures\.json$/i),
    su95PosesJson: byName(/^su95\.poses\.json$/i),
    b789PosesJson: byName(/^b789\.poses\.json$/i),
    su95LineGlb: byName(/^su95-line\.glb$/i),
    su95WideGlb: byName(/^su95-wide\.glb$/i),
    liveryManifest: byName(/^liveryManifest\.(js|mjs|json)$/i),
    b789LiveriesExists: fs.existsSync(b789Liveries),
    b789LiveriesDir: b789Liveries.replace(/\\/g, '/'),
  };
}

async function main() {
  const { flags, opts } = parseArgs();
  const strict = flags.has('strict');
  const conc = defaultConcurrency(8);
  const startedAt = new Date().toISOString();

  const [publicModels, tex, liveries, official, b789, baked, discoveredPaths] = await Promise.all([
    summarizeDir(PATHS.publicModels),
    summarizeDir(PATHS.fsltlTex),
    summarizeDir(PATHS.liveries),
    summarizeDir(PATHS.fsltlOfficial),
    summarizeDir(PATHS.b789Dir),
    summarizeDir(PATHS.bakedDir),
    discoverPaths(opts['tex-json']),
  ]);

  // 1) official <-> baked 63/63 SHA-256 一致性
  const officialGlbs = official.files.filter((f) => f.toLowerCase().endsWith('.glb'));
  const parityRows = await mapLimit(officialGlbs, conc, async (offFile) => {
    const base = path.basename(offFile);
    // out/fsltl-baked 的官方底模命名约定为 FSLTL_<TYPE>.glb，而非裸 <TYPE>.glb
    const bakedFile = path.join(PATHS.bakedDir, `FSLTL_${base}`);
    const officialHash = await sha256File(offFile);
    const bakedExists = fs.existsSync(bakedFile);
    const bakedHash = bakedExists ? await sha256File(bakedFile) : null;
    return { file: base, bakedFile: `FSLTL_${base}`, officialHash, bakedExists, bakedHash, match: bakedExists && officialHash === bakedHash };
  });

  // 2) GLB 分桶 + 小写绝对路径去重
  const bakedTopRoot = path.resolve(PATHS.bakedDir).toLowerCase();
  const tagged = [];
  for (const f of liveries.files) if (f.toLowerCase().endsWith('.glb')) tagged.push({ file: f, bucket: 'liveries' });
  for (const f of officialGlbs) tagged.push({ file: f, bucket: 'official' });
  for (const f of b789.files) if (f.toLowerCase().endsWith('.glb')) tagged.push({ file: f, bucket: 'b789' });
  for (const f of baked.files) {
    if (!f.toLowerCase().endsWith('.glb')) continue;
    const isTop = path.resolve(path.dirname(f)).toLowerCase() === bakedTopRoot;
    tagged.push({ file: f, bucket: isTop ? 'baked-top' : 'baked-subdir' });
  }
  const uniqueMap = new Map();
  for (const item of tagged) {
    const key = path.resolve(item.file).toLowerCase();
    if (!uniqueMap.has(key)) uniqueMap.set(key, item);
  }
  const glbSummaries = await mapLimit([...uniqueMap.values()], conc, async ({ file, bucket }) => {
    let bytes = 0;
    try {
      bytes = (await fsp.stat(file)).size;
      const { totalBytes, warnings, json } = parseGlbHeaderAndJson(file);
      const snap = snapshotGlbJson(json, totalBytes);
      return {
        bucket,
        file: file.replace(/\\/g, '/'),
        bytes: totalBytes,
        nodes: snap.nodeCount,
        meshes: snap.meshCount,
        prims: snap.primitiveCount,
        tris: snap.triangleCount,
        verts: snap.vertexCount,
        anims: snap.animationCount,
        images: snap.imageCount,
        dualSourceTex: snap.dualSourceTextures,
        hasWebp: snap.extensionsUsed.includes('EXT_texture_webp'),
        hasMeshopt: snap.extensionsUsed.includes('EXT_meshopt_compression'),
        hasQuant: snap.extensionsUsed.includes('KHR_mesh_quantization'),
        hasDraco: snap.extensionsUsed.includes('KHR_draco_mesh_compression'),
        hasIor: snap.matMeta.some((m) => m.extensionsKey.includes('KHR_materials_ior')),
        hasSpec: snap.matMeta.some((m) => m.extensionsKey.includes('KHR_materials_specular')),
        mimes: JSON.stringify(snap.mimeCounts),
        warnings: warnings.join('|'),
        error: '',
      };
    } catch (err) {
      return {
        bucket, file: file.replace(/\\/g, '/'), bytes, nodes: 0, meshes: 0, prims: 0, tris: 0, verts: 0,
        anims: 0, images: 0, dualSourceTex: 0, hasWebp: false, hasMeshopt: false, hasQuant: false,
        hasDraco: false, hasIor: false, hasSpec: false, mimes: '', warnings: '', error: err.message,
      };
    }
  });

  // 3) liveries 扩展统计（闭合口径）
  const livRows = glbSummaries.filter((r) => r.bucket === 'liveries' && !r.error);
  const liveriesStats = {
    total: livRows.length,
    withWebpExt: livRows.filter((r) => r.hasWebp).length,
    withoutWebpExt: livRows.filter((r) => !r.hasWebp).length,
    withMeshopt: livRows.filter((r) => r.hasMeshopt).length,
    withDraco: livRows.filter((r) => r.hasDraco).length,
    withIor: livRows.filter((r) => r.hasIor).length,
    withSpec: livRows.filter((r) => r.hasSpec).length,
    withDualSourceTex: livRows.filter((r) => r.dualSourceTex > 0).length,
    zeroImages: livRows.filter((r) => r.images === 0).length,
    multiNode: livRows.filter((r) => r.nodes > 1).length,
    withAnims: livRows.filter((r) => r.anims > 0).length,
  };

  // 4) baked 顶层与子目录分解（定位 ~0.7 MB 未知非 GLB 文件）
  const bakedTopEntries = await fsp.readdir(PATHS.bakedDir, { withFileTypes: true });
  const bakedSubdirs = [];
  const bakedTopNonGlb = [];
  let bakedTopFiles = 0;
  let bakedTopGlbs = 0;
  let bakedTopNonGlbBytes = 0;
  const bakedTopBreakdown = [];
  for (const ent of bakedTopEntries) {
    const full = path.join(PATHS.bakedDir, ent.name);
    if (ent.isDirectory()) {
      const sub = await walkFiles(full);
      let bytes = 0;
      let glbCount = 0;
      for (const sf of sub) {
        bytes += (await fsp.stat(sf)).size;
        if (sf.toLowerCase().endsWith('.glb')) glbCount++;
      }
      const rec = { name: ent.name, type: 'dir', files: sub.length, glbCount, bytes };
      bakedSubdirs.push(rec);
      bakedTopBreakdown.push(rec);
    } else if (ent.isFile()) {
      const st = await fsp.stat(full);
      const isGlb = ent.name.toLowerCase().endsWith('.glb');
      bakedTopFiles++;
      if (isGlb) bakedTopGlbs++;
      else {
        bakedTopNonGlbBytes += st.size;
        bakedTopNonGlb.push({ name: ent.name, bytes: st.size });
      }
      bakedTopBreakdown.push({ name: ent.name, type: 'file', files: 1, glbCount: isGlb ? 1 : 0, bytes: st.size });
    }
  }

  // 5) fsltl/tex 像素分布 + 与 fsltlTextures.json 对齐
  const texDims = {};
  const texPrefixCounts = { a388: 0, b789: 0, su95: 0 };
  const texDiskNames = [];
  for (const f of tex.files) {
    const name = path.basename(f);
    const lower = name.toLowerCase();
    if (!/\.(png|webp)$/i.test(name)) continue;
    texDiskNames.push(name);
    if (lower.startsWith('a388_')) texPrefixCounts.a388++;
    else if (lower.startsWith('b789_')) texPrefixCounts.b789++;
    else if (lower.startsWith('su95_')) texPrefixCounts.su95++;
    if (lower.endsWith('.png')) {
      const d = readPngDimsFast(f);
      const key = d ? `${d.width}x${d.height}` : 'unreadable';
      texDims[key] = (texDims[key] || 0) + 1;
    }
  }
  let texManifestCheck = { path: discoveredPaths.fsltlTexturesJson, isFlatStringArray: false, count: 0, onlyInManifest: 0, onlyOnDisk: 0 };
  if (discoveredPaths.fsltlTexturesJson && fs.existsSync(discoveredPaths.fsltlTexturesJson)) {
    const parsed = JSON.parse(await fsp.readFile(discoveredPaths.fsltlTexturesJson, 'utf8'));
    const okArr = Array.isArray(parsed) && parsed.every((x) => typeof x === 'string');
    if (okArr) {
      const diskSet = new Set(texDiskNames);
      const manSet = new Set(parsed);
      texManifestCheck = {
        path: discoveredPaths.fsltlTexturesJson,
        isFlatStringArray: true,
        count: parsed.length,
        onlyInManifest: parsed.filter((x) => !diskSet.has(x)).length,
        onlyOnDisk: texDiskNames.filter((x) => !manSet.has(x)).length,
      };
    }
  }

  const mismatched = parityRows.filter((r) => !r.match);
  const glbErrors = glbSummaries.filter((r) => r.error);
  const outJson = path.join(PATHS.logsRoot, 'asset-opt-baseline.json');

  await writeJsonAtomic(outJson, {
    startedAt,
    finishedAt: new Date().toISOString(),
    discoveredPaths,
    totals: {
      publicModels: { fileCount: publicModels.fileCount, totalBytes: publicModels.totalBytes, exts: publicModels.exts },
      tex: { fileCount: tex.fileCount, totalBytes: tex.totalBytes, exts: tex.exts, pngDims: texDims, prefixCounts: texPrefixCounts },
      liveries: { fileCount: liveries.fileCount, totalBytes: liveries.totalBytes, exts: liveries.exts },
      official: { fileCount: official.fileCount, totalBytes: official.totalBytes },
      b789: { fileCount: b789.fileCount, totalBytes: b789.totalBytes },
      baked: { fileCount: baked.fileCount, totalBytes: baked.totalBytes, exts: baked.exts },
    },
    texManifestCheck,
    officialParity: { total: parityRows.length, matched: parityRows.length - mismatched.length, mismatched },
    liveriesStats,
    bakedTopFiles,
    bakedTopGlbs,
    bakedTopNonGlbCount: bakedTopNonGlb.length,
    bakedTopNonGlbBytes,
    bakedTopNonGlb,
    bakedSubdirs,
    glbCountScanned: glbSummaries.length,
    glbErrors,
  });

  await writeCsv(
    path.join(PATHS.logsRoot, 'baseline-glb-summary.csv'),
    ['bucket', 'file', 'bytes', 'nodes', 'meshes', 'prims', 'tris', 'verts', 'anims', 'images', 'dualSourceTex', 'hasWebp', 'hasMeshopt', 'hasQuant', 'hasDraco', 'hasIor', 'hasSpec', 'mimes', 'warnings', 'error'],
    glbSummaries
  );
  await writeCsv(
    path.join(PATHS.logsRoot, 'baseline-official-parity.csv'),
    ['file', 'officialHash', 'bakedExists', 'bakedHash', 'match'],
    parityRows
  );
  await writeCsv(
    path.join(PATHS.logsRoot, 'baseline-baked-top.csv'),
    ['name', 'type', 'files', 'glbCount', 'bytes'],
    bakedTopBreakdown
  );

  console.log(JSON.stringify({
    outJson,
    publicModelsBytes: publicModels.totalBytes,
    officialParity: `${parityRows.length - mismatched.length}/${parityRows.length}`,
    bakedTopFiles,
    bakedTopGlbs,
    bakedTopNonGlbBytes,
    liveriesStats,
    texManifestCheck,
    glbErrors: glbErrors.length,
  }, null, 2));

  if (strict && (mismatched.length > 0 || glbErrors.length > 0)) {
    throw new Error(`--strict 门禁失败：officialMismatch=${mismatched.length}, glbErrors=${glbErrors.length}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
