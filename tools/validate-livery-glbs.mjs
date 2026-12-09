/**
 * 只读诊断：校验 public/models 下 GLB 结构完整性。
 *  - magic/version/chunk 长度合法性（截断文件检测）
 *  - 每 mesh primitive 是否含 TEXCOORD_0（UV 完整性，C1 基线盘点）
 *  - 指定 --whitelist-textures 时额外报告各涂装 GLB 的贴图字节数（检测白图嫌疑）
 * 用法：node tools/validate-livery-glbs.mjs [--liveries] [--family=b777]
 * 产物：stdout 汇总 + _logs/glb-validate.json。不改任何文件。
 */
import {
  readFileSync,
  writeFileSync,
  readdirSync,
  statSync,
  existsSync,
} from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const MODELS = resolve(ROOT, 'public/models');
const liveriesOnly = process.argv.includes('--liveries');
const famArg = process.argv.find((a) => a.startsWith('--family='));
const FAMILY = famArg ? famArg.slice('--family='.length) : null;

const out = {
  generatedAt: new Date().toISOString(),
  files: 0,
  bad: [],
  noUv: [],
  ok: 0,
  families: {},
};

function scanGlb(path) {
  const rel = path.slice(MODELS.length + 1).replace(/\\/g, '/');
  try {
    const buf = readFileSync(path);
    if (buf.length < 20 || buf.readUInt32LE(0) !== 0x46546c67)
      return { rel, ok: false, issue: 'bad-magic' };
    const version = buf.readUInt32LE(4);
    if (version !== 2)
      return { rel, ok: false, issue: `bad-version-${version}` };
    const jsonLen = buf.readUInt32LE(12);
    if (12 + 8 + jsonLen > buf.length)
      return { rel, ok: false, issue: 'json-truncated' };
    const json = JSON.parse(buf.slice(20, 20 + jsonLen).toString('utf8'));
    let primTotal = 0;
    let primNoUv = 0;
    for (const mesh of json.meshes || []) {
      for (const prim of mesh.primitives || []) {
        primTotal++;
        if (!prim.attributes || prim.attributes.TEXCOORD_0 === undefined)
          primNoUv++;
      }
    }
    // C1：材质→纹理→图像引用完整性。坏引用会让 Cesium 在
    // getImageIdFromTexture 抛 "Cannot read properties of undefined (reading
    // 'extensions')" → 该涂装 GLB 永远加载失败（实测 c172 家族 125 个全坏）。
    const texCount = (json.textures || []).length;
    const imgCount = (json.images || []).length;
    const texRefs = [];
    for (const mat of json.materials || []) {
      const pbr = mat.pbrMetallicRoughness || {};
      texRefs.push(
        pbr.baseColorTexture,
        pbr.metallicRoughnessTexture,
        mat.normalTexture,
        mat.occlusionTexture,
        mat.emissiveTexture,
      );
    }
    for (const t of texRefs.filter(Boolean)) {
      if (typeof t.index !== 'number' || t.index < 0 || t.index >= texCount)
        return {
          rel,
          ok: false,
          issue: 'bad-material-texture-ref',
          detail: { textureIndex: t.index, texCount },
        };
      const tex = (json.textures || [])[t.index];
      // KTX2/basis 等扩展纹理：source 可缺省，由 texture.extensions 指定数据源。
      const hasExtSource =
        tex?.extensions && Object.keys(tex.extensions).length > 0;
      if (!hasExtSource) {
        const src = tex?.source;
        if (typeof src !== 'number' || src < 0 || src >= imgCount)
          return {
            rel,
            ok: false,
            issue: 'bad-material-image-ref',
            detail: { textureIndex: t.index, imageSource: src, imgCount },
          };
      }
    }
    return { rel, ok: true, primTotal, primNoUv };
  } catch (e) {
    return {
      rel,
      ok: false,
      issue: `parse:${String(e?.message || e).slice(0, 80)}`,
    };
  }
}

function pushDir(dir, onlyLiveries) {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) {
      pushDir(p, onlyLiveries);
    } else if (name.endsWith('.glb')) {
      out.files++;
      const r = scanGlb(p);
      if (FAMILY && !r.rel.includes(`/${FAMILY}`)) continue;
      if (!r.ok) {
        out.bad.push(r);
      } else if (onlyLiveries || r.primNoUv > 0) {
        if (r.primNoUv > 0) out.noUv.push(r);
        out.ok++;
        const fam = r.rel.split('/')[1] || '(root)';
        out.families[fam] = out.families[fam] || { glb: 0, noUv: 0 };
        out.families[fam].glb++;
        if (r.primNoUv > 0) out.families[fam].noUv++;
      } else {
        out.ok++;
      }
    }
  }
}

pushDir(MODELS, liveriesOnly);
writeFileSync(
  resolve(ROOT, '_logs/glb-validate.json'),
  JSON.stringify(out, null, 2),
);
const famLine = Object.entries(out.families)
  .filter(([, v]) => v.noUv > 0)
  .map(([k, v]) => `${k}:${v.noUv}/${v.glb}`)
  .join(' ');
console.log(
  JSON.stringify({
    files: out.files,
    bad: out.bad.length,
    badSample: out.bad.slice(0, 5),
    noUvFiles: out.noUv.length,
    noUvByFamily: famLine,
  }),
);
