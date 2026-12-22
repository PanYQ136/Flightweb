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

export function stableJson(val) {
  if (Array.isArray(val)) return '[' + val.map(stableJson).join(',') + ']';
  if (val && typeof val === 'object') {
    return '{' + Object.keys(val).sort().map((k) => JSON.stringify(k) + ':' + stableJson(val[k])).join(',') + '}';
  }
  return JSON.stringify(val);
}

function arrApproxEqual(a, b, eps = 1e-5) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (Math.abs(a[i] - b[i]) > eps) return false;
  }
  return true;
}

function texInfoSnap(ti) {
  if (!ti) return null;
  return {
    index: ti.index,
    texCoord: ti.texCoord ?? 0,
    scale: ti.scale ?? null,
    strength: ti.strength ?? null,
    extensionsKey: stableJson(ti.extensions || {}),
  };
}

export function snapshotGlbJson(json, totalBytes = 0) {
  const nodes = json.nodes || [];
  const meshes = json.meshes || [];
  const accessors = json.accessors || [];
  const materials = json.materials || [];
  const textures = json.textures || [];
  const images = json.images || [];
  const samplers = json.samplers || [];
  const animations = json.animations || [];
  const skins = json.skins || [];
  const scenes = json.scenes || [];

  let primitiveCount = 0;
  let triangleCount = 0;
  let vertexCount = 0;
  const primSignatures = [];
  const meshTris = [];
  for (const m of meshes) {
    let mTris = 0;
    for (const p of m.primitives || []) {
      primitiveCount++;
      const mode = p.mode ?? 4;
      const posIdx = p.attributes?.POSITION;
      const vCount = posIdx !== undefined ? (accessors[posIdx]?.count ?? 0) : 0;
      vertexCount += vCount;
      const idxCount = p.indices !== undefined ? (accessors[p.indices]?.count ?? 0) : vCount;
      const pTris = mode === 4 ? idxCount / 3 : (mode === 5 || mode === 6 ? Math.max(0, idxCount - 2) : 0);
      mTris += pTris;
      triangleCount += pTris;
      primSignatures.push({
        mode,
        semantics: Object.keys(p.attributes || {}).sort(),
        targetCount: (p.targets || []).length,
        hasIndices: p.indices !== undefined,
        material: p.material ?? null,
        tris: pTris,
        attrTypes: Object.fromEntries(
          Object.entries(p.attributes || {}).sort().map(([k, idx]) => [k, accessors[idx]?.type ?? null])
        ),
      });
    }
    meshTris.push(mTris);
  }

  const matMeta = materials.map((m) => {
    const pbr = m.pbrMetallicRoughness || {};
    return {
      name: m.name ?? null,
      alphaMode: m.alphaMode ?? 'OPAQUE',
      alphaCutoff: m.alphaMode === 'MASK' ? (m.alphaCutoff ?? 0.5) : null,
      doubleSided: Boolean(m.doubleSided),
      baseColorFactor: pbr.baseColorFactor ?? [1, 1, 1, 1],
      metallicFactor: pbr.metallicFactor ?? 1,
      roughnessFactor: pbr.roughnessFactor ?? 1,
      emissiveFactor: m.emissiveFactor ?? [0, 0, 0],
      slots: {
        baseColorTexture: texInfoSnap(pbr.baseColorTexture),
        metallicRoughnessTexture: texInfoSnap(pbr.metallicRoughnessTexture),
        normalTexture: texInfoSnap(m.normalTexture),
        occlusionTexture: texInfoSnap(m.occlusionTexture),
        emissiveTexture: texInfoSnap(m.emissiveTexture),
      },
      extensionsKey: stableJson(m.extensions || {}),
    };
  });

  const dualSourceTextures = textures.filter(
    (t) => t.source !== undefined && t.extensions?.EXT_texture_webp?.source !== undefined
  ).length;

  const mimeCounts = {};
  for (const im of images) {
    const mm = im.mimeType ?? 'unknown';
    mimeCounts[mm] = (mimeCounts[mm] || 0) + 1;
  }

  return {
    totalBytes,
    extensionsUsed: [...(json.extensionsUsed || [])].sort(),
    extensionsRequired: [...(json.extensionsRequired || [])].sort(),
    defaultScene: json.scene ?? 0,
    scenes: scenes.map((s) => ({ name: s.name ?? null, nodes: [...(s.nodes || [])] })),
    nodeCount: nodes.length,
    nodeNames: nodes.map((n) => n.name ?? null),
    nodeTree: nodes.map((n) => ({
      name: n.name ?? null,
      mesh: n.mesh ?? null,
      skin: n.skin ?? null,
      weights: n.weights ? [...n.weights] : null,
      children: n.children ? [...n.children] : [],
      translation: n.translation ? [...n.translation] : null,
      rotation: n.rotation ? [...n.rotation] : null,
      scale: n.scale ? [...n.scale] : null,
      matrix: n.matrix ? [...n.matrix] : null,
    })),
    meshCount: meshes.length,
    meshTris,
    primitiveCount,
    triangleCount,
    vertexCount,
    primSignatures,
    accessorCount: accessors.length,
    accessorMeta: accessors.map((a) => ({
      count: a.count,
      componentType: a.componentType,
      type: a.type,
      normalized: Boolean(a.normalized),
      sparse: Boolean(a.sparse),
    })),
    materialCount: materials.length,
    matMeta,
    textureCount: textures.length,
    dualSourceTextures,
    samplerCount: samplers.length,
    samplers: samplers.map((s) => stableJson(s)),
    imageCount: images.length,
    mimeCounts,
    skinCount: skins.length,
    animationCount: animations.length,
    animMeta: animations.map((a) => ({
      name: a.name ?? null,
      channels: (a.channels || []).map((c) => ({
        targetNode: c.target?.node ?? null,
        targetNodeName: c.target?.node !== undefined ? (nodes[c.target.node]?.name ?? null) : null,
        targetPath: c.target?.path ?? null,
        interpolation: a.samplers?.[c.sampler]?.interpolation ?? 'LINEAR',
      })),
    })),
  };
}

