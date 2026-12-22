/**
 * Batch A3 更新 fsltlTextures.json
 * 参数：默认 DRY-RUN
 *       --path <file>   默认 src/layers/flights/assets/fsltlTextures.json
 *       --apply         校验并原子写入（永久 .orig.bak + 时间戳 .bak）
 *       --rollback      恢复 .orig.bak（或 --from <bakPath>）
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { PATHS, assertExists, copyFileAtomic, parseArgs, writeJsonAtomic } from './_common.mjs';

const BACKUP_DIR = path.join(PATHS.logsRoot, 'backups');
const DIFF_REPORT = path.join(PATHS.reportRoot, 'batch-a3-tex-manifest-diff.json');

function countSpecialPng(arr) {
  return {
    a388: arr.filter((n) => n.toLowerCase().startsWith('a388_') && n.toLowerCase().endsWith('.png')).length,
    b789: arr.filter((n) => n.toLowerCase().startsWith('b789_') && n.toLowerCase().endsWith('.png')).length,
    su95: arr.filter((n) => n.toLowerCase().startsWith('su95_') && n.toLowerCase().endsWith('.png')).length,
  };
}

async function main() {
  const { flags, opts } = parseArgs();
  const texJsonPath = opts.path
    ? path.resolve(opts.path)
    : path.join(PATHS.projectRoot, 'src/layers/flights/assets/fsltlTextures.json');
  const origBak = path.join(BACKUP_DIR, `${path.basename(texJsonPath)}.orig.bak`);

  if (flags.has('rollback')) {
    const srcBak = opts.from ? path.resolve(opts.from) : origBak;
    assertExists(srcBak, 'manifest backup');
    await copyFileAtomic(srcBak, texJsonPath, null, [PATHS.workspaceRoot]);
    console.log(`已回滚 ${texJsonPath} <- ${srcBak}`);
    return;
  }

  assertExists(PATHS.fsltlTex);
  assertExists(texJsonPath, 'fsltlTextures.json');
  const prev = JSON.parse(await fsp.readFile(texJsonPath, 'utf8'));
  if (!Array.isArray(prev) || !prev.every((x) => typeof x === 'string')) {
    throw new Error(`fsltlTextures.json 不是扁平 string[]，拒绝处理: ${texJsonPath}`);
  }

  const entries = await fsp.readdir(PATHS.fsltlTex, { withFileTypes: true });
  const next = entries
    .filter((e) => e.isFile() && /\.(png|webp)$/i.test(e.name))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));

  const stemMap = new Map();
  const dupes = [];
  for (const name of next) {
    const stem = name.replace(/\.(png|webp)$/i, '').toLowerCase();
    if (stemMap.has(stem)) dupes.push([stemMap.get(stem), name]);
    else stemMap.set(stem, name);
  }
  if (dupes.length > 0) {
    throw new Error(`检测到同 stem 的 PNG/WebP 并存 (${dupes.length} 组)，示例: ${dupes[0].join(' vs ')}。请先执行 02 --recover`);
  }

  const prevSp = countSpecialPng(prev);
  const nextSp = countSpecialPng(next);
  if (prevSp.a388 !== nextSp.a388 || prevSp.b789 !== nextSp.b789 || prevSp.su95 !== nextSp.su95) {
    throw new Error(`排除机型 PNG 数量发生变化: prev=${JSON.stringify(prevSp)} next=${JSON.stringify(nextSp)}`);
  }

  const prevByStem = new Map(prev.map((n) => [n.replace(/\.(png|webp)$/i, '').toLowerCase(), n]));
  const nextByStem = new Map(next.map((n) => [n.replace(/\.(png|webp)$/i, '').toLowerCase(), n]));
  const added = [];
  const removed = [];
  const extChanged = [];
  let unchanged = 0;
  for (const [stem, nm] of nextByStem.entries()) {
    if (!prevByStem.has(stem)) added.push(nm);
    else if (prevByStem.get(stem) !== nm) extChanged.push({ from: prevByStem.get(stem), to: nm });
    else unchanged++;
  }
  for (const [stem, nm] of prevByStem.entries()) {
    if (!nextByStem.has(stem)) removed.push(nm);
  }

  const summary = {
    texJsonPath: texJsonPath.replace(/\\/g, '/'),
    mode: flags.has('apply') ? 'APPLY' : 'DRY_RUN',
    prevCount: prev.length,
    nextCount: next.length,
    webpCount: next.filter((n) => n.toLowerCase().endsWith('.webp')).length,
    pngCount: next.filter((n) => n.toLowerCase().endsWith('.png')).length,
    specialPng: nextSp,
    diff: { addedCount: added.length, removedCount: removed.length, extChangedCount: extChanged.length, unchanged },
    added, removed, extChanged,
  };
  await writeJsonAtomic(DIFF_REPORT, summary);
  console.log(JSON.stringify({ ...summary, added: added.slice(0, 10), removed: removed.slice(0, 20), extChanged: extChanged.slice(0, 10) }, null, 2));

  if (!flags.has('apply')) return;
  if (!fs.existsSync(origBak)) await copyFileAtomic(texJsonPath, origBak, null, [PATHS.workspaceRoot]);
  const tsBak = path.join(BACKUP_DIR, `${path.basename(texJsonPath)}.${new Date().toISOString().replace(/[:.]/g, '-')}.bak`);
  await copyFileAtomic(texJsonPath, tsBak, null, [PATHS.workspaceRoot]);
  await writeJsonAtomic(texJsonPath, next, [PATHS.workspaceRoot]);
  console.log(`已原子写入 ${texJsonPath}（初始备份: ${origBak}；本次备份: ${tsBak}）`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
