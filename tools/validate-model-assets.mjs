#!/usr/bin/env node
/**
 * Validate every far-model GLB referenced by data/model-assets.json.
 *
 * `build-model-assets.mjs --check` only proves the generated JS table is in
 * sync with the JSON registry. This gate closes the next gap: every URL must
 * resolve to a readable, self-contained GLB with real geometry and a finite
 * bounding box, so a registry entry cannot silently point at a missing or
 * truncated asset.
 *
 *   node tools/validate-model-assets.mjs
 *   node tools/validate-model-assets.mjs --json report.json
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const PUBLIC = path.join(ROOT, 'public');
const REGISTRY = path.join(ROOT, 'data', 'model-assets.json');
const jsonIdx = process.argv.indexOf('--json');
const jsonOut = jsonIdx >= 0 ? process.argv[jsonIdx + 1] : null;

function readGlb(file) {
  const buf = fs.readFileSync(file);
  if (buf.length < 20) throw new Error(`文件过小 ${buf.length}B`);
  if (buf.toString('ascii', 0, 4) !== 'glTF') throw new Error('魔数不是 glTF');
  const version = buf.readUInt32LE(4);
  const declared = buf.readUInt32LE(8);
  if (version !== 2) throw new Error(`glTF 版本 ${version}，期望 2`);
  if (declared !== buf.length)
    throw new Error(`头部长度 ${declared} ≠ 文件 ${buf.length}`);
  const jsonLen = buf.readUInt32LE(12);
  const jsonType = buf.readUInt32LE(16);
  if (jsonType !== 0x4e4f534a) throw new Error('第一个块不是 JSON');
  const gltf = JSON.parse(
    buf
      .toString('utf8', 20, 20 + jsonLen)
      .replace(/\u0000+$/g, '')
      .trim(),
  );
  return { gltf, size: buf.length };
}

function inspect(url, model) {
  const problems = [];
  const file = path.join(PUBLIC, decodeURIComponent(url.replace(/^\//, '')));
  if (!fs.existsSync(file))
    return { url, ok: false, problems: ['文件不存在'], file };

  let gltf;
  let size;
  try {
    ({ gltf, size } = readGlb(file));
  } catch (error) {
    return { url, ok: false, problems: [String(error.message || error)], file };
  }

  const mins = [Infinity, Infinity, Infinity];
  const maxs = [-Infinity, -Infinity, -Infinity];
  let prims = 0;
  let tris = 0;
  let noNormal = 0;
  let noUv = 0;

  for (const mesh of gltf.meshes || []) {
    for (const prim of mesh.primitives || []) {
      prims++;
      const attrs = prim.attributes || {};
      const pos = gltf.accessors?.[attrs.POSITION];
      if (!pos) {
        problems.push('图元缺 POSITION 访问器');
        continue;
      }
      if (Array.isArray(pos.min) && Array.isArray(pos.max)) {
        for (let i = 0; i < 3; i++) {
          mins[i] = Math.min(mins[i], pos.min[i]);
          maxs[i] = Math.max(maxs[i], pos.max[i]);
        }
      } else {
        problems.push('POSITION 缺 min/max');
      }
      const count =
        prim.indices !== undefined
          ? gltf.accessors?.[prim.indices]?.count
          : pos.count;
      if (count) tris += count / 3;
      if (attrs.NORMAL === undefined) noNormal++;
      if (attrs.TEXCOORD_0 === undefined) noUv++;
    }
  }

  if (!prims) problems.push('没有任何图元');
  if (!tris) problems.push('没有三角面');

  const dims = mins.map((v, i) => +(maxs[i] - v).toFixed(3));
  if (dims.some((v) => !Number.isFinite(v) || v <= 0))
    problems.push(`包围盒无效 ${JSON.stringify(dims)}`);
  if (dims[0] > 0 && dims[0] < 1) problems.push(`最长边过小 ${dims[0]}m`);

  // GLB 应自包含；外链只能指向同目录/子目录且必须真实存在。
  for (const [kind, list] of [
    ['贴图', gltf.images || []],
    ['buffer', gltf.buffers || []],
  ]) {
    for (const item of list) {
      if (!item.uri || /^data:/i.test(item.uri)) continue;
      const resolved = new URL(item.uri, `http://local.invalid${url}`).pathname;
      const target = path.join(
        PUBLIC,
        decodeURIComponent(resolved.replace(/^\//, '')),
      );
      if (!fs.existsSync(target))
        problems.push(`${kind}外链缺失 ${item.uri} -> ${resolved}`);
    }
  }

  if (model.radiusM > 0 && dims.some((v) => v > 0)) {
    const maxDim = Math.max(...dims);
    if (model.radiusM > maxDim * 2.5 || model.radiusM < maxDim * 0.2)
      problems.push(`radiusM ${model.radiusM} 与包围盒 ${maxDim}m 不相称`);
  }
  if (model.bellyM > 0 && dims.some((v) => v > 0)) {
    const maxDim = Math.max(...dims);
    if (model.bellyM > maxDim * 1.5)
      problems.push(`bellyM ${model.bellyM} 大于最长边 ${maxDim}m`);
  }

  return {
    url,
    ok: problems.length === 0,
    problems,
    file: path.relative(ROOT, file).replace(/\\/g, '/'),
    size,
    prims,
    tris: Math.round(tris),
    noNormal,
    noUv,
    dims,
  };
}

if (!fs.existsSync(path.join(PUBLIC, 'models'))) {
  if (process.env.FLIGHTWEB_REQUIRE_MODEL_ASSETS === '1') {
    console.error(
      '❌ public/models 缺失：FLIGHTWEB_REQUIRE_MODEL_ASSETS=1 要求本机具备受限模型资产',
    );
    process.exit(1);
  }
  console.log(
    '模型资产：public/models 不在源码仓库（受限模型不入库），跳过 GLB 头校验；' +
      '在本地资产机（D:\\FlightWeb）或资产包恢复后正常执行。',
  );
  process.exit(0);
}

const doc = JSON.parse(fs.readFileSync(REGISTRY, 'utf8'));
const rows = Object.entries(doc.models).map(([key, model]) => {
  const result = inspect(model.url, model);
  return { key, ...result };
});
const failed = rows.filter((row) => !row.ok);

for (const row of failed) {
  console.log(`❌ ${row.key} ${row.url} → ${row.problems.join('; ')}`);
}
console.log(
  `\n模型资产：${rows.length} 个，失败 ${failed.length} 个，` +
    `三角面合计 ${rows.reduce((sum, row) => sum + (row.tris || 0), 0).toLocaleString()}`,
);

if (jsonOut) {
  fs.writeFileSync(
    jsonOut,
    JSON.stringify({ at: new Date().toISOString(), models: rows }, null, 2),
    'utf8',
  );
  console.log(`报告：${jsonOut}`);
}

process.exitCode = failed.length ? 1 : 0;
