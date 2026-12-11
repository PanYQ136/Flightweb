/**
 * flap-pipeline 的路径基准（P3 / 镜像合并）。
 *
 * 同一套脚本可能从两处运行：
 *   - 01-运行核心/flight-web/tools/flap-pipeline（代码源）
 *   - 04-工具链/pipelines/flap-pipeline（数据镜像）
 * 因此不能再用固定的 `../../..` 层级推资产目录，统一从脚本所在目录向上
 * 查找 `02-成品资产/out/fsltl-baked` 与 `01-运行核心/flight-web`。
 *
 * 环境变量优先，便于换盘或临时指向其他资产树：
 *   FSLTL_GLB_DIR、FSLTL_POSE_DIR、GLTF_VALIDATOR_PATH
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const HERE = path.dirname(fileURLToPath(import.meta.url));

function ancestors(start) {
  const list = [];
  let dir = start;
  for (;;) {
    list.push(dir);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return list;
}

function firstExisting(candidates) {
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return '';
}

const ROOT = ancestors(HERE);

export const ASSET_ROOT =
  process.env.FSLTL_GLB_DIR ||
  firstExisting(
    ROOT.map((dir) => path.join(dir, '02-成品资产', 'out', 'fsltl-baked')),
  ) ||
  'D:/FlightWeb/02-成品资产/out/fsltl-baked';

export const POSE_ROOT =
  process.env.FSLTL_POSE_DIR ||
  firstExisting(
    ROOT.flatMap((dir) => [
      path.join(dir, '01-运行核心', 'flight-web', 'public', 'models', 'fsltl'),
      path.join(dir, 'public', 'models', 'fsltl'),
    ]),
  ) ||
  'D:/FlightWeb/01-运行核心/flight-web/public/models/fsltl';

export const VALIDATOR_PATH =
  process.env.GLTF_VALIDATOR_PATH ||
  firstExisting(
    ROOT.flatMap((dir) => [
      path.join(dir, 'node_modules', 'gltf-validator', 'index.js'),
      path.join(
        dir,
        '01-运行核心',
        'flight-web',
        'node_modules',
        'gltf-validator',
        'index.js',
      ),
    ]),
  ) ||
  '';
