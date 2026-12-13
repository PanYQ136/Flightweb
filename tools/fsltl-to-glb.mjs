#!/usr/bin/env node
/**
 * FSLTL (MSFS 2020/2024) glTF -> Cesium 可用 GLB 转换器
 *
 * 处理内容：
 *   1. 贴图路径解析（大小写不敏感 + texture.cfg 回退目录 + 多重扩展名候选 + 缺图兜底）
 *   2. DDS -> PNG（DirectXTex texconv，逐张转换，BC5 等特殊格式强制 RGBA 兜底）
 *   3. 法线图重建 B 通道并翻转 G（DirectX Y- -> OpenGL Y+）
 *   4. 输出贴图重编码（baseColor 走 JPEG 4:4:4，法线/ORM 走 PNG 或高质量 JPEG）
 *   5. 剥离 MSFT_texture_dds / ASOBO_* 扩展，把 DDS 槽位改回标准 source
 *   6. gltf-transform：join（合批）→ simplify（可选减面）→ tangents → GLB 打包
 *   7. 体积超限时自动降贴图分辨率重试
 *
 * 用法：
 *   node tools/fsltl-to-glb.mjs --src <FSLTL 机型目录> --out <输出 glb> [选项]
 *
 * 选项：
 *   --variant GE|RR      发动机型号目录，默认 GE
 *   --lod LOD0|LOD2      细节层级，默认 LOD0
 *   --albedo <file>      baseColor 贴图（涂装，DDS/PNG/JPG 均可），不给则白色占位
 *   --max-mb 8           输出 GLB 体积上限
 *   --max-tex 4096       贴图最大边长
 *   --simplify 0.6       减面比例，0 表示不减面
 *   --drop-anims         删除动画（远景轻量档）
 *   --keep-nodes         gltfpack -kn 保留命名节点（运行时姿态驱动需要）
 *   --work <dir>         工作目录，默认系统临时目录
 *   --keep-work          保留工作目录
 *   --report <file>      输出 JSON 报告
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import sharp from 'sharp';

const TEXCONV = process.env.TEXCONV || 'D:\\App\\DirectXTex\\texconv.exe';
// 直接调用 CLI 的 JS 入口，绕开 .cmd + cmd.exe 的 GBK 编码问题（中文路径会乱码）
const GT_JS = process.env.GLTF_TRANSFORM_JS
  || 'D:\\Hermes\\npm-global\\node_modules\\@gltf-transform\\cli\\bin\\cli.js';
// gltfpack 是 meshoptimizer 官方打包器；它会把顶点缓冲重排成 Cesium 能吃的布局，
// 并且丢弃 TANGENT/UV1 等会触发 Cesium 1.138 片元着色器编译失败（v_normalEC 维度不匹配）的属性。
const GLTFPACK = process.env.GLTFPACK || 'D:\\App\\meshoptimizer\\gltfpack.exe';

const SLOT = {
  BASE: 'baseColor',
  MR: 'metallicRoughness',
  OCC: 'occlusion',
  NORMAL: 'normal',
  EMISSIVE: 'emissive',
  ORPHAN: 'orphan',
};

function parseArgs(argv) {
  const out = {
    variant: 'GE', lod: 'LOD0', maxMb: 8, maxTex: 4096,
    simplify: 0.6, dropAnims: false, keepWork: false, yaw: 90, pack: true, invertMr: false, roughMin: 0.35, roughMax: 0.95, orm: 'none', keepNodes: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    switch (a) {
      case '--src': out.src = next(); break;
      case '--out': out.out = next(); break;
      case '--variant': out.variant = String(next()).toUpperCase(); break;
      case '--lod': out.lod = String(next()).toUpperCase(); break;
      case '--albedo': out.albedo = next(); break;
      case '--max-mb': out.maxMb = Number(next()); break;
      case '--max-tex': out.maxTex = Number(next()); break;
      case '--simplify': out.simplify = Number(next()); break;
      case '--drop-anims': out.dropAnims = true; break;
      case '--keep-nodes': out.keepNodes = true; break;
      case '--yaw': out.yaw = Number(next()); break;
      case '--no-pack': out.pack = false; break;
      case '--invert-mr': out.invertMr = true; break;
      case '--orm': out.orm = String(next()); break;
      case '--work': out.work = next(); break;
      case '--keep-work': out.keepWork = true; break;
      case '--report': out.report = next(); break;
      case '-h': case '--help':
        console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('*/')[0]);
        process.exit(0);
        break;
      default:
        throw new Error(`未知参数：${a}`);
    }
  }
  if (!out.src || !out.out) throw new Error('必须提供 --src 与 --out');
  return out;
}

