/**
 * 统一修复 GLB 的规范性问题：
 *  1) GLB header length 必须等于整个文件长度（含 12 字节头）；
 *  2) 删除所有越界材质纹理引用（含 KHR_materials_* 扩展，不再只枚举固定槽）；
 *  3) 清理没有 WebP 实际纹理却声明 EXT_texture_webp 的扩展；
 *  4) 可选 --strip-animations：删除应用不使用的动画，消除 animation accessor byteStride 错误。
 *
 * 用法：
 *   node tools/fix-glb-standard.mjs --dry-run
 *   node tools/fix-glb-standard.mjs
 *   node tools/fix-glb-standard.mjs --family=c172
 *   node tools/fix-glb-standard.mjs --strip-animations
 */
import {
  readFileSync,
  writeFileSync,
  readdirSync,
  statSync,
  existsSync,
} from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const MODELS = resolve(ROOT, 'public/models');
const DRY = process.argv.includes('--dry-run');
const STRIP_ANIMATIONS = process.argv.includes('--strip-animations');
const famArg = process.argv.find((a) => a.startsWith('--family='));
const FAMILY = famArg ? famArg.slice('--family='.length) : null;
const LOG_PATH = resolve(ROOT, '_logs/glb-standard-fix.json');

const MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;
const DEFAULT_METALLIC = 0.33;
const DEFAULT_ROUGHNESS = 0.2;

function readGlb(path) {
  const buf = readFileSync(path);
  if (buf.readUInt32LE(0) !== MAGIC) throw new Error('not glTF GLB');
  if (buf.readUInt32LE(4) !== 2) throw new Error('not glTF 2.0');
  const declared = buf.readUInt32LE(8);
  let off = 12;
  let json = null;
  let bin = null;
  let jsonChunkLen = 0;
  let chunkBad = false;
  const chunks = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32LE(off);
    const type = buf.readUInt32LE(off + 4);
    const end = off + 8 + len;
    chunks.push({ type, len });
    if (end > buf.length || end > declared) chunkBad = true;
    if (type === CHUNK_JSON && json === null) {
      jsonChunkLen = len;
      json = JSON.parse(buf.subarray(off + 8, end).toString('utf8'));
    } else if (type === CHUNK_BIN && bin === null) {
      bin = Buffer.from(buf.subarray(off + 8, end));
    }
    off = end;
  }
  if (!json) throw new Error('missing JSON chunk');
  if (off !== buf.length || declared !== buf.length) chunkBad = true;
  return { json, bin, declared, actual: buf.length, chunkBad, jsonChunkLen, chunks };
}

function packGlb(json, bin) {
  let jsonBuf = Buffer.from(JSON.stringify(json), 'utf8');
  const jpad = (4 - (jsonBuf.length % 4)) % 4;
  if (jpad) jsonBuf = Buffer.concat([jsonBuf, Buffer.alloc(jpad, 0x20)]);
  const binBuf = bin ? Buffer.concat([bin, Buffer.alloc((4 - (bin.length % 4)) % 4, 0)]) : null;
  const total = 12 + 8 + jsonBuf.length + (binBuf ? 8 + binBuf.length : 0);
  const header = Buffer.alloc(12);
  header.writeUInt32LE(MAGIC, 0);
  header.writeUInt32LE(2, 4);
  // Khronos GLB: length is the entire file, including this 12-byte header.
  header.writeUInt32LE(total, 8);
  const jh = Buffer.alloc(8);
  jh.writeUInt32LE(jsonBuf.length, 0);
  jh.writeUInt32LE(CHUNK_JSON, 4);
  let out = Buffer.concat([header, jh, jsonBuf]);
  if (binBuf) {
    const bh = Buffer.alloc(8);
    bh.writeUInt32LE(binBuf.length, 0);
    bh.writeUInt32LE(CHUNK_BIN, 4);
    out = Buffer.concat([out, bh, binBuf]);
  }
  return out;
}

function isWebpImage(img) {
  if (!img) return false;
  return /webp/i.test(img.mimeType || '') || /\.webp$/i.test(img.uri || '');
}

