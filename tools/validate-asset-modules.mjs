/**
 * 资产模块体检：分别校验「远景 far」与「近景 near（FSLTL）」两套资产，
 * 并强制边界——两套之间不允许任何引用交叉。
 *
 * 用法：
 *   node tools/validate-asset-modules.mjs            # 全量
 *   node tools/validate-asset-modules.mjs --near     # 只查近景
 *   node tools/validate-asset-modules.mjs --far      # 只查远景
 *   node tools/validate-asset-modules.mjs --json out.json
 *
 * 只读文件头与 JSON 块，不整文件加载；4711 个涂装也能在十几秒内跑完。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  FAR_MODULE,
  NEAR_ROOT,
} from '../src/layers/flights/assets/farAssets.js';
import {
  NEAR_MODULE,
  liveryPosesUrl,
  nearOfficialBaseUrl,
} from '../src/layers/flights/assets/nearAssets.js';
import { resolveFsltlBakedRoot } from '../server/fsltl-baked.mjs';
import FSLTL_TEXTURES from '../src/layers/flights/assets/fsltlTextures.json' with { type: 'json' };
import FSLTL_BAKED from '../src/layers/flights/assets/fsltlBakedLiveries.json' with { type: 'json' };
import OFFICIAL_BASE_TYPES from '../src/layers/flights/assets/fsltlOfficialBases.json' with { type: 'json' };
import SF34_CSL_LIVERIES from '../src/layers/flights/assets/sf34CslLiveries.json' with { type: 'json' };

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const BAKED_ROOT = resolveFsltlBakedRoot(ROOT);

const argv = process.argv.slice(2);
const onlyNear = argv.includes('--near');
const onlyFar = argv.includes('--far');
const jsonIdx = argv.indexOf('--json');
const jsonOut = jsonIdx >= 0 ? argv[jsonIdx + 1] : null;

/**
 * Resolve a runtime URL to the file the server would serve.
 *
 * `/models/fsltl/official/<TYPE>.glb` and `/models/fsltl/baked/<NAME>.glb`
 * do not exist under public/ in the current layout; server.mjs maps them to
 * `02-成品资产/out/fsltl-baked` (`FSLTL_<TYPE>.glb` for official bases).
 * The validator must follow the same fallback or it reports false 404s.
 */