export function diffGlbSnapshots(before, after, opts = {}) {
  const {
    allowQuantize = false,
    allowVertexChange = false,
    allowAddedRequiredExts = [],
    stripSpec = null, // { strippedNodeIndices: Set<number>, expectedRemovedTris: number, survivingMatNames: Set<string> }
    forbidDraco = true,
    requiredPoseNodes = [],
  } = opts;
  const errors = [];

  if (forbidDraco && after.extensionsUsed.includes('KHR_draco_mesh_compression')) {
    errors.push('禁止出现 KHR_draco_mesh_compression');
  }
  const allowedReq = new Set([...before.extensionsRequired, ...allowAddedRequiredExts]);
  for (const ext of after.extensionsRequired) {
    if (!allowedReq.has(ext)) errors.push(`新增未允许的 extensionsRequired: ${ext}`);
  }
  if (after.extensionsUsed.includes('KHR_texture_transform') && !before.extensionsUsed.includes('KHR_texture_transform')) {
    errors.push('禁止静默新增 KHR_texture_transform');
  }
  if (before.defaultScene !== after.defaultScene || stableJson(before.scenes) !== stableJson(after.scenes)) {
    errors.push('scenes 或默认 scene 节点索引变化');
  }
  if (before.skinCount !== after.skinCount) errors.push(`skinCount 变化: ${before.skinCount} -> ${after.skinCount}`);
  if (before.nodeCount !== after.nodeCount) errors.push(`nodeCount 变化: ${before.nodeCount} -> ${after.nodeCount}`);
  if (stableJson(before.nodeNames) !== stableJson(after.nodeNames)) errors.push('nodeNames 顺序或名称变化');

  for (let i = 0; i < Math.min(before.nodeTree.length, after.nodeTree.length); i++) {
    const bn = before.nodeTree[i];
    const an = after.nodeTree[i];
    if (stableJson(bn.children) !== stableJson(an.children)) errors.push(`node[${i}](${bn.name}) children 变化`);
    if (bn.skin !== an.skin || stableJson(bn.weights) !== stableJson(an.weights)) {
      errors.push(`node[${i}](${bn.name}) skin/weights 变化`);
    }
    if (stripSpec) {
      if (stripSpec.strippedNodeIndices.has(i)) {
        if (an.mesh !== null) errors.push(`预期剥离节点[${i}](${bn.name}) 仍绑定 mesh=${an.mesh}`);
      } else if ((bn.mesh === null) !== (an.mesh === null)) {
        errors.push(`非剥离节点[${i}](${bn.name}) mesh 存在性变化: ${bn.mesh} -> ${an.mesh}`);
      }
    } else if (bn.mesh !== an.mesh) {
      errors.push(`node[${i}](${bn.name}) mesh 绑定变化: ${bn.mesh} -> ${an.mesh}`);
    }
    if (!allowQuantize) {
      if (
        !arrApproxEqual(bn.translation, an.translation) ||
        !arrApproxEqual(bn.rotation, an.rotation) ||
        !arrApproxEqual(bn.scale, an.scale) ||
        !arrApproxEqual(bn.matrix, an.matrix)
      ) {
        errors.push(`node[${i}](${bn.name}) TRS/matrix 变化`);
      }
    } else {
      // quantize 只允许 translation/scale 承载反量化偏移，禁止改动 rotation 或拆解 matrix
      if (!arrApproxEqual(bn.rotation, an.rotation)) {
        errors.push(`node[${i}](${bn.name}) quantize 后 rotation 异常变化`);
      }
      if (!arrApproxEqual(bn.matrix, an.matrix)) {
        errors.push(`node[${i}](${bn.name}) quantize 后 matrix 异常变化`);
      }
    }
  }

  if (stripSpec) {
    const actualRemoved = before.triangleCount - after.triangleCount;
    if (Math.abs(actualRemoved - stripSpec.expectedRemovedTris) > 1e-6) {
      errors.push(`剥离三角面不符: 预期 ${stripSpec.expectedRemovedTris}, 实际 ${actualRemoved}`);
    }
  } else {
    if (before.meshCount !== after.meshCount) errors.push(`meshCount 变化: ${before.meshCount} -> ${after.meshCount}`);
    if (before.primitiveCount !== after.primitiveCount) errors.push(`primitiveCount 变化: ${before.primitiveCount} -> ${after.primitiveCount}`);
    if (Math.abs(before.triangleCount - after.triangleCount) > 1e-6) {
      errors.push(`triangleCount 变化: ${before.triangleCount} -> ${after.triangleCount}`);
    }
    if (!allowVertexChange && before.vertexCount !== after.vertexCount) {
      errors.push(`vertexCount 变化: ${before.vertexCount} -> ${after.vertexCount}`);
    }
    if (before.primSignatures.length !== after.primSignatures.length) {
      errors.push('primSignatures 长度变化');
    } else {
      for (let i = 0; i < before.primSignatures.length; i++) {
        const bp = before.primSignatures[i];
        const ap = after.primSignatures[i];
        const idxOk = allowVertexChange ? (!bp.hasIndices || ap.hasIndices) : bp.hasIndices === ap.hasIndices;
        if (
          bp.mode !== ap.mode ||
          bp.targetCount !== ap.targetCount ||
          bp.material !== ap.material ||
          !idxOk ||
          stableJson(bp.semantics) !== stableJson(ap.semantics) ||
          stableJson(bp.attrTypes) !== stableJson(ap.attrTypes)
        ) {
          errors.push(`primitive[${i}] 签名/语义/attrType/材质绑定变化`);
        }
      }
    }
  }

  if (!allowQuantize && !allowVertexChange && !stripSpec) {
    if (before.accessorCount !== after.accessorCount) {
      errors.push(`accessorCount 变化: ${before.accessorCount} -> ${after.accessorCount}`);
    } else if (stableJson(before.accessorMeta) !== stableJson(after.accessorMeta)) {
      errors.push('accessor componentType/type/count/normalized 变化');
    }
  } else if (allowQuantize && !stripSpec) {
    if (before.accessorCount !== after.accessorCount) {
      errors.push(`quantize 后 accessorCount 变化: ${before.accessorCount} -> ${after.accessorCount}`);
    } else {
      for (let i = 0; i < before.accessorMeta.length; i++) {
        const ba = before.accessorMeta[i];
        const aa = after.accessorMeta[i];
        if (!Number.isInteger(aa.count) || aa.count < 0 || ba.count !== aa.count || ba.type !== aa.type || ba.sparse !== aa.sparse) {
          errors.push(`quantize 后 accessor[${i}] count/type/sparse 异常`);
        }
      }
    }
  }

  // 材质/贴图/采样器校验（stripSpec 仅释放孤立 mesh/accessor，不删材质，因此同样做 1:1 校验）
  if (before.materialCount !== after.materialCount) errors.push(`materialCount 变化: ${before.materialCount} -> ${after.materialCount}`);
  if (before.textureCount !== after.textureCount) errors.push(`textureCount 变化: ${before.textureCount} -> ${after.textureCount}`);
  if (before.imageCount !== after.imageCount) errors.push(`imageCount 变化: ${before.imageCount} -> ${after.imageCount}`);
  if (before.samplerCount !== after.samplerCount || stableJson(before.samplers) !== stableJson(after.samplers)) {
    errors.push('samplers 数量或参数变化');
  }
  for (let i = 0; i < Math.min(before.matMeta.length, after.matMeta.length); i++) {
    if (stableJson(before.matMeta[i]) !== stableJson(after.matMeta[i])) {
      errors.push(`material[${i}](${before.matMeta[i].name}) 参数/槽位/texCoord/alphaMode/extensions 变化`);
    }
  }
  if (stripSpec?.survivingMatNames) {
    const afterNames = new Set(after.matMeta.map((m) => m.name).filter(Boolean));
    for (const nm of stripSpec.survivingMatNames) {
      if (!afterNames.has(nm)) errors.push(`存活材质丢失: ${nm}`);
    }
  }

  if (before.animationCount !== after.animationCount || stableJson(before.animMeta) !== stableJson(after.animMeta)) {
    errors.push('animation channels/targets/interpolation 变化');
  }
  if (requiredPoseNodes.length > 0) {
    const afterSet = new Set(after.nodeNames.filter(Boolean));
    const missing = requiredPoseNodes.filter((n) => !afterSet.has(n));
    if (missing.length > 0) errors.push(`pose 节点缺失 (${missing.length}): ${missing.slice(0, 10).join(', ')}`);
  }
  return errors;
}

