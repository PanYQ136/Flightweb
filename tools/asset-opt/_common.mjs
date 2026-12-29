import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

export const PATHS = Object.freeze({
  workspaceRoot: 'D:/FlightWeb',
  projectRoot: 'D:/FlightWeb/01-运行核心/flight-web',
  publicModels: 'D:/FlightWeb/01-运行核心/flight-web/public/models',
  fsltlTex: 'D:/FlightWeb/01-运行核心/flight-web/public/models/fsltl/tex',
  fsltlOfficial: 'D:/FlightWeb/01-运行核心/flight-web/public/models/fsltl/official',
  liveries: 'D:/FlightWeb/01-运行核心/flight-web/public/models/liveries',
  b789Dir: 'D:/FlightWeb/01-运行核心/flight-web/public/models/fsltl/b789',
  bakedDir: 'D:/FlightWeb/02-成品资产/out/fsltl-baked',
  logsRoot: 'D:/FlightWeb/_logs',
  reportRoot: 'D:/System/文档/Doubao/flightweb-asset-optimize-20261222',
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function ensureDirSync(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

export function assertExists(p, label = p) {
  if (!fs.existsSync(p)) throw new Error(`路径不存在 [${label}]: ${p}`);
}

export function assertInsideRoots(targetPath, allowedRoots = [PATHS.workspaceRoot]) {
  const absTarget = path.resolve(targetPath).toLowerCase();
  const ok = allowedRoots.some((rootDir) => {
    const absRoot = path.resolve(rootDir).toLowerCase();
    if (absTarget === absRoot) return true;
    const prefix = absRoot.endsWith(path.sep) ? absRoot : absRoot + path.sep;
    return absTarget.startsWith(prefix);
  });
  if (!ok) {
    throw new Error(`安全拒绝：目标超出允许范围 (${allowedRoots.join(', ')}): ${targetPath}`);
  }
}

export function assertInsideRoot(targetPath, rootDir = PATHS.workspaceRoot) {
  assertInsideRoots(targetPath, [rootDir]);
}

export function parseArgs(argv = process.argv.slice(2)) {
  const flags = new Set();
  const opts = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) {
        opts[a.slice(2, eq)] = a.slice(eq + 1);
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        opts[a.slice(2)] = argv[++i];
      } else {
        flags.add(a.slice(2));
      }
    } else {
      rest.push(a);
    }
  }
  return { flags, opts, rest };
}

export function defaultConcurrency(cap = 6) {
  return Math.max(1, Math.min(cap, Math.max(1, os.cpus().length - 2)));
}

export function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export async function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (c) => hash.update(c));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

export async function walkFiles(dir, { filter = null } = {}) {
  const out = [];
  async function visit(cur) {
    const entries = await fsp.readdir(cur, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) await visit(full);
      else if (ent.isFile() && (!filter || filter(full, ent.name))) out.push(full);
    }
  }
  await visit(dir);
  return out;
}

export async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let idx = 0;
  async function worker() {
    while (true) {
      const cur = idx++;
      if (cur >= items.length) break;
      results[cur] = await fn(items[cur], cur);
    }
  }
  const n = Math.max(1, Math.min(limit, Math.max(1, items.length)));
  await Promise.all(Array.from({ length: n }, () => worker()));
  return results;
}

export async function atomicReplaceFile(
  srcTemp,
  dstFinal,
  { retries = 6, allowedRoots = [PATHS.workspaceRoot] } = {}
) {
  assertInsideRoots(srcTemp, allowedRoots);
  assertInsideRoots(dstFinal, allowedRoots);
  ensureDirSync(path.dirname(dstFinal));
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      await fsp.rename(srcTemp, dstFinal);
      return;
    } catch (err) {
      lastErr = err;
      if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES')) {
        await sleep(120 * (attempt + 1));
        continue;
      }
      if (err && err.code === 'EXDEV') {
        const localTmp = `${dstFinal}.tmp.${process.pid}.${Date.now()}`;
        try {
          await fsp.copyFile(srcTemp, localTmp);
          await fsp.rename(localTmp, dstFinal);
          await fsp.unlink(srcTemp);
          return;
        } catch (exErr) {
          if (fs.existsSync(localTmp)) await fsp.unlink(localTmp).catch(() => {});
          throw exErr;
        }
      }
      throw err;
    }
  }
  throw lastErr;
}

