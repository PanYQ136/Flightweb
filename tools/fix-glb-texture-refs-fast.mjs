/**
 * C1 加速版：并发修复涂装 GLB 越界材质纹理引用。
 * 与 fix-glb-texture-refs.mjs 同修复逻辑，但：
 *  1) 只处理校验日志坏清单里的文件（不扫全部 3404）；
 *  2) 并发度 8 异步读写（绕开单线程写盘延迟）；
 *  3) 每批处理完低频写日志；断点续跑（已修文件 findBadSlots=null 自动跳过）。
 * 用法：node tools/fix-glb-texture-refs-fast.mjs [CONCURRENCY]
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const MODELS = resolve(ROOT, 'public/models');
const LOG_PATH = resolve(ROOT, '_logs/glb-fix.json');
const VALIDATE_PATH = resolve(ROOT, '_logs/glb-validate.json');
const CONC = Math.max(1, Number(process.argv[2]) || 8);
const DEFAULT_METALLIC = 0.33;
const DEFAULT_ROUGHNESS = 0.2;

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
  return bad.length ? bad : null;
}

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
    if (changed && pbr.metallicFactor === undefined)
      pbr.metallicFactor = DEFAULT_METALLIC;
    if (changed && pbr.roughnessFactor === undefined)
      pbr.roughnessFactor = DEFAULT_ROUGHNESS;
  }
  return changed;
}

/**
 * 原地写：修复后 JSON 变短，用空格 padding 补到原 jsonLen，
 * 只覆盖文件 offset 20 起的一段，总长不变、BIN 不动。
 * 避免重写整个几 MB 的 GLB（安全层写盘慢），只写几 KB JSON。
 */
async function patchJsonInPlace(p, _buf, newJson, jsonLen) {
  let payload = Buffer.from(JSON.stringify(newJson), 'utf8');
  if (payload.length > jsonLen)
    throw new Error(`json grew ${payload.length}>${jsonLen}`);
  if (payload.length < jsonLen)
    payload = Buffer.concat([
      payload,
      Buffer.alloc(jsonLen - payload.length, 0x20),
    ]);
  const fh = await open(p, 'r+');
  try {
    await fh.write(payload, 0, payload.length, 20);
  } finally {
    await fh.close();
  }
}

// 坏清单：完全以最新校验日志为准（旧 fix 日志有断档，不可作过滤依据）。
// 幂等由 fixOne 内 findBadSlots 保证：已修文件会归 skippedHealthy，重复无害。
const validate = JSON.parse(readFileSync(VALIDATE_PATH, 'utf8'));
const allBadRels = [
  ...new Set((validate.bad || []).map((b) => b.rel).filter(Boolean)),
];

// START 游标：分批推进，每批独立进程跑完即释放资源（内存紧张时必须）。
const START = Math.max(0, Number(process.env.START) || 0);
const targets = allBadRels.slice(START);

const report = {
  generatedAt: new Date().toISOString(),
  strategy: `fast-conc-${CONC}-inplace`,
  start: START,
  scanned: 0,
  fixed: [],
  skippedHealthy: 0,
  errors: [],
};
const BATCH_LOG = START
  ? resolve(ROOT, `_logs/glb-fix-batch-${START}.json`)
  : LOG_PATH;
const flush = () => {
  try {
    writeFileSync(BATCH_LOG, JSON.stringify(report, null, 2));
  } catch {}
};

async function fixOne(rel) {
  const p = resolve(MODELS, rel);
  if (!existsSync(p)) return { rel, skip: 'missing' };
  let json, jsonLen;
  try {
    // 只读 header(20B) + JSON chunk（几 KB），不读几 MB 的 BIN。
    const fh = await open(p, 'r');
    try {
      const hdr = Buffer.alloc(20);
      await fh.read(hdr, 0, 20, 0);
      jsonLen = hdr.readUInt32LE(12);
      const jbuf = Buffer.alloc(jsonLen);
      await fh.read(jbuf, 0, jsonLen, 20);
      json = JSON.parse(jbuf.toString('utf8'));
    } finally {
      await fh.close();
    }
  } catch (e) {
    return { rel, error: String(e?.message || e).slice(0, 120) };
  }
  const bad = findBadSlots(json);
  if (!bad) return { rel, skip: 'healthy' };
  repairJson(json);
  if (findBadSlots(json)) return { rel, error: 'post-fix still bad' };
  try {
    await patchJsonInPlace(p, null, json, jsonLen);
    return { rel, fixed: bad.length };
  } catch (e) {
    return { rel, error: String(e?.message || e).slice(0, 120) };
  }
}

const t0 = Date.now();
let done = 0;
const LIMIT = Number(process.env.LIMIT) || targets.length;
for (let i = 0; i < Math.min(targets.length, LIMIT); i += CONC) {
  const batch = targets.slice(i, i + CONC);
  const results = await Promise.all(batch.map(fixOne));
  for (const r of results) {
    report.scanned++;
    if (r.fixed) {
      report.fixed.push({ rel: r.rel, badSlots: r.fixed });
    } else if (r.skip === 'healthy' || r.skip === 'missing') {
      report.skippedHealthy++;
    } else if (r.error) {
      report.errors.push({ rel: r.rel, error: r.error });
    }
  }
  done += batch.length;
  // 低频写日志：日志含上千 fixed 记录，每次全量序列化很慢。
  if (done % 200 < CONC || done >= Math.min(targets.length, LIMIT)) flush();
  if (done % (CONC * 20) === 0)
    console.log(
      `progress ${done}/${targets.length} fixed=${report.fixed.length} errors=${report.errors.length} ${((Date.now() - t0) / 1000).toFixed(0)}s`,
    );
}
flush();
console.log(
  JSON.stringify({
    total: targets.length,
    fixed: report.fixed.length,
    skippedHealthy: report.skippedHealthy,
    errors: report.errors.length,
    errorSample: report.errors.slice(0, 5),
    elapsedSec: (Date.now() - t0) / 1000,
  }),
);
process.exitCode = report.errors.length ? 1 : 0;