function nodeLocalMatrix(n) {
  if (Array.isArray(n.matrix) && n.matrix.length === 16) return n.matrix.slice();
  const [tx, ty, tz] = n.translation || [0, 0, 0];
  const [x, y, z, w] = n.rotation || [0, 0, 0, 1];
  const [sx, sy, sz] = n.scale || [1, 1, 1];
  const x2 = x + x;
  const y2 = y + y;
  const z2 = z + z;
  const xx = x * x2;
  const xy = x * y2;
  const xz = x * z2;
  const yy = y * y2;
  const yz = y * z2;
  const zz = z * z2;
  const wx = w * x2;
  const wy = w * y2;
  const wz = w * z2;
  return [
    (1 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0,
    (xy - wz) * sy, (1 - (xx + zz)) * sy, (yz + wx) * sy, 0,
    (xz + wy) * sz, (yz - wx) * sz, (1 - (xx + yy)) * sz, 0,
    tx, ty, tz, 1,
  ];
}

function matricesApproxEqual(a, b, eps = 1e-4) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const scale = Math.max(1, Math.abs(a[i]), Math.abs(b[i]));
    if (Math.abs(a[i] - b[i]) > eps * scale) return false;
  }
  return true;
}

function normalizeSampler(s) {
  if (!s) return null;
  return {
    ...s,
    wrapS: s.wrapS ?? 10497,
    wrapT: s.wrapT ?? 10497,
  };
}