const log = (...m) => console.log(...m);
const warn = (...m) => console.warn('[warn]', ...m);

/** 大小写不敏感索引：lower(name) -> 完整路径 */
function ciIndex(dir, into = new Map()) {
  if (!dir || !fs.existsSync(dir)) return into;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!e.isFile()) continue;
    const p = path.join(dir, e.name);
    if (!into.has(e.name.toLowerCase())) into.set(e.name.toLowerCase(), p);
  }
  return into;
}

/** 读取 MSFS texture.cfg 里声明的回退目录 */
function fallbackDirs(aircraftDir) {
  const cfg = path.join(aircraftDir, 'texture.cfg');
  const dirs = [];
  if (!fs.existsSync(cfg)) return dirs;
  for (const line of fs.readFileSync(cfg, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*fallback\.\d+\s*=\s*(.+)$/i);
    if (m) dirs.push(path.resolve(aircraftDir, m[1].trim()));
  }
  return dirs;
}

/** 给一个 uri 生成所有可能的磁盘文件名候选（小写） */
function candidates(uri, albedo) {
  const base = path.basename(String(uri).replace(/\\/g, '/'));
  const lower = base.toLowerCase();
  const list = [lower];
  // x.PNG.DDS -> x.dds / x.png
  const m = lower.match(/^(.+?)\.(png|jpg|jpeg|tga)\.(dds|png|jpg)$/);
  if (m) {
    list.push(`${m[1]}.${m[3]}`);
    list.push(`${m[1]}.${m[2]}`);
    list.push(`${m[1]}.dds`);
  }
  // x.png -> x.png.dds / x.dds
  list.push(`${lower}.dds`);
  list.push(lower.replace(/\.(png|jpg|jpeg|tga)$/, '.dds'));
  list.push(lower.replace(/\.(png|jpg|jpeg|tga)$/, '.png.dds'));
  // 涂装命名差异：_M/_T 互换
  list.push(lower.replace(/_t\./i, '_m.'));
  if (albedo) list.push(albedo.toLowerCase());
  return [...new Set(list)];
}

/** 找出每张贴图被哪个槽位引用 */
function slotMap(gltf) {
  const texSlot = new Map();
  const add = (ref, slot) => {
    if (!ref || ref.index == null) return;
    if (!texSlot.has(ref.index)) texSlot.set(ref.index, new Set());
    texSlot.get(ref.index).add(slot);
  };
  for (const mat of gltf.materials || []) {
    add(mat.pbrMetallicRoughness?.baseColorTexture, SLOT.BASE);
    add(mat.pbrMetallicRoughness?.metallicRoughnessTexture, SLOT.MR);
    add(mat.occlusionTexture, SLOT.OCC);
    add(mat.normalTexture, SLOT.NORMAL);
    add(mat.emissiveTexture, SLOT.EMISSIVE);
  }
  const imgSlot = new Map();
  for (const [ti, t] of (gltf.textures || []).entries()) {
    const src = t.source ?? t.extensions?.MSFT_texture_dds?.source;
    if (src == null) continue;
    if (!imgSlot.has(src)) imgSlot.set(src, new Set());
    for (const s of texSlot.get(ti) || []) imgSlot.get(src).add(s);
  }
  return imgSlot;
}

