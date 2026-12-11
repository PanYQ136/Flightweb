#!/usr/bin/env node
/**
 * flap-pipeline 代码镜像校验 / 同步。
 *
 * 代码唯一源：01-运行核心/flight-web/tools/flap-pipeline
 * 数据镜像：04-工具链/pipelines/flap-pipeline（保留 profiles/output/logs）
 *
 * 用法：
 *   node tools/flap-pipeline/sync-mirror.mjs          # 只校验，漂移时退出码 1
 *   node tools/flap-pipeline/sync-mirror.mjs --write  # 把代码源覆盖到镜像
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CANONICAL =
  process.env.FLAP_PIPELINE_SOURCE ||
  'D:/FlightWeb/01-运行核心/flight-web/tools/flap-pipeline';
const MIRROR =
  process.env.FLAP_PIPELINE_MIRROR ||
  'D:/FlightWeb/04-工具链/pipelines/flap-pipeline';
const SOURCE = path.resolve(HERE) === path.resolve(MIRROR) ? CANONICAL : HERE;
const TARGET = path.resolve(HERE) === path.resolve(MIRROR) ? HERE : MIRROR;
const WRITE = process.argv.includes('--write');

function codeFiles(root) {
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter(
      (name) =>
        name.endsWith('.mjs') ||
        name.endsWith('.py') ||
        name === 'README.md' ||
        name === '.gitignore',
    )
    .sort();
}

function hash(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

const files = codeFiles(SOURCE);
const drift = [];
for (const name of files) {
  const from = path.join(SOURCE, name);
  const to = path.join(TARGET, name);
  if (!fs.existsSync(to)) {
    drift.push({ name, reason: 'missing' });
    continue;
  }
  if (hash(from) !== hash(to)) drift.push({ name, reason: 'different' });
}

if (WRITE) {
  fs.mkdirSync(TARGET, { recursive: true });
  for (const name of files) {
    fs.copyFileSync(path.join(SOURCE, name), path.join(TARGET, name));
  }
  const curated = path.join('profiles', 'FSLTL_B789.curated.profile.json');
  const curatedFrom = path.join(SOURCE, curated);
  if (fs.existsSync(curatedFrom)) {
    fs.mkdirSync(path.join(TARGET, 'profiles'), { recursive: true });
    fs.copyFileSync(curatedFrom, path.join(TARGET, curated));
  }
}

const remaining = WRITE ? [] : drift;
if (remaining.length) {
  console.error(`[flap-mirror] ${remaining.length} file(s) drifted`);
  for (const item of remaining) console.error(`  ${item.reason}: ${item.name}`);
  console.error('[flap-mirror] run with --write to sync');
  process.exit(1);
}
console.log(
  `[flap-mirror] ${WRITE ? 'synced' : 'ok'} ${files.length} code file(s)`,
);
console.log(`  source ${SOURCE}`);
console.log(`  target ${TARGET}`);
