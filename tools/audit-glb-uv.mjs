/**
 * GLB UV safety audit.
 *
 * Cesium compiles a textured material whose primitive has no TEXCOORD_0 into a
 * shader that references an undeclared `v_texCoord_0`; the whole renderer can
 * fail to compile. A family-level allow/deny list is not enough: the base mesh
 * may have UV while a rebaked livery primitive does not.
 *
 * Usage:
 *   node tools/audit-glb-uv.mjs
 *   node tools/audit-glb-uv.mjs --check
 *
 * The generated data/glb-uv-audit.json is evidence, not a runtime dependency
 * yet; it lets us review every unsafe asset before widening NO_UV_FAMILIES.
 */
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODEL_DIR = path.join(ROOT, 'public', 'models');
const OUT = path.join(ROOT, 'data', 'glb-uv-audit.json');
const CHECK = process.argv.includes('--check');

function isGlb(buffer) {
  return (
    buffer.length >= 20 &&
    buffer.readUInt32LE(0) === 0x46546c67 &&
    buffer.readUInt32LE(4) === 2 &&
    buffer.readUInt32LE(16) === 0x4e4f534a
  );
}

function parseGlbJson(buffer) {
  const length = buffer.readUInt32LE(12);
  return JSON.parse(buffer.toString('utf8', 20, 20 + length));
}

function hasTextureInfo(value) {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(hasTextureInfo);
  return Object.entries(value).some(([key, child]) => {
    if (key === 'baseColorTexture' || key === 'diffuseTexture') return true;
    if (
      key === 'normalTexture' ||
      key === 'occlusionTexture' ||
      key === 'emissiveTexture' ||
      key === 'metallicRoughnessTexture'
    )
      return true;
    return hasTextureInfo(child);
  });
}

function auditFile(file) {
  const buffer = readFileSync(file);
  if (!isGlb(buffer)) throw new Error(`not a GLB: ${file}`);
  const json = parseGlbJson(buffer);
  const materials = json.materials || [];
  let primitives = 0;
  let texturedPrimitives = 0;
  let unsafePrimitives = 0;
  const unsafe = [];
  for (const [meshIndex, mesh] of (json.meshes || []).entries()) {
    for (const [primitiveIndex, primitive] of (
      mesh.primitives || []
    ).entries()) {
      primitives += 1;
      const hasUv =
        primitive.attributes?.TEXCOORD_0 != null ||
        primitive.attributes?.TEXCOORD_1 != null;
      const material =
        primitive.material != null ? materials[primitive.material] : null;
      const textured = hasTextureInfo(material);
      if (textured) texturedPrimitives += 1;
      if (textured && !hasUv) {
        unsafePrimitives += 1;
        unsafe.push({ mesh: meshIndex, primitive: primitiveIndex });
      }
    }
  }
  return { primitives, texturedPrimitives, unsafePrimitives, unsafe };
}

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.name.toLowerCase().endsWith('.glb')) out.push(full);
  }
  return out;
}

const files = walk(MODEL_DIR);
const result = {
  generatedAt: new Date().toISOString(),
  root: MODEL_DIR,
  files: files.length,
  baseFiles: 0,
  liveryFiles: 0,
  unsafeFiles: 0,
  base: [],
  liveries: [],
  families: {},
  errors: [],
};

for (const file of files) {
  const rel = path.relative(ROOT, file).replaceAll('\\', '/');
  const livery = /\/liveries\/([^/]+)\//.exec(`/${rel}`);
  const family = livery?.[1] || null;
  if (family) result.liveryFiles += 1;
  else result.baseFiles += 1;
  try {
    const audit = auditFile(file);
    if (audit.unsafePrimitives > 0) {
      result.unsafeFiles += 1;
      const row = {
        file: rel,
        family,
        ...audit,
      };
      if (family) result.liveries.push(row);
      else result.base.push(row);
      const key = family || rel;
      const familyRow = result.families[key] || {
        files: 0,
        unsafeFiles: 0,
        unsafePrimitives: 0,
      };
      familyRow.files += 1;
      familyRow.unsafeFiles += 1;
      familyRow.unsafePrimitives += audit.unsafePrimitives;
      result.families[key] = familyRow;
    } else if (family) {
      const familyRow = result.families[family] || {
        files: 0,
        unsafeFiles: 0,
        unsafePrimitives: 0,
      };
      familyRow.files += 1;
      result.families[family] = familyRow;
    }
  } catch (error) {
    result.errors.push({ file: rel, error: String(error?.message || error) });
  }
}

const serialized = JSON.stringify(result, null, 2) + '\n';
if (CHECK) {
  let previous = '';
  try {
    previous = readFileSync(OUT, 'utf8');
  } catch {
    // Missing file is a failed check, not a crash.
  }
  const comparable = JSON.stringify(
    { ...result, generatedAt: undefined },
    null,
    2,
  );
  let previousComparable = '';
  try {
    previousComparable = JSON.stringify(
      { ...JSON.parse(previous), generatedAt: undefined },
      null,
      2,
    );
  } catch {
    // Unparseable previous file is stale.
  }
  if (previousComparable !== comparable) {
    console.error(
      `UV audit is stale: run node tools/audit-glb-uv.mjs (${result.unsafeFiles} unsafe files)`,
    );
    process.exitCode = 1;
  } else {
    console.log(
      `UV audit current: ${result.files} files, ${result.unsafeFiles} unsafe`,
    );
  }
} else {
  writeFileSync(OUT, serialized);
  console.log(
    `UV audit wrote ${path.relative(ROOT, OUT)}: ${result.files} files, ${result.baseFiles} base, ${result.liveryFiles} liveries, ${result.unsafeFiles} unsafe, ${result.errors.length} errors`,
  );
}