function resolveSlotTexture(json, ti) {
  if (!ti || ti.index === undefined) return null;
  const tex = (json.textures || [])[ti.index];
  if (!tex) return { missing: true, index: ti.index };
  const src = tex.extensions?.EXT_texture_webp?.source ?? tex.source;
  const im = (json.images || [])[src] || {};
  const sampler = tex.sampler !== undefined ? normalizeSampler((json.samplers || [])[tex.sampler]) : null;
  return {
    image: im.name || `imageIndex:${src}`,
    sampler: sampler ? stableJson(sampler) : null,
    texCoord: ti.texCoord ?? 0,
    scale: ti.scale ?? null,
    strength: ti.strength ?? null,
    extensionsKey: stableJson(ti.extensions || {}),
  };
}

function materialSemantic(json, m) {
  const pbr = m.pbrMetallicRoughness || {};
  return {
    name: m.name ?? null,
    alphaMode: m.alphaMode ?? 'OPAQUE',
    alphaCutoff: m.alphaMode === 'MASK' ? (m.alphaCutoff ?? 0.5) : null,
    doubleSided: Boolean(m.doubleSided),
    baseColorFactor: pbr.baseColorFactor ?? [1, 1, 1, 1],
    metallicFactor: pbr.metallicFactor ?? 1,
    roughnessFactor: pbr.roughnessFactor ?? 1,
    emissiveFactor: m.emissiveFactor ?? [0, 0, 0],
    slots: {
      baseColorTexture: resolveSlotTexture(json, pbr.baseColorTexture),
      metallicRoughnessTexture: resolveSlotTexture(json, pbr.metallicRoughnessTexture),
      normalTexture: resolveSlotTexture(json, m.normalTexture),
      occlusionTexture: resolveSlotTexture(json, m.occlusionTexture),
      emissiveTexture: resolveSlotTexture(json, m.emissiveTexture),
    },
    extensionsKey: stableJson(m.extensions || {}),
  };
}