function run(cmd, args, label) {
  const r = spawnSync(cmd, args, { stdio: 'pipe', encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) {
    const detail = (r.stderr || r.stdout || '').split(/\r?\n/).slice(-3).join(' ');
    throw new Error(`${label || cmd} 退出码 ${r.status}: ${detail}`.trim());
  }
  return r;
}

/** 调 gltf-transform 子命令 */
function gt(args, label) {
  return run(process.execPath, [GT_JS, ...args], label || args[0]);
}

function placeholderPng(file, kind) {
  const white = { r: 255, g: 255, b: 255, alpha: 1 };
  const black = { r: 0, g: 0, b: 0, alpha: 1 };
  const bg = kind === SLOT.EMISSIVE ? black : white;
  return sharp({ create: { width: 4, height: 4, channels: 4, background: bg } }).png().toFile(file);
}

/** DDS 单张转 PNG；先直接转，失败则强制 RGBA 再转 */
function ddsToPng(dds, outDir) {
  const baseName = path.basename(dds).replace(/\.dds$/i, '.png');
  const outPath = path.join(outDir, baseName);
  try {
    run(TEXCONV, ['-ft', 'png', '-y', '-o', outDir, dds], 'texconv');
  } catch (e) {
    warn(`texconv 直转失败（${path.basename(dds)}），改强制 RGBA：${e.message.slice(0, 80)}`);
    run(TEXCONV, ['-ft', 'png', '-f', 'R8G8B8A8_UNORM', '-y', '-o', outDir, dds], 'texconv-force');
  }
  if (!fs.existsSync(outPath)) throw new Error(`texconv 未产出：${outPath}`);
  return outPath;
}

/** 法线图：重建 B 通道（BC5 只有 RG），并翻转 G（DirectX -> OpenGL） */
async function rebuildNormal(src, dst, maxTex) {
  let pipe = sharp(src);
  const meta = await sharp(src).metadata();
  if (maxTex && Math.max(meta.width, meta.height) > maxTex) {
    pipe = pipe.resize({ width: maxTex, height: maxTex, fit: 'inside' });
  }
  const { data, info } = await pipe.raw().toBuffer({ resolveWithObject: true });
  const ch = info.channels;
  const out = Buffer.alloc(info.width * info.height * 3);
  for (let p = 0, q = 0; p < data.length; p += ch, q += 3) {
    const x = data[p] / 127.5 - 1;
    const y = -(data[p + 1] / 127.5 - 1); // DirectX Y- -> OpenGL Y+
    const z = Math.sqrt(Math.max(0, 1 - x * x - y * y));
    out[q] = Math.round((x * 0.5 + 0.5) * 255);
    out[q + 1] = Math.round((y * 0.5 + 0.5) * 255);
    out[q + 2] = Math.round((z * 0.5 + 0.5) * 255);
  }
  await sharp(out, { raw: { width: info.width, height: info.height, channels: 3 } })
    .png({ compressionLevel: 9 }).toFile(dst);
}

/** MSFS 的 _M 图 G 通道是粗糙度（smoothness 语义随涂装而异），
 *  这里按需反相，并把粗糙度重映射到 [min,max] 区间，避免纯白机体出现镜面噪点。 */
async function adjustRoughness(src, outPath, { invert, min, max }) {
  const { data, info } = await sharp(src).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  for (let i = 0; i < data.length; i += 4) {
    const raw = data[i + 1] / 255;
    const r = invert ? 1 - raw : raw;
    data[i + 1] = Math.round((min + (max - min) * r) * 255);
  }
  await sharp(data, { raw: { width: info.width, height: info.height, channels: 4 } })
    .png({ compressionLevel: 9 })
    .toFile(outPath);
  return outPath;
}

/** 按槽位重编码；返回实际落盘文件名 */
async function encodeTexture(src, dstBase, kind, maxTex, invertRoughness) {
  const meta = await sharp(src).metadata();
  const needResize = Math.max(meta.width, meta.height) > maxTex;
  const fit = (img) => (needResize ? img.resize({ width: maxTex, height: maxTex, fit: 'inside' }) : img);
  const pipe = () => fit(sharp(src));

  if (kind === SLOT.NORMAL) {
    const dst = `${dstBase}.png`;
    await pipe().png({ compressionLevel: 9 }).toFile(dst);
    return path.basename(dst);
  }
  if (kind === SLOT.MR || kind === SLOT.OCC) {
    const pngPath = `${dstBase}.png`;
    await pipe().png({ compressionLevel: 9 }).toFile(pngPath);
    if (fs.statSync(pngPath).size <= 4 * 1024 * 1024) return path.basename(pngPath);
    fs.unlinkSync(pngPath);
    const jpg = `${dstBase}.jpg`;
    await pipe().jpeg({ quality: 92, chromaSubsampling: '4:4:4' }).toFile(jpg);
    return path.basename(jpg);
  }
  const jpg = `${dstBase}.jpg`;
  await pipe().jpeg({ quality: 88, chromaSubsampling: '4:4:4' }).toFile(jpg);
  return path.basename(jpg);
}

function countTris(gltf) {
  let t = 0;
  for (const m of gltf.meshes || []) {
    for (const p of m.primitives || []) {
      if (p.indices != null && gltf.accessors?.[p.indices]) t += Math.floor(gltf.accessors[p.indices].count / 3);
    }
  }
  return t;
}

async function convert(opt) {
  const src = path.resolve(opt.src);
  if (!fs.existsSync(src)) throw new Error(`源目录不存在：${src}`);

  // 变体目录大小写/命名不统一：多数是 `Model.CFM`，一部分（B747/B748/DHC6/CRJX…）
  // 只有一个小写 `model/` 且里面没有变体子目录，还有的直接摊在根目录。
  // 逐个试，取第一个真有 .gltf 的目录，否则退回 src。
  const cands = [
    path.join(src, `Model.${opt.variant}`),
    path.join(src, 'model'),
    src,
  ];
  const hasGltf = (d) => {
    try {
      return fs.existsSync(d) && fs.readdirSync(d).some((f) => f.toLowerCase().endsWith('.gltf'));
    } catch { return false; }
  };
  const scanRoot = cands.find(hasGltf) || src;

  const gltfFiles = fs.readdirSync(scanRoot).filter((f) => f.toLowerCase().endsWith('.gltf'));
  const wanted = gltfFiles.find((f) => f.toUpperCase().includes(`-${opt.lod}`))
    || gltfFiles.find((f) => f.toUpperCase().includes(opt.lod));
  if (!wanted) throw new Error(`在 ${scanRoot} 找不到 ${opt.lod} 的 glTF，现有：${gltfFiles.join(', ')}`);
  const gltfPath = path.join(scanRoot, wanted);
  const gltf = JSON.parse(fs.readFileSync(gltfPath, 'utf8'));

  const idx = ciIndex(path.join(src, 'TEXTURE'));
  ciIndex(scanRoot, idx);
  for (const d of fallbackDirs(src)) ciIndex(d, idx);

  const work = opt.work ? path.resolve(opt.work) : fs.mkdtempSync(path.join(os.tmpdir(), 'fsltl-'));
  try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* 目录被占用时沿用旧目录 */ }
  const texDir = path.join(work, 'tex');
  fs.mkdirSync(texDir, { recursive: true });

  const albedoP = opt.albedo ? path.resolve(opt.albedo) : null;
  if (albedoP && !fs.existsSync(albedoP)) throw new Error(`--albedo 不存在：${albedoP}`);

  const slotOf = slotMap(gltf);
  const referenced = new Set((gltf.textures || [])
    .map((t) => t.source ?? t.extensions?.MSFT_texture_dds?.source)
    .filter((v) => v != null));

  const mapping = [];
  const missing = [];
  const imgOut = [];
  const ddsCache = new Map(); // dds path -> png path

  for (let i = 0; i < (gltf.images || []).length; i++) {
    const img = gltf.images[i];
    const slots = [...(slotOf.get(i) || [])];
    const kind = slots.includes(SLOT.BASE) ? SLOT.BASE
      : slots.includes(SLOT.NORMAL) ? SLOT.NORMAL
        : slots.includes(SLOT.MR) ? SLOT.MR
          : slots.includes(SLOT.OCC) ? SLOT.OCC
            : slots.includes(SLOT.EMISSIVE) ? SLOT.EMISSIVE : SLOT.ORPHAN;

    if (kind === SLOT.ORPHAN || !referenced.has(i)) {
      const ph = path.join(texDir, `img${i}_orphan.png`);
      await placeholderPng(ph, SLOT.BASE);
      imgOut[i] = path.basename(ph);
      mapping.push({ index: i, slot: 'orphan', requested: img.uri, resolved: null, note: '未被材质引用' });
      continue;
    }

    // 找源文件
    let hit = null;
    let pool = candidates(img.uri, null);
    // baseColor 不能用 _M（那是 ORM 贴图），否则整机像噪点灰模
    if (kind === SLOT.BASE) {
      const stem = (c) => c.replace(/\.(dds|png|jpg|jpeg|tga)$/i, '').replace(/\.(png|jpg|jpeg|tga)$/i, '');
      pool = pool.filter((c) => !/_m$/i.test(stem(c)));
    }
    for (const c of pool) {
      if (idx.has(c)) { hit = idx.get(c); break; }
    }

    // baseColor 缺图：优先 --albedo，否则白色占位（_M 是 ORM 图，当 albedo 会发灰，不采用）
    if (!hit && kind === SLOT.BASE && albedoP) hit = albedoP;
    if (!hit) {
      if (kind === SLOT.BASE && albedoP) {
        mapping.push({ index: i, slot: kind, requested: img.uri, resolved: albedoP, note: '使用 --albedo 涂装' });
      } else {
        const ph = path.join(texDir, `img${i}_placeholder.png`);
        await placeholderPng(ph, kind);
        imgOut[i] = path.basename(ph);
        missing.push({ index: i, slot: kind, requested: img.uri });
        mapping.push({ index: i, slot: kind, requested: img.uri, resolved: null, note: '缺图，白色占位' });
        warn(`贴图缺失：${path.basename(String(img.uri))}（${kind}），已用占位图`);
        continue;
      }
    }

    if (!mapping.some((m) => m.index === i)) {
      mapping.push({ index: i, slot: kind, requested: img.uri, resolved: hit, note: '' });
    }

    // DDS 先转 PNG
    let png = hit;
    if (/\.dds$/i.test(hit)) {
      if (!ddsCache.has(hit)) ddsCache.set(hit, ddsToPng(hit, texDir));
      png = ddsCache.get(hit);
    }

    if (kind === SLOT.NORMAL) {
      const rebuilt = path.join(texDir, `img${i}_normal.png`);
      await rebuildNormal(png, rebuilt, opt.maxTex);
      imgOut[i] = path.basename(rebuilt);
      continue;
    }
    if (kind === SLOT.MR) {
      const adj = path.join(texDir, `img${i}_mr_adj.png`);
      await adjustRoughness(png, adj, { invert: opt.invertMr, min: opt.roughMin, max: opt.roughMax });
      png = adj;
    }
    imgOut[i] = await encodeTexture(png, path.join(texDir, `img${i}_${kind}`), kind, opt.maxTex, opt.invertMr);
  }

  // 改 glTF：贴图槽位、扩展、动画
  (gltf.images || []).forEach((img, i) => {
    if (!imgOut[i]) return;
    img.uri = `tex/${imgOut[i]}`;
    img.mimeType = imgOut[i].endsWith('.png') ? 'image/png' : 'image/jpeg';
    delete img.extensions;
    delete img.bufferView;
  });
  for (const t of gltf.textures || []) {
    const ddsSrc = t.extensions?.MSFT_texture_dds?.source;
    if (ddsSrc != null) {
      t.source = ddsSrc;
      delete t.extensions;
    }
  }
  const dropPrefix = /^(MSFT_|ASOBO_)/i;
  for (const key of ['extensionsUsed', 'extensionsRequired']) {
    if (Array.isArray(gltf[key])) {
      gltf[key] = gltf[key].filter((e) => !dropPrefix.test(e));
      if (!gltf[key].length) delete gltf[key];
    }
  }
  const animCount = (gltf.animations || []).length;
  if (opt.dropAnims) delete gltf.animations;

  // FSLTL 的 _M 图自带高频噪声，直接当 ORM 用会让机体满身颗粒；默认改用常量
  // 金属度/粗糙度，机翼蒙皮的细节交给 albedo 与法线。--orm map 可恢复原始贴图。
  if (opt.orm === 'none') {
    for (const mat of gltf.materials || []) {
      const p = mat.pbrMetallicRoughness;
      if (p) {
        delete p.metallicRoughnessTexture;
        p.metallicFactor = 0.02;
        p.roughnessFactor = 0.5;
      }
      delete mat.occlusionTexture;
    }
  }

  // MSFS/ASOBO 导出的顶点属性是整型（TEXCOORD=SHORT、NORMAL/TANGENT=BYTE、COLOR=USHORT）
  // 却没有写 normalized 标记。按 glTF 2.0 §3.6.2.2 整型属性须显式 normalized 才被当作
  // 归一化数值；漏标时 gltfpack 会把 15345 这类原始整数直接当 UV 写进 GLB，Cesium 采样
  // 全错位（表现为机身细密噪点、涂装完全看不出来）。这里按 MSFS 渲染器语义补标记。
  const INT_CT = new Set([5120, 5121, 5122, 5123]);
  let fixedNorm = 0;
  for (const mesh of gltf.meshes || []) {
    for (const prim of mesh.primitives || []) {
      for (const ai of Object.values(prim.attributes || {})) {
        const acc = gltf.accessors?.[ai];
        if (acc && INT_CT.has(acc.componentType) && !acc.normalized) {
          acc.normalized = true;
          fixedNorm++;
        }
      }
    }
  }
  if (fixedNorm) log(`[fix] 补 normalized 标记的整型顶点属性：${fixedNorm} 个`);

  // Cesium 解析 GLB 时会给 extras 挂内部字段；MSFS 的 extras 常是纯字符串（如
  // "ASOBO_image_converted_meta"），会直接抛 TypeError，这里统一清掉非对象 extras。
  const stripBadExtras = (arr) => {
    for (const item of arr || []) {
      if (item && typeof item === 'object' && 'extras' in item && (item.extras === null || typeof item.extras !== 'object')) {
        delete item.extras;
      }
    }
  };
  for (const key of ['images', 'textures', 'materials', 'meshes', 'nodes', 'accessors', 'bufferViews']) {
    stripBadExtras(gltf[key]);
  }

  for (const buf of gltf.buffers || []) {
    if (!buf.uri) continue;
    const srcBin = path.join(scanRoot, decodeURIComponent(buf.uri));
    fs.copyFileSync(srcBin, path.join(work, path.basename(buf.uri)));
    buf.uri = path.basename(buf.uri);
  }
  // FSLTL 机体是机头朝 +Z（MSFS 坐标系），本项目运行时按 +X 朝前摆姿态，
  // 这里在场景根上包一层偏航节点，把朝向一次性烘焙进 GLB，运行时无需特判。
  if (opt.yaw) {
    const h = (opt.yaw * Math.PI) / 360;
    gltf.nodes = gltf.nodes || [];
    const scene = (gltf.scenes || [])[gltf.scene ?? 0] || (gltf.scenes || [])[0];
    if (scene) {
      gltf.nodes.push({
        name: 'FSLTL_YAW',
        rotation: [0, Number(Math.sin(h).toFixed(8)), 0, Number(Math.cos(h).toFixed(8))],
        children: scene.nodes.slice(),
      });
      scene.nodes = [gltf.nodes.length - 1];
    }
  }

  const workGltf = path.join(work, 'model.gltf');
  fs.writeFileSync(workGltf, JSON.stringify(gltf));

  // 打包：gltfpack（meshoptimizer 官方）重排顶点缓冲，规避 Cesium 1.138 的
  // HAS_NORMALS 片元着色器编译缺陷；默认不量化（-noq），贴图转 KTX2（-tc）。
  const out = path.resolve(opt.out);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  if (opt.pack) {
    log('[pack] gltfpack');
    const packArgs = ['-i', workGltf, '-o', out, '-noq'];
    // -kn 保留命名节点（gltfpack 官方 flag）：动画目标节点名留给运行时
    // ModelNode.matrix 姿态驱动用（配合 tools/bake-poses.mjs 的映射 JSON）。
    if (opt.keepNodes) packArgs.push('-kn');
    if (opt.simplify > 0 && opt.simplify < 1) packArgs.push('-si', String(opt.simplify));
    run(GLTFPACK, packArgs, 'gltfpack');
  } else {
    log('[gt] copy -> glb（未打包）');
    gt(['copy', workGltf, out], 'copy');
  }

  const report = {
    src, gltf: gltfPath, variant: opt.variant, lod: opt.lod,
    out, outMB: Number((fs.statSync(out).size / 1048576).toFixed(2)),
    tris: countTris(gltf), meshes: (gltf.meshes || []).length,
    images: mapping, missing,
    animations: opt.dropAnims ? 0 : animCount,
    maxTex: opt.maxTex, simplify: opt.simplify,
    at: new Date().toISOString(),
  };
  if (opt.report) {
    fs.mkdirSync(path.dirname(path.resolve(opt.report)), { recursive: true });
    fs.writeFileSync(path.resolve(opt.report), JSON.stringify(report, null, 2));
  }
  log('--- 完成 ---');
  log(`输出：${out}  ${report.outMB} MB`);
  log(`三角面：${report.tris}  mesh：${report.meshes}  动画：${report.animations}`);
  if (missing.length) log(`缺图 ${missing.length} 张（占位）：${missing.map((m) => path.basename(String(m.requested))).join(', ')}`);
  if (!opt.keepWork) fs.rmSync(work, { recursive: true, force: true });
  else log(`工作目录保留：${work}`);
  return report;
}

async function main() {
  const opt = parseArgs(process.argv);
  let report = await convert(opt);
  if (report.outMB > opt.maxMb && opt.maxTex > 512) {
    warn(`输出 ${report.outMB} MB 超过上限 ${opt.maxMb} MB，贴图减半重试`);
    // 未传 --work 时不能在 os.tmpdir() 的父目录拼 `-r`：那会创建/删除
    // 同级目录。这里统一生成一个新的临时目录，避免误删用户目录。
    const retryWork = opt.work
      ? `${path.resolve(opt.work)}-r-${Date.now()}`
      : fs.mkdtempSync(path.join(os.tmpdir(), 'fsltl-retry-'));
    const opt2 = { ...opt, maxTex: Math.floor(opt.maxTex / 2), work: retryWork };
    report = await convert(opt2);
  }
  if (report.outMB > opt.maxMb) warn(`仍超过上限：${report.outMB} MB（可再降 --max-tex 或提高 --simplify 强度）`);
}

main().catch((e) => {
  console.error('[fatal]', e.message);
  process.exit(1);
});