function resolveAsset(url) {
  const clean = decodeURIComponent(String(url).split(/[?#]/)[0]);
  if (clean.startsWith(`${NEAR_ROOT}official/`)) {
    const name = clean.slice(`${NEAR_ROOT}official/`.length);
    const baked = path.join(BAKED_ROOT, `FSLTL_${name}`);
    if (fs.existsSync(baked)) return baked;
  }
  if (clean.startsWith(`${NEAR_ROOT}baked/`)) {
    const name = clean.slice(`${NEAR_ROOT}baked/`.length);
    const baked = path.join(BAKED_ROOT, name);
    if (fs.existsSync(baked)) return baked;
  }
  return path.join(PUBLIC, clean.replace(/^\//, ''));
}

const urlToFile = (url) => resolveAsset(url);

/** Resolve a URI referenced from inside a GLB, relative to the GLB URL. */
function resolveRelativeAsset(baseUrl, uri) {
  if (/^data:/i.test(uri)) return null;
  const base = new URL(baseUrl, 'http://local.invalid');
  return new URL(uri, base).pathname;
}

/** Read GLB header + JSON block; fail with a readable error. */
async function readGlb(url) {
  const file = urlToFile(url);
  if (!fs.existsSync(file)) throw new Error(`文件不存在: ${file}`);
  const fh = await fsp.open(file, 'r');
  try {
    const head = Buffer.alloc(12);
    await fh.read(head, 0, 12, 0);
    if (head.toString('ascii', 0, 4) !== 'glTF')
      throw new Error('魔数不是 glTF');
    const version = head.readUInt32LE(4);
    const declared = head.readUInt32LE(8);
    const { size } = await fh.stat();
    if (version !== 2) throw new Error(`glTF 版本 ${version}，期望 2`);
    if (declared !== size)
      throw new Error(`头部长度 ${declared} ≠ 文件 ${size}`);

    const chunkHead = Buffer.alloc(8);
    await fh.read(chunkHead, 0, 8, 12);
    const jsonLen = chunkHead.readUInt32LE(0);
    const jsonType = chunkHead.readUInt32LE(4);
    if (jsonType !== 0x4e4f534a) throw new Error('第一个块不是 JSON');
    const jsonBuf = Buffer.alloc(Math.min(jsonLen, 64 * 1024 * 1024));
    await fh.read(jsonBuf, 0, jsonBuf.length, 20);
    const gltf = JSON.parse(
      jsonBuf
        .toString('utf8')
        .replace(/\u0000+$/g, '')
        .trim(),
    );
    return { gltf, size };
  } finally {
    await fh.close();
  }
}

function inspectGlb(gltf, size, url) {
  const problems = [];
  let tris = 0;
  let prims = 0;
  let noNormal = 0;
  let noUv = 0;
  for (const mesh of gltf.meshes || []) {
    for (const prim of mesh.primitives || []) {
      prims++;
      const attrs = prim.attributes || {};
      if (attrs.POSITION === undefined) problems.push('图元缺 POSITION');
      if (attrs.NORMAL === undefined) noNormal++;
      if (attrs.TEXCOORD_0 === undefined) noUv++;
      const idx = prim.indices;
      if (idx !== undefined) {
        const acc = gltf.accessors?.[idx];
        if (!acc) problems.push('索引访问器缺失');
        else tris += acc.count / 3;
      } else {
        // 非索引图元（FSLTL 部分烘焙 GLB 就是这样）也必须计入三角面，
        // 否则会被误判成“没有三角面”。
        const pos = gltf.accessors?.[attrs.POSITION];
        if (pos?.count) tris += pos.count / 3;
      }
    }
  }
  if (!prims) problems.push('没有任何图元');
  if (!tris) problems.push('没有三角面');

  // FSLTL 真涂装（A388/SU95）故意把 2K 图集放在 GLB 外部；
  // 外链本身不是错误，真正要查的是链接目标在运行时能否取到。
  const externalImages = (gltf.images || []).filter(
    (im) => im.uri && !/^data:/i.test(im.uri),
  );
  for (const image of externalImages) {
    const resolved = resolveRelativeAsset(url, image.uri);
    if (!resolved) continue;
    if (!fs.existsSync(urlToFile(resolved))) {
      problems.push(`外链贴图缺失: ${image.uri} -> ${resolved}`);
    }
  }

  const externalBuffers = (gltf.buffers || []).filter(
    (b) => b.uri && !/^data:/i.test(b.uri),
  );
  for (const buffer of externalBuffers) {
    const resolved = resolveRelativeAsset(url, buffer.uri);
    if (!resolved) continue;
    if (!fs.existsSync(urlToFile(resolved))) {
      problems.push(`外链 buffer 缺失: ${buffer.uri} -> ${resolved}`);
    }
  }

  if (size < 1024) problems.push(`文件过小 ${size}B`);

  return {
    problems,
    prims,
    tris: Math.round(tris),
    noNormal,
    noUv,
    size,
    externalImages: externalImages.length,
    externalBuffers: externalBuffers.length,
  };
}

async function pool(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = new Array(Math.min(limit, items.length || 1))
    .fill(0)
    .map(async () => {
      for (;;) {
        const i = cursor++;
        if (i >= items.length) return;
        results[i] = await worker(items[i], i);
      }
    });
  await Promise.all(runners);
  return results;
}

async function checkOne(url) {
  try {
    const { gltf, size } = await readGlb(url);
    const info = inspectGlb(gltf, size, url);
    return { url, ok: info.problems.length === 0, ...info };
  } catch (err) {
    return {
      url,
      ok: false,
      problems: [String(err.message || err)],
      prims: 0,
      tris: 0,
      size: 0,
    };
  }
}

// ---------- 远景 ----------
async function scanFar() {
  const urls = [];
  for (const [family, asset] of Object.entries(FAR_MODULE.models)) {
    if (!asset?.url) continue;
    urls.push(asset.url);
  }
  for (const [family, list] of Object.entries(FAR_MODULE.liveries)) {
    for (const airline of list)
      urls.push(`/models/liveries/${family}/${airline}.glb`);
  }
  const boundary = urls.filter((u) => u.startsWith(NEAR_ROOT));
  const unique = [...new Set(urls)];
  const results = await pool(unique, 24, checkOne);
  const failed = results.filter((r) => !r.ok);
  return {
    id: 'far',
    name: '远景模块（自有轻量机模 + 自有涂装）',
    roots: FAR_MODULE.roots,
    counts: {
      families: Object.keys(FAR_MODULE.models).length,
      files: unique.length,
      failed: failed.length,
    },
    boundaryViolations: boundary,
    failures: failed.slice(0, 8),
    totalTris: results.reduce((s, r) => s + r.tris, 0),
  };
}

// ---------- 近景 ----------
async function scanNear() {
  const urls = [];
  const auxFiles = [];
  for (const type of Object.values(NEAR_MODULE.types)) {
    if (type.base) urls.push(type.base);
    if (type.anim) urls.push(type.anim);
    if (type.poses) auxFiles.push(type.poses);
    // 着色器机型：wide/line 两套版式都要纳入引用统计，否则体检会把它们误报成"未被引用"。
    for (const v of Object.values(type.variants || {})) urls.push(v);
    for (const livery of Object.values(type.liveries || {})) {
      urls.push(livery);
      const poses = liveryPosesUrl(livery);
      if (poses) auxFiles.push(poses);
    }
  }
  // 63 个官方底模（server 回源到 02-成品资产/out/fsltl-baked/FSLTL_<TYPE>.glb）
  for (const code of OFFICIAL_BASE_TYPES) {
    const url = nearOfficialBaseUrl(code.toLowerCase());
    if (url) urls.push(url);
  }
  // SF34/SF34F 的 CSL 备用整机：运行时代码按航司拼 URL，校验清单也必须
  // 覆盖整目录，否则这 148 个真实引用会被误报成孤儿。
  for (const code of SF34_CSL_LIVERIES) {
    urls.push(`${NEAR_ROOT}sf34/csl/${code}.glb`);
  }
  urls.push(`${NEAR_ROOT}sf34/csl/_generic.glb`);
  // 全部已烘整机涂装；避免只验证模块里静态列出的少量清单。
  for (const [type, list] of Object.entries(FSLTL_BAKED)) {
    for (const code of list) urls.push(`${NEAR_ROOT}baked/${type}_${code}.glb`);
  }
  const allowed = (u) => u.startsWith(NEAR_ROOT);
  const boundary = urls.filter((u) => !allowed(u));
  const results = await pool(urls, 8, checkOne);
  const failed = results.filter((r) => !r.ok);

  // 运行时按需 fetch 的索引/灯光数据，不是静态 import，但属于有效引用。
  auxFiles.push(
    `${NEAR_ROOT}aircraft-lights.json`,
    `${NEAR_ROOT}reg-index.json`,
    `${NEAR_ROOT}flap-hinges.json`,
  );

  // 反向边界：public/models/fsltl 下是否有未被近景模块引用的孤儿文件。
  // tex/ 是正确的运行时图集，按构建期清单计入引用，不能当孤儿。
  const nearDir = path.join(PUBLIC, 'models', 'fsltl');
  const referenced = new Set(
    [
      ...urls,
      ...auxFiles,
      ...FSLTL_TEXTURES.map((name) => `${NEAR_ROOT}tex/${name}`),
    ].map((u) => path.resolve(urlToFile(u))),
  );
  const orphans = [];
  // 官方底模在 public 里是 baked 缺失时的回退副本；只要 baked 同名的
  // `FSLTL_<TYPE>.glb` 存在，它就不是孤儿，运行时优先取 baked。
  const shadowedByBaked = (full) => {
    const rel = path.relative(PUBLIC, full).replace(/\\/g, '/');
    if (!rel.startsWith('models/fsltl/official/')) return false;
    return fs.existsSync(path.join(BAKED_ROOT, `FSLTL_${path.basename(rel)}`));
  };
  const walk = async (dir) => {
    let entries = [];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== '_base') await walk(full);
      } else if (
        !referenced.has(path.resolve(full)) &&
        !e.name.endsWith('.md') &&
        !shadowedByBaked(full)
      )
        orphans.push(path.relative(PUBLIC, full).replace(/\\/g, '/'));
    }
  };
  await walk(nearDir);

  return {
    id: 'near',
    name: '近景模块（FSLTL 机模 + FSLTL-Liveries 涂装）',
    roots: [NEAR_ROOT],
    counts: {
      types: Object.keys(NEAR_MODULE.types).length,
      officialBases: OFFICIAL_BASE_TYPES.length,
      bakedLiveries: Object.values(FSLTL_BAKED).reduce(
        (n, list) => n + list.length,
        0,
      ),
      files: urls.length,
      failed: failed.length,
    },
    boundaryViolations: boundary,
    orphanFiles: orphans,
    failures: failed,
    totalTris: results.reduce((s, r) => s + r.tris, 0),
  };
}

function printModule(m) {
  console.log(`\n=== ${m.name} ===`);
  console.log(`物理根：${m.roots.join(' , ')}`);
  console.log(
    `资产：${JSON.stringify(m.counts)}  三角面合计 ${m.totalTris.toLocaleString()}`,
  );
  if (m.boundaryViolations?.length) {
    console.log(
      `❌ 越界引用 ${m.boundaryViolations.length} 个：${m.boundaryViolations.slice(0, 5).join(', ')}`,
    );
  } else {
    console.log('✅ 边界干净：没有引用另一套模块的资产');
  }
  if (m.orphanFiles?.length) {
    console.log(
      `⚠️ 未被引用的 FSLTL 文件 ${m.orphanFiles.length} 个：${m.orphanFiles.slice(0, 5).join(', ')}`,
    );
  }
  if (m.failures?.length) {
    for (const f of m.failures)
      console.log(`❌ ${f.url} → ${f.problems.join('; ')}`);
  } else {
    console.log('✅ 全部资产通过结构校验');
  }
}

const modules = [];
if (!onlyNear) modules.push(await scanFar());
if (!onlyFar) modules.push(await scanNear());

for (const m of modules) printModule(m);

const bad = modules.some(
  (m) => m.boundaryViolations?.length || m.failures?.length,
);
console.log(`\n总体：${bad ? '❌ 存在问题' : '✅ 两套模块各自完整、边界清晰'}`);

if (jsonOut) {
  fs.writeFileSync(
    jsonOut,
    JSON.stringify({ at: new Date().toISOString(), modules }, null, 2),
    'utf8',
  );
  console.log(`报告：${jsonOut}`);
}
process.exit(bad ? 1 : 0);