function stripInvalidTextureRefs(json) {
  const texCount = (json.textures || []).length;
  let removed = 0;
  let removedMR = 0;
  function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    for (const [key, val] of Object.entries(node)) {
      if (/Texture$/.test(key) && val && typeof val === 'object' && !Array.isArray(val) && 'index' in val) {
        if (!Number.isInteger(val.index) || val.index < 0 || val.index >= texCount) {
          delete node[key];
          removed++;
          if (key === 'metallicRoughnessTexture') removedMR++;
          continue;
        }
      }
      walk(val);
    }
    if (node.extensions && Object.keys(node.extensions).length === 0) delete node.extensions;
  }
  for (const mat of json.materials || []) walk(mat);
  if (removedMR) {
    for (const mat of json.materials || []) {
      const pbr = mat.pbrMetallicRoughness;
      if (!pbr) continue;
      if (pbr.metallicFactor === undefined) pbr.metallicFactor = DEFAULT_METALLIC;
      if (pbr.roughnessFactor === undefined) pbr.roughnessFactor = DEFAULT_ROUGHNESS;
    }
  }
  return removed;
}

function fixWebpExtension(json) {
  const ext = 'EXT_texture_webp';
  const used = json.extensionsUsed || [];
  const required = json.extensionsRequired || [];
  let removed = 0;
  // First strip texture-level uses that point at non-WebP images.
  function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (node.extensions && node.extensions[ext]) {
      const source = node.extensions[ext]?.source;
      if (!isWebpImage((json.images || [])[source])) {
        delete node.extensions[ext];
        removed++;
        if (Object.keys(node.extensions).length === 0) delete node.extensions;
      }
    }
    for (const val of Object.values(node)) walk(val);
  }
  walk(json);
  let stillUsed = false;
  function findUse(node) {
    if (!node || stillUsed || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) findUse(item);
      return;
    }
    if (node.extensions && node.extensions[ext]) stillUsed = true;
    for (const val of Object.values(node)) findUse(val);
  }
  findUse(json.textures || []);
  const removeDeclaration = !stillUsed && (used.includes(ext) || required.includes(ext));
  if (removeDeclaration) {
    json.extensionsUsed = used.filter((e) => e !== ext);
    json.extensionsRequired = required.filter((e) => e !== ext);
    if (json.extensionsUsed.length === 0) delete json.extensionsUsed;
    if (json.extensionsRequired.length === 0) delete json.extensionsRequired;
    removed++;
  }
  return removed;
}

function stripAnimations(json) {
  if (!Array.isArray(json.animations) || json.animations.length === 0) return 0;
  const n = json.animations.length;
  delete json.animations;
  return n;
}

function* walkGlbs(dir) {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* walkGlbs(p);
    else if (name.toLowerCase().endsWith('.glb')) yield p;
  }
}

const report = {
  generatedAt: new Date().toISOString(),
  dryRun: DRY,
  stripAnimations: STRIP_ANIMATIONS,
  scanned: 0,
  changed: [],
  skipped: 0,
  errors: [],
  totals: { header: 0, textureRefs: 0, webp: 0, animations: 0 },
};

for (const path of walkGlbs(MODELS)) {
  const rel = path.slice(MODELS.length + 1).replace(/\\/g, '/');
  if (FAMILY && !rel.includes(`/${FAMILY}`) && !rel.startsWith(`${FAMILY}`)) continue;
  report.scanned++;
  try {
    const { json, bin, declared, actual, chunkBad } = readGlb(path);
    const textureRefs = stripInvalidTextureRefs(json);
    const webp = fixWebpExtension(json);
    const animations = STRIP_ANIMATIONS ? stripAnimations(json) : 0;
    const headerBad = declared !== actual || chunkBad;
    if (!textureRefs && !webp && !animations && !headerBad) {
      report.skipped++;
      continue;
    }
    if (headerBad) report.totals.header++;
    if (textureRefs) report.totals.textureRefs += textureRefs;
    if (webp) report.totals.webp++;
    if (animations) report.totals.animations += animations;
    report.changed.push({ rel, headerBad, textureRefs, webp, animations, oldBytes: actual });
    if (!DRY) {
      const out = packGlb(json, bin);
      writeFileSync(path, out);
    }
  } catch (e) {
    report.errors.push({ rel, error: String(e?.message || e).slice(0, 160) });
  }
  if (report.scanned % 500 === 0) {
    console.log(`progress ${report.scanned} changed=${report.changed.length} errors=${report.errors.length}`);
  }
}

try {
  writeFileSync(LOG_PATH, JSON.stringify(report, null, 2));
} catch {}
console.log(JSON.stringify({
  scanned: report.scanned,
  changed: report.changed.length,
  skipped: report.skipped,
  errors: report.errors.length,
  totals: report.totals,
  errorSample: report.errors.slice(0, 5),
  dryRun: DRY,
}));
process.exitCode = report.errors.length ? 1 : 0;