function accessorProfile(json, idx) {
  if (idx === undefined || idx === null) return null;
  const a = (json.accessors || [])[idx];
  if (!a) return { missing: true, index: idx };
  return {
    componentType: a.componentType,
    type: a.type,
    count: a.count,
    normalized: Boolean(a.normalized),
    sparse: Boolean(a.sparse),
  };
}

/**
 * 语义级 GLB 对比：glTF-Transform 在 read/write 时会重排 accessor / texture 索引、
 * 把缺省 sampler 参数显式写出、清理近零 TRS，这些都属于无语义变化的规范化。
 * 本函数按节点树、图元属性配置、材质槽位解析后的图像身份与 sampler、动画等做语义比较，
 * 只对真正的结构/外观变化报错。用于贴图-only 批处理（Batch C/D）的放行门禁。
 */
export function diffGlbSemanticJson(beforeJson, afterJson, opts = {}) {
  const { allowAddedRequiredExts = [], forbidDraco = true } = opts;
  const errors = [];

  const before = beforeJson && typeof beforeJson === 'object' ? beforeJson : {};
  const after = afterJson && typeof afterJson === 'object' ? afterJson : {};
  const beforeUsed = [...(before.extensionsUsed || [])].sort();
  const afterUsed = [...(after.extensionsUsed || [])].sort();
  const beforeReq = [...(before.extensionsRequired || [])].sort();
  const afterReq = [...(after.extensionsRequired || [])].sort();
  if (forbidDraco && afterUsed.includes('KHR_draco_mesh_compression')) {
    errors.push('禁止出现 KHR_draco_mesh_compression');
  }
  if (afterUsed.includes('KHR_texture_transform') && !beforeUsed.includes('KHR_texture_transform')) {
    errors.push('禁止静默新增 KHR_texture_transform');
  }
  const allowedReq = new Set([...beforeReq, ...allowAddedRequiredExts]);
  for (const ext of afterReq) {
    if (!allowedReq.has(ext)) errors.push(`新增未允许的 extensionsRequired: ${ext}`);
  }

  const bNodes = before.nodes || [];
  const aNodes = after.nodes || [];
  const bMeshes = before.meshes || [];
  const aMeshes = after.meshes || [];
  const bMats = before.materials || [];
  const aMats = after.materials || [];
  const bImages = before.images || [];
  const aImages = after.images || [];

  if ((before.scene ?? 0) !== (after.scene ?? 0)) errors.push('默认 scene 变化');
  if (stableJson(before.scenes || []) !== stableJson(after.scenes || [])) errors.push('scenes 变化');
  if (bNodes.length !== aNodes.length) errors.push(`nodeCount 变化: ${bNodes.length} -> ${aNodes.length}`);
  else {
    const bNames = bNodes.map((n) => n.name ?? null);
    const aNames = aNodes.map((n) => n.name ?? null);
    if (stableJson(bNames) !== stableJson(aNames)) errors.push('nodeNames 顺序或名称变化');
    for (let i = 0; i < bNodes.length; i++) {
      const bn = bNodes[i];
      const an = aNodes[i];
      if (stableJson(bn.children || []) !== stableJson(an.children || [])) {
        errors.push(`node[${i}](${bn.name || ''}) children 变化`);
      }
      if ((bn.mesh ?? null) !== (an.mesh ?? null)) {
        errors.push(`node[${i}](${bn.name || ''}) mesh 绑定变化: ${bn.mesh ?? null} -> ${an.mesh ?? null}`);
      }
      if ((bn.skin ?? null) !== (an.skin ?? null)) {
        errors.push(`node[${i}](${bn.name || ''}) skin 变化`);
      }
      if (stableJson(bn.weights ?? null) !== stableJson(an.weights ?? null)) {
        errors.push(`node[${i}](${bn.name || ''}) weights 变化`);
      }
      if (!matricesApproxEqual(nodeLocalMatrix(bn), nodeLocalMatrix(an))) {
        errors.push(`node[${i}](${bn.name || ''}) 变换矩阵变化`);
      }
    }
  }

  if (bMeshes.length !== aMeshes.length) errors.push(`meshCount 变化: ${bMeshes.length} -> ${aMeshes.length}`);
  else {
    let bTris = 0;
    let aTris = 0;
    let bVerts = 0;
    let aVerts = 0;
    let bPrims = 0;
    let aPrims = 0;
    for (let mi = 0; mi < bMeshes.length; mi++) {
      const bPrimsArr = bMeshes[mi].primitives || [];
      const aPrimsArr = aMeshes[mi].primitives || [];
      if (bPrimsArr.length !== aPrimsArr.length) {
        errors.push(`mesh[${mi}] primitiveCount 变化`);
        continue;
      }
      for (let pi = 0; pi < bPrimsArr.length; pi++) {
        const bp = bPrimsArr[pi];
        const ap = aPrimsArr[pi];
        bPrims++;
        aPrims++;
        const bMode = bp.mode ?? 4;
        const aMode = ap.mode ?? 4;
        const bPos = accessorProfile(before, bp.attributes?.POSITION);
        const aPos = accessorProfile(after, ap.attributes?.POSITION);
        const bIdx = accessorProfile(before, bp.indices);
        const aIdx = accessorProfile(after, ap.indices);
        const bV = bPos?.count ?? 0;
        const aV = aPos?.count ?? 0;
        const bI = bIdx ? bIdx.count : bV;
        const aI = aIdx ? aIdx.count : aV;
        const bT = bMode === 4 ? bI / 3 : (bMode === 5 || bMode === 6 ? Math.max(0, bI - 2) : 0);
        const aT = aMode === 4 ? aI / 3 : (aMode === 5 || aMode === 6 ? Math.max(0, aI - 2) : 0);
        bTris += bT;
        aTris += aT;
        bVerts += bV;
        aVerts += aV;
        const bKeys = Object.keys(bp.attributes || {}).sort();
        const aKeys = Object.keys(ap.attributes || {}).sort();
        const metaOk =
          bMode === aMode &&
          (bp.material ?? null) === (ap.material ?? null) &&
          (bp.indices !== undefined) === (ap.indices !== undefined) &&
          (bp.targets || []).length === (ap.targets || []).length &&
          stableJson(bKeys) === stableJson(aKeys) &&
          stableJson(bIdx) === stableJson(aIdx) &&
          bKeys.every((k) => stableJson(accessorProfile(before, bp.attributes?.[k])) === stableJson(accessorProfile(after, ap.attributes?.[k])));
        if (!metaOk) errors.push(`mesh[${mi}].primitive[${pi}] 属性/索引/材质配置变化`);
        if (Math.abs(bT - aT) > 1e-6) errors.push(`mesh[${mi}].primitive[${pi}] 三角面数变化`);
      }
    }
    if (bVerts !== aVerts) errors.push(`vertexCount 变化: ${bVerts} -> ${aVerts}`);
    if (Math.abs(bTris - aTris) > 1e-6) errors.push(`triangleCount 变化: ${bTris} -> ${aTris}`);
    if (bPrims !== aPrims) errors.push(`primitiveCount 变化: ${bPrims} -> ${aPrims}`);
  }

  if (bMats.length !== aMats.length) errors.push(`materialCount 变化: ${bMats.length} -> ${aMats.length}`);
  else {
    for (let i = 0; i < bMats.length; i++) {
      const bm = materialSemantic(before, bMats[i]);
      const am = materialSemantic(after, aMats[i]);
      if (bm.name !== am.name) errors.push(`material[${i}] 名称变化: ${bm.name} -> ${am.name}`);
      const { name: _bn, ...bRest } = bm;
      const { name: _an, ...aRest } = am;
      if (stableJson(bRest) !== stableJson(aRest)) errors.push(`material[${i}](${bm.name || ''}) 语义/槽位变化`);
    }
  }

  if (bImages.length !== aImages.length) errors.push(`imageCount 变化: ${bImages.length} -> ${aImages.length}`);
  else {
    for (let i = 0; i < bImages.length; i++) {
      const bn = bImages[i].name ?? null;
      const an = aImages[i].name ?? null;
      if (bn !== an) errors.push(`image[${i}] 名称/顺序变化: ${bn} -> ${an}`);
      const bmime = bImages[i].mimeType ?? null;
      const amime = aImages[i].mimeType ?? null;
      const okMime = bmime === amime || (bmime === 'image/png' && amime === 'image/webp');
      if (!okMime) errors.push(`image[${i}] mime 变化: ${bmime} -> ${amime}`);
    }
  }
  const afterTextures = after.textures || [];
  const dualAfter = afterTextures.filter(
    (t) => t.source !== undefined && t.extensions?.EXT_texture_webp?.source !== undefined
  ).length;
  if (dualAfter > 0) errors.push(`出现 dual-source 纹理: ${dualAfter}`);

  if (stableJson(before.skins || []) !== stableJson(after.skins || [])) errors.push('skins 变化');
  const bAnim = (before.animations || []).map((a) => ({
    name: a.name ?? null,
    channels: (a.channels || []).map((c) => ({
      targetNode: c.target?.node ?? null,
      targetNodeName: c.target?.node !== undefined ? ((bNodes[c.target.node] || {}).name ?? null) : null,
      targetPath: c.target?.path ?? null,
      interpolation: a.samplers?.[c.sampler]?.interpolation ?? 'LINEAR',
    })),
  }));
  const aAnim = (after.animations || []).map((a) => ({
    name: a.name ?? null,
    channels: (a.channels || []).map((c) => ({
      targetNode: c.target?.node ?? null,
      targetNodeName: c.target?.node !== undefined ? ((aNodes[c.target.node] || {}).name ?? null) : null,
      targetPath: c.target?.path ?? null,
      interpolation: a.samplers?.[c.sampler]?.interpolation ?? 'LINEAR',
    })),
  }));
  if (stableJson(bAnim) !== stableJson(aAnim)) errors.push('animations 变化');

  return errors;
}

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
