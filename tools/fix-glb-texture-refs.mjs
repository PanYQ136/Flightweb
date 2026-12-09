/**
 * C1：修复涂装 GLB 的越界材质纹理引用（原地重写 JSON chunk，BIN 不动）。
 *
 * 根因（2026-11-22 取证）：早期生成器只烘了 baseColor 单 atlas，但材质残留
 * metallicRoughness/normal/emissive 槽引用越界索引（如 c172 家族 mr=index 1/3、
 * CSL 家族 emissive=index 1，textures 数组仅 1 项）。Cesium 加载时在
 * getImageIdFromTexture 抛 "Cannot read properties of undefined (reading
 * 'extensions')" → 该 GLB 永远加载失败 → 3D 选中降级底漆（蓝模）/ 证件照渲染失败。
 * 受影响：15 个 CSL 家族（1890 涂装 + 15 底模）与 c172 家族（125 涂装），共 2015 个。
 *
 * 修复策略：删除越界槽（KTX2/basis 扩展纹理的 source 缺省视为合法，不动），
 * 与健康家族（a320：仅 baseColor + 标量 metallicFactor/roughnessFactor）形态一致；
 * 因删槽而缺失 factor 时补机身涂料默认值（metallic 0.33 / roughness 0.2）。
 *
 * 用法：node tools/fix-glb-texture-refs.mjs [--dry-run] [--family=c172]
 * 产物：--dry-run 时 stdout 报告；否则原地重写 + _logs/glb-fix.json。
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
const famArg = process.argv.find((a) => a.startsWith('--family='));
const FAMILY = famArg ? famArg.slice('--family='.length) : null;

const DEFAULT_METALLIC = 0.33;
const DEFAULT_ROUGHNESS = 0.2;

/** 返回 {bad: [槽名...], texCount} 或 null（无需修）。 */
function findBadSlots(json) {
  const texCount = (json.textures || []).length;
  const bad = [];
  for (const mat of json.materials || []) {
    const pbr = mat.pbrMetallicRoughness || {};
    const slots = [
      ['metallicRoughnessTexture', pbr],
      ['normalTexture', mat],
      ['occlusionTexture', mat],
      ['emissiveTexture', mat],
      ['baseColorTexture', pbr],
    ];
    for (const [slot, holder] of slots) {
      const t = holder?.[slot];
      if (!t) continue;
      if (typeof t.index !== 'number' || t.index >= texCount || t.index < 0)
        bad.push({ mat: mat.name || '?', slot, index: t.index });
    }
  }
  return bad.length ? { bad, texCount } : null;
}

/** 删除越界槽并补 factor；返回是否改动。 */
function repairJson(json) {
  const texCount = (json.textures || []).length;
  let changed = false;
  for (const mat of json.materials || []) {
    if (!mat.pbrMetallicRoughness) continue;
    const pbr = mat.pbrMetallicRoughness;
    for (const slot of ['metallicRoughnessTexture']) {
      const t = pbr[slot];
      if (
        t &&
        (typeof t.index !== 'number' || t.index >= texCount || t.index < 0)
      ) {
        delete pbr[slot];
        changed = true;
      }
    }
    for (const slot of [
      'normalTexture',
      'occlusionTexture',
      'emissiveTexture',
    ]) {
      const t = mat[slot];
      if (
        t &&
        (typeof t.index !== 'number' || t.index >= texCount || t.index < 0)
      ) {
        delete mat[slot];
        changed = true;
      }
    }
    // 删掉 metallicRoughness 纹理后 factor 必须显式给出，否则默认 metallic=1
    // 会把机身渲成镜面黑。对齐健康家族（a320）的机身涂料质感。
    if (changed && pbr.metallicFactor === undefined)
      pbr.metallicFactor = DEFAULT_METALLIC;
    if (changed && pbr.roughnessFactor === undefined)
      pbr.roughnessFactor = DEFAULT_ROUGHNESS;
  }
  return changed;
}