export async function copyFileAtomic(
  src,
  dst,
  expectedHash = null,
  allowedRoots = [PATHS.workspaceRoot, PATHS.reportRoot]
) {
  assertInsideRoots(dst, allowedRoots);
  ensureDirSync(path.dirname(dst));
  const tmp = `${dst}.recover.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  try {
    await fsp.copyFile(src, tmp);
    if (expectedHash) {
      const h = await sha256File(tmp);
      if (h !== expectedHash) throw new Error(`原子复制哈希不一致: ${dst} (${h} vs ${expectedHash})`);
    }
    await atomicReplaceFile(tmp, dst, { allowedRoots });
  } catch (err) {
    if (fs.existsSync(tmp)) await fsp.unlink(tmp).catch(() => {});
    throw err;
  }
}

export async function writeJsonAtomic(
  filePath,
  obj,
  allowedRoots = [PATHS.workspaceRoot, PATHS.reportRoot]
) {
  assertInsideRoots(filePath, allowedRoots);
  ensureDirSync(path.dirname(filePath));
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  try {
    await fsp.writeFile(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
    await atomicReplaceFile(tmp, filePath, { allowedRoots });
  } catch (err) {
    if (fs.existsSync(tmp)) await fsp.unlink(tmp).catch(() => {});
    throw err;
  }
}

function csvCell(v) {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export async function writeCsv(filePath, columns, rows) {
  const allowedRoots = [PATHS.workspaceRoot, PATHS.reportRoot];
  assertInsideRoots(filePath, allowedRoots);
  ensureDirSync(path.dirname(filePath));
  const lines = [columns.map(csvCell).join(',')];
  for (const row of rows) lines.push(columns.map((c) => csvCell(row[c])).join(','));
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  try {
    await fsp.writeFile(tmp, '\uFEFF' + lines.join('\r\n') + '\r\n', 'utf8');
    await atomicReplaceFile(tmp, filePath, { allowedRoots });
  } catch (err) {
    if (fs.existsSync(tmp)) await fsp.unlink(tmp).catch(() => {});
    throw err;
  }
}

export function appendJsonlSync(filePath, obj) {
  assertInsideRoots(filePath, [PATHS.workspaceRoot, PATHS.reportRoot]);
  ensureDirSync(path.dirname(filePath));
  const buf = Buffer.from(JSON.stringify(obj) + '\n', 'utf8');
  const fd = fs.openSync(filePath, 'a');
  try {
    let offset = 0;
    while (offset < buf.length) {
      offset += fs.writeSync(fd, buf, offset, buf.length - offset);
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function readJsonlSet(filePath, keyFn) {
  const map = new Map();
  if (!fs.existsSync(filePath)) return map;
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line);
      map.set(keyFn(rec), rec);
    } catch {
      // 忽略断电导致的末尾半行
    }
  }
  return map;
}

export async function archiveFileIfExists(filePath, tag = 'rolledback') {
  if (!fs.existsSync(filePath)) return null;
  const archived = `${filePath}.${tag}.${Date.now()}`;
  await atomicReplaceFile(filePath, archived, { allowedRoots: [PATHS.workspaceRoot, PATHS.reportRoot] });
  return archived;
}

let _globalRootCache = null;
function getGlobalNodeModules() {
  if (_globalRootCache !== null) return _globalRootCache;
  try {
    _globalRootCache = execSync('npm root -g', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    _globalRootCache = '';
  }
  return _globalRootCache;
}

function tryResolveFrom(baseFile, pkgName) {
  try {
    return createRequire(baseFile).resolve(pkgName);
  } catch {
    return null;
  }
}

export async function importProjectPkg(pkgName) {
  try {
    return await import(pkgName);
  } catch {
    const projectPkg = path.join(PATHS.projectRoot, 'package.json');
    const candidates = [tryResolveFrom(projectPkg, pkgName)];
    const globalRoot = getGlobalNodeModules();
    const cliRoots = [
      tryResolveFrom(projectPkg, '@gltf-transform/cli/package.json'),
      globalRoot ? path.join(globalRoot, '@gltf-transform/cli/package.json') : null,
      globalRoot ? path.join(globalRoot, 'package.json') : null,
    ].filter((p) => p && fs.existsSync(p));
    for (const cr of cliRoots) {
      candidates.push(tryResolveFrom(cr, pkgName));
      const extPkg = tryResolveFrom(cr, '@gltf-transform/extensions/package.json');
      if (extPkg) candidates.push(tryResolveFrom(extPkg, pkgName));
      const fnPkg = tryResolveFrom(cr, '@gltf-transform/functions/package.json');
      if (fnPkg) candidates.push(tryResolveFrom(fnPkg, pkgName));
      const corePkg = tryResolveFrom(cr, '@gltf-transform/core/package.json');
      if (corePkg) candidates.push(tryResolveFrom(corePkg, pkgName));
    }
    for (const hit of candidates.filter(Boolean)) {
      return await import(pathToFileURL(hit).href);
    }
    throw new Error(`无法解析依赖包 "${pkgName}"（已尝试本地/cli 嵌套/core+extensions+functions 嵌套/npm root -g）`);
  }
}

export async function loadGltfStack() {
  const [core, extensions, functions, meshoptPkg, sharpMod] = await Promise.all([
    importProjectPkg('@gltf-transform/core'),
    importProjectPkg('@gltf-transform/extensions'),
    importProjectPkg('@gltf-transform/functions'),
    importProjectPkg('meshoptimizer'),
    importProjectPkg('sharp'),
  ]);
  const sharp = sharpMod.default || sharpMod;
  sharp.cache(false);
  sharp.concurrency(1);
  const MeshoptEncoder = meshoptPkg.MeshoptEncoder || meshoptPkg.default?.MeshoptEncoder;
  const MeshoptDecoder = meshoptPkg.MeshoptDecoder || meshoptPkg.default?.MeshoptDecoder;
  if (!MeshoptEncoder || !MeshoptDecoder) {
    throw new Error('meshoptimizer 未导出 MeshoptEncoder/MeshoptDecoder');
  }
  if (MeshoptEncoder.ready) await MeshoptEncoder.ready;
  if (MeshoptDecoder.ready) await MeshoptDecoder.ready;
  const coreExp = core.NodeIO ? core : (core.default || core);
  const extExp = extensions.ALL_EXTENSIONS ? extensions : (extensions.default || extensions);
  const fnExp = functions.quantize ? functions : (functions.default || functions);
  return {
    NodeIO: coreExp.NodeIO,
    PropertyType: coreExp.PropertyType,
    ALL_EXTENSIONS: extExp.ALL_EXTENSIONS,
    EXTTextureWebP: extExp.EXTTextureWebP,
    EXTMeshoptCompression: extExp.EXTMeshoptCompression,
    quantize: fnExp.quantize,
    reorder: fnExp.reorder,
    weld: fnExp.weld,
    MeshoptEncoder,
    MeshoptDecoder,
    sharp,
  };
}

export function createNodeIO(stack) {
  return new stack.NodeIO()
    .registerExtensions(stack.ALL_EXTENSIONS)
    .registerDependencies({
      'meshopt.encoder': stack.MeshoptEncoder,
      'meshopt.decoder': stack.MeshoptDecoder,
    });
}

function readExactSync(fd, buf, length, position, label) {
  let offset = 0;
  while (offset < length) {
    const n = fs.readSync(fd, buf, offset, length - offset, position + offset);
    if (n <= 0) throw new Error(`GLB 读取中断 (${offset}/${length}): ${label}`);
    offset += n;
  }
}

export function readPngDimsFast(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const head = Buffer.alloc(24);
    readExactSync(fd, head, 24, 0, filePath);
    const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    if (!head.subarray(0, 8).equals(sig) || head.toString('ascii', 12, 16) !== 'IHDR') {
      return null;
    }
    return {
      width: head.readUInt32BE(16),
      height: head.readUInt32BE(20),
    };
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

function decodeAndParseJsonChunk(rawBuf, label) {
  const warnings = [];
  let text = rawBuf.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) {
    warnings.push('json_bom');
    text = text.slice(1);
  }
  if (/\0+$/.test(text)) {
    warnings.push('json_nul_padding');
    text = text.replace(/\0+$/, '');
  }
  text = text.replace(/ +$/, '');
  return { json: JSON.parse(text), warnings };
}

export function parseGlbHeaderAndJson(filePathOrBuf) {
  const isBuf = Buffer.isBuffer(filePathOrBuf) || filePathOrBuf instanceof Uint8Array;
  const label = isBuf ? '<buffer>' : filePathOrBuf;
  const MAX_JSON_CHUNK = 128 * 1024 * 1024;
  let totalBytes, headerLen, magic, version, chunk0Len, chunk0Type, jsonBuf;
  let chunk1Length = 0;

  if (isBuf) {
    const buf = Buffer.from(filePathOrBuf.buffer, filePathOrBuf.byteOffset, filePathOrBuf.byteLength);
    totalBytes = buf.byteLength;
    if (totalBytes < 20) throw new Error(`GLB buffer 过小 (${totalBytes}): ${label}`);
    magic = buf.readUInt32LE(0);
    version = buf.readUInt32LE(4);
    headerLen = buf.readUInt32LE(8);
    chunk0Len = buf.readUInt32LE(12);
    chunk0Type = buf.readUInt32LE(16);
    if (magic !== 0x46546c67 || version !== 2) throw new Error(`非法 GLB v2: ${label}`);
    if (headerLen !== totalBytes) throw new Error(`GLB header.length(${headerLen}) != actual(${totalBytes}): ${label}`);
    if (chunk0Type !== 0x4e4f534a) throw new Error(`Chunk0 非 JSON: 0x${chunk0Type.toString(16)}`);
    if (chunk0Len === 0 || chunk0Len > MAX_JSON_CHUNK || chunk0Len % 4 !== 0 || 20 + chunk0Len > totalBytes) {
      throw new Error(`Chunk0 长度非法 (${chunk0Len}): ${label}`);
    }
    jsonBuf = buf.subarray(20, 20 + chunk0Len);
    if (20 + chunk0Len < totalBytes) {
      const c1Pos = 20 + chunk0Len;
      if (c1Pos + 8 > totalBytes) throw new Error(`Chunk1 头部截断: ${label}`);
      const c1Len = buf.readUInt32LE(c1Pos);
      const c1Type = buf.readUInt32LE(c1Pos + 4);
      if (c1Type !== 0x004e4942 || c1Len % 4 !== 0 || c1Pos + 8 + c1Len !== totalBytes) {
        throw new Error(`Chunk1 (BIN) 非法: type=0x${c1Type.toString(16)} len=${c1Len} total=${totalBytes}`);
      }
      chunk1Length = c1Len;
    }
  } else {
    const fd = fs.openSync(filePathOrBuf, 'r');
    try {
      totalBytes = fs.fstatSync(fd).size;
      if (totalBytes < 20) throw new Error(`GLB 文件过小 (${totalBytes}): ${label}`);
      const head = Buffer.alloc(20);
      readExactSync(fd, head, 20, 0, label);
      magic = head.readUInt32LE(0);
      version = head.readUInt32LE(4);
      headerLen = head.readUInt32LE(8);
      chunk0Len = head.readUInt32LE(12);
      chunk0Type = head.readUInt32LE(16);
      if (magic !== 0x46546c67 || version !== 2) throw new Error(`非法 GLB v2: ${label}`);
      if (headerLen !== totalBytes) throw new Error(`GLB header.length(${headerLen}) != actual(${totalBytes}): ${label}`);
      if (chunk0Type !== 0x4e4f534a) throw new Error(`Chunk0 非 JSON: 0x${chunk0Type.toString(16)}`);
      if (chunk0Len === 0 || chunk0Len > MAX_JSON_CHUNK || chunk0Len % 4 !== 0 || 20 + chunk0Len > totalBytes) {
        throw new Error(`Chunk0 长度非法 (${chunk0Len}): ${label}`);
      }
      jsonBuf = Buffer.alloc(chunk0Len);
      readExactSync(fd, jsonBuf, chunk0Len, 20, label);
      if (20 + chunk0Len < totalBytes) {
        const c1Pos = 20 + chunk0Len;
        if (c1Pos + 8 > totalBytes) throw new Error(`Chunk1 头部截断: ${label}`);
        const c1Head = Buffer.alloc(8);
        readExactSync(fd, c1Head, 8, c1Pos, label);
        const c1Len = c1Head.readUInt32LE(0);
        const c1Type = c1Head.readUInt32LE(4);
        if (c1Type !== 0x004e4942 || c1Len % 4 !== 0 || c1Pos + 8 + c1Len !== totalBytes) {
          throw new Error(`Chunk1 (BIN) 非法: type=0x${c1Type.toString(16)} len=${c1Len} total=${totalBytes}`);
        }
        chunk1Length = c1Len;
      }
    } finally {
      fs.closeSync(fd);
    }
  }
  const { json, warnings } = decodeAndParseJsonChunk(jsonBuf, label);
  return { totalBytes, jsonLength: chunk0Len, chunk1Length, warnings, json };
}

// GLB 快照/差异比较已拆至 ./_glb-diff.mjs（2026-12-29）；此处保持原导出面。
export {
  stableJson,
  snapshotGlbJson,
  diffGlbSnapshots,
  diffGlbSemanticJson,
} from './_glb-diff.mjs';

const ALLOWED_LOSSY_SLOTS = new Set(['baseColorTexture', 'emissiveTexture']);

export function classifyTextureRole(doc, tex, PropertyType) {
  const edges = doc.getGraph().listParentEdges(tex);
  let hasLossySlot = false;
  let hasProtectedSlot = false;
  for (const edge of edges) {
    const pType = edge.getParent().propertyType;
    if (pType === PropertyType.ROOT || pType === 'Root') continue;
    if ((pType === PropertyType.MATERIAL || pType === 'Material') && ALLOWED_LOSSY_SLOTS.has(edge.getName())) {
      hasLossySlot = true;
    } else {
      hasProtectedSlot = true;
    }
  }
  if (hasProtectedSlot) return 'data_protected';
  if (hasLossySlot) return 'color_lossy_ok';
  return 'orphan_skip';
}

export async function analyzeBufferAlpha(sharp, inputBuf) {
  const { data, info } = await sharp(inputBuf)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  let hasRealAlpha = false;
  let transparentPixels = 0;
  const totalPixels = info.width * info.height;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] < 255) {
      hasRealAlpha = true;
      transparentPixels++;
    }
  }
  return {
    width: info.width,
    height: info.height,
    hasRealAlpha,
    transparentRatio: totalPixels > 0 ? transparentPixels / totalPixels : 0,
  };
}

export async function computeImageDiff(sharp, origBuf, webpBuf, hasRealAlpha) {
  const [a, b] = await Promise.all([
    sharp(origBuf).ensureAlpha().flatten({ background: { r: 255, g: 255, b: 255 } }).toColourspace('srgb').removeAlpha().raw().toBuffer({ resolveWithObject: true }),
    sharp(webpBuf).ensureAlpha().flatten({ background: { r: 255, g: 255, b: 255 } }).toColourspace('srgb').removeAlpha().raw().toBuffer({ resolveWithObject: true }),
  ]);
  if (a.info.width !== b.info.width || a.info.height !== b.info.height || a.data.length !== b.data.length) {
    throw new Error('转换前后分辨率或通道数不一致');
  }
  const hist = new Uint32Array(256);
  let sumAbs = 0;
  let maxDelta = 0;
  let highErr = 0;
  const n = a.data.length;
  for (let i = 0; i < n; i++) {
    const d = Math.abs(a.data[i] - b.data[i]);
    hist[d]++;
    sumAbs += d;
    if (d > maxDelta) maxDelta = d;
    if (d > 15) highErr++;
  }
  const p99Target = Math.floor(n * 0.99);
  let acc = 0;
  let p99Delta = 0;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= p99Target) {
      p99Delta = v;
      break;
    }
  }
  let alphaMaxDelta = 0;
  if (hasRealAlpha) {
    const [aa, ab] = await Promise.all([
      sharp(origBuf).ensureAlpha().extractChannel(3).raw().toBuffer(),
      sharp(webpBuf).ensureAlpha().extractChannel(3).raw().toBuffer(),
    ]);
    for (let i = 0; i < aa.length; i++) {
      const d = Math.abs(aa[i] - ab[i]);
      if (d > alphaMaxDelta) alphaMaxDelta = d;
    }
  }
  return {
    width: a.info.width,
    height: a.info.height,
    mae: Number((sumAbs / Math.max(1, n)).toFixed(4)),
    maxDelta,
    p99Delta,
    highErrPct: Number(((highErr / Math.max(1, n)) * 100).toFixed(4)),
    alphaMaxDelta,
  };
}

export async function compressDocTexturesWebp(
  doc,
  sharp,
  PropertyType,
  { quality = 90, effort = 4, maxMae = 3.0 } = {}
) {
  const textures = doc.getRoot().listTextures();
  let converted = 0;
  let skippedWebp = 0;
  let skippedProtected = 0;
  let skippedJpeg = 0;
  let skippedQuality = 0;
  let skippedNotSmaller = 0;
  let savedBytes = 0;

  for (const tex of textures) {
    const mime = tex.getMimeType();
    if (mime === 'image/webp') { skippedWebp++; continue; }
    if (classifyTextureRole(doc, tex, PropertyType) !== 'color_lossy_ok') { skippedProtected++; continue; }
    if (mime === 'image/jpeg') { skippedJpeg++; continue; }
    const raw = tex.getImage();
    if (!raw || raw.byteLength === 0) continue;
    const origBuf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    const alpha = await analyzeBufferAlpha(sharp, origBuf);
    const outBuf = alpha.hasRealAlpha
      ? await sharp(origBuf).webp({ quality, alphaQuality: 100, smartSubsample: true, effort }).toBuffer()
      : await sharp(origBuf).removeAlpha().webp({ quality, effort }).toBuffer();
    const diff = await computeImageDiff(sharp, origBuf, outBuf, alpha.hasRealAlpha);
    if (diff.alphaMaxDelta > 0 || diff.mae > maxMae) { skippedQuality++; continue; }
    if (outBuf.byteLength < origBuf.byteLength) {
      tex.setImage(new Uint8Array(outBuf));
      tex.setMimeType('image/webp');
      savedBytes += origBuf.byteLength - outBuf.byteLength;
      converted++;
    } else {
      skippedNotSmaller++;
    }
  }
  return { converted, skippedWebp, skippedProtected, skippedJpeg, skippedQuality, skippedNotSmaller, savedBytes };
}

export function enableMeshoptCodecOnly(doc, stack, methodName = 'QUANTIZE') {
  const enumObj = stack.EXTMeshoptCompression?.EncoderMethod;
  if (!enumObj) throw new Error('EXTMeshoptCompression.EncoderMethod 不存在，请先运行 Phase 0 探针。');
  const method = enumObj[methodName];
  if (method === undefined) {
    throw new Error(`未知 EncoderMethod "${methodName}"，可用键: ${Object.keys(enumObj).join(', ')}`);
  }
  doc.createExtension(stack.EXTMeshoptCompression)
    .setRequired(true)
    .setEncoderOptions({ method });
}

export async function commitPair2PC({
  name,
  runSig,
  primaryPath,
  mirrorPath = null,
  outBuf,
  origBuf,
  backupPrimary,
  backupMirror = null,
  journalPath,
}) {
  const origHash = sha256Buffer(origBuf);
  const newHash = sha256Buffer(outBuf);
  const isPair = Boolean(mirrorPath);
  if (isPair) {
    const mHash = await sha256File(mirrorPath);
    if (mHash !== origHash) throw new Error(`2PC 前置校验失败：双端哈希不一致 ${name} (${origHash} vs ${mHash})`);
  }
  if (!fs.existsSync(backupPrimary)) await copyFileAtomic(primaryPath, backupPrimary, origHash);
  if (isPair && !fs.existsSync(backupMirror)) await copyFileAtomic(mirrorPath, backupMirror, origHash);

  const tmpPrimary = path.join(path.dirname(primaryPath), `.tmp.${process.pid}.${name}`);
  const tmpMirror = isPair ? path.join(path.dirname(mirrorPath), `.tmp.${process.pid}.${name}`) : null;
  try {
    await fsp.writeFile(tmpPrimary, outBuf);
    if ((await sha256File(tmpPrimary)) !== newHash) throw new Error(`primary tmp 哈希校验失败: ${name}`);
    if (isPair) {
      await fsp.writeFile(tmpMirror, outBuf);
      if ((await sha256File(tmpMirror)) !== newHash) throw new Error(`mirror tmp 哈希校验失败: ${name}`);
    }
    appendJsonlSync(journalPath, {
      name, runSig, isOfficial: isPair, primaryPath, mirrorPath, origHash, newHash,
      origBytes: origBuf.byteLength, newBytes: outBuf.byteLength, state: 'PENDING', ts: new Date().toISOString(),
    });
    await atomicReplaceFile(tmpPrimary, primaryPath);
    if (isPair) await atomicReplaceFile(tmpMirror, mirrorPath);

    const pDone = await sha256File(primaryPath);
    const mDone = isPair ? await sha256File(mirrorPath) : pDone;
    if (pDone !== newHash || mDone !== newHash) {
      throw new Error(`提交后双端哈希异常: primary=${pDone} mirror=${mDone}`);
    }
    appendJsonlSync(journalPath, {
      name, runSig, isOfficial: isPair, primaryPath, mirrorPath, origHash, newHash,
      origBytes: origBuf.byteLength, newBytes: outBuf.byteLength, state: 'COMMITTED', ts: new Date().toISOString(),
    });
  } catch (err) {
    if (fs.existsSync(backupPrimary)) await copyFileAtomic(backupPrimary, primaryPath, origHash).catch(() => {});
    if (isPair && fs.existsSync(backupMirror)) await copyFileAtomic(backupMirror, mirrorPath, origHash).catch(() => {});
    appendJsonlSync(journalPath, {
      name, runSig, isOfficial: isPair, primaryPath, mirrorPath, origHash, newHash,
      state: 'ROLLED_BACK', error: err.message, ts: new Date().toISOString(),
    });
    throw err;
  } finally {
    if (fs.existsSync(tmpPrimary)) await fsp.unlink(tmpPrimary).catch(() => {});
    if (tmpMirror && fs.existsSync(tmpMirror)) await fsp.unlink(tmpMirror).catch(() => {});
  }
}

export async function recoverPair2PC({ journalPath, backupPrimaryDir, backupMirrorDir, scanDirs = [] }) {
  const latest = readJsonlSet(journalPath, (r) => r.name);
  let healed = 0;
  for (const [name, rec] of latest.entries()) {
    if (rec.state !== 'PENDING') continue;
    const bakP = path.join(backupPrimaryDir, name);
    if (fs.existsSync(bakP) && rec.primaryPath) await copyFileAtomic(bakP, rec.primaryPath, rec.origHash || null);
    if (rec.isOfficial && rec.mirrorPath) {
      const bakM = path.join(backupMirrorDir, name);
      if (fs.existsSync(bakM)) await copyFileAtomic(bakM, rec.mirrorPath, rec.origHash || null);
    }
    appendJsonlSync(journalPath, { ...rec, state: 'ROLLED_BACK', ts: new Date().toISOString() });
    healed++;
  }
  let cleanedTmp = 0;
  for (const dir of scanDirs) {
    if (!fs.existsSync(dir)) continue;
    for (const ent of await fsp.readdir(dir)) {
      if (/^\.(tmp|recover)\./.test(ent)) {
        await fsp.unlink(path.join(dir, ent)).catch(() => {});
        cleanedTmp++;
      }
    }
  }
  return { healed, cleanedTmp };
}

export function extractPoseNodeReport(poseJson, glbNodeNameSet) {
  const matched = new Set();
  const suspectedMissing = new Set();
  const skipKeys = new Set(['comment', 'note', 'description', 'version', 'type', 'aircraft', 'family', 'id', 'mode']);
  function walk(val, key = '') {
    if (typeof val === 'string') {
      if (glbNodeNameSet.has(val)) matched.add(val);
      else if (/node|target|door|gear|flap|slat|spoiler|rudder|elev|aileron|wheel|light|prop|eng/i.test(key)) {
        suspectedMissing.add(val);
      }
      return;
    }
    if (Array.isArray(val)) {
      for (const it of val) walk(it, key);
      return;
    }
    if (val && typeof val === 'object') {
      for (const [k, v] of Object.entries(val)) {
        if (!skipKeys.has(k) && glbNodeNameSet.has(k)) matched.add(k);
        walk(v, k);
      }
    }
  }
  walk(poseJson);
  return { matched: [...matched].sort(), suspectedMissing: [...suspectedMissing].sort() };
}