/** 重写 GLB：只替换 JSON chunk（4 字节空格对齐），BIN chunk 原样保留。 */
function rewriteGlb(buf, newJson) {
  const jsonLen = buf.readUInt32LE(12);
  const binHeader = 20 + jsonLen;
  const binLen = buf.readUInt32LE(binHeader);
  const binType = buf.readUInt32LE(binHeader + 4);
  const binData = buf.slice(binHeader + 8, binHeader + 8 + binLen);
  let payload = Buffer.from(JSON.stringify(newJson), 'utf8');
  const pad = (4 - (payload.length % 4)) % 4;
  if (pad) payload = Buffer.concat([payload, Buffer.alloc(pad, 0x20)]);
  const total = 12 + 8 + payload.length + 8 + binLen;
  const out = Buffer.alloc(total);
  out.writeUInt32LE(0x46546c67, 0); // glTF magic
  out.writeUInt32LE(2, 4);
  // Khronos GLB: length is the entire file length, including the 12-byte header.
  out.writeUInt32LE(total, 8);
  out.writeUInt32LE(payload.length, 12);
  out.writeUInt32LE(0x4e4f534a, 16); // JSON
  payload.copy(out, 20);
  const bh = 20 + payload.length;
  out.writeUInt32LE(binLen, bh);
  out.writeUInt32LE(binType, bh + 4);
  binData.copy(out, bh + 8);
  return out;
}

function* walkGlbs(dir) {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* walkGlbs(p);
    else if (name.endsWith('.glb')) yield p;
  }
}

const LOG_PATH = resolve(ROOT, '_logs/glb-fix.json');
// 断点续跑：合并既有 fixed 记录（按 rel 去重），避免重复修复后的统计丢失。
const seenFixed = new Set();
let priorFixed = [];
try {
  const prior = JSON.parse(readFileSync(LOG_PATH, 'utf8'));
  if (Array.isArray(prior.fixed)) priorFixed = prior.fixed;
  for (const f of priorFixed) if (f?.rel) seenFixed.add(f.rel);
} catch {}
const report = {
  generatedAt: new Date().toISOString(),
  dryRun: DRY,
  scanned: 0,
  fixed: priorFixed.slice(),
  skipped: [],
  errors: [],
};
let sinceFlush = 0;
const flushLog = (force = false) => {
  if (!force && ++sinceFlush < 100) return;
  sinceFlush = 0;
  try {
    writeFileSync(LOG_PATH, JSON.stringify(report, null, 2));
  } catch {}
};
for (const path of walkGlbs(MODELS)) {
  const rel = path.slice(MODELS.length + 1).replace(/\\/g, '/');
  if (FAMILY && !rel.includes(`/${FAMILY}`) && !rel.startsWith(`${FAMILY}`))
    continue;
  report.scanned++;
  let json;
  try {
    const buf = readFileSync(path);
    const jsonLen = buf.readUInt32LE(12);
    json = JSON.parse(buf.slice(20, 20 + jsonLen).toString('utf8'));
  } catch (e) {
    report.errors.push({ rel, error: String(e?.message || e).slice(0, 100) });
    continue;
  }
  const bad = findBadSlots(json);
  if (!bad) continue;
  if (DRY) {
    report.skipped.push({
      rel,
      badSlots: bad.bad.slice(0, 6),
      texCount: bad.texCount,
    });
    continue;
  }
  try {
    const buf = readFileSync(path);
    repairJson(json);
    const out = rewriteGlb(buf, json);
    // 写回前自检：新 JSON 不得再有越界引用。
    const after = findBadSlots(json);
    if (after) {
      report.errors.push({
        rel,
        error: 'post-fix still has bad slots',
        badSlots: after.bad.slice(0, 4),
      });
      continue;
    }
    writeFileSync(path, out);
    report.fixed.push({ rel, badSlots: bad.bad.length });
    flushLog();
  } catch (e) {
    report.errors.push({ rel, error: String(e?.message || e).slice(0, 140) });
  }
}
writeFileSync(
  resolve(ROOT, '_logs/glb-fix.json'),
  JSON.stringify(report, null, 2),
);
console.log(
  JSON.stringify({
    scanned: report.scanned,
    fixed: report.fixed.length,
    dryRunSkipped: report.skipped.length,
    errors: report.errors.length,
    errorSample: report.errors.slice(0, 4),
  }),
);
process.exitCode = report.errors.length ? 1 : 0;
