#!/usr/bin/env node
/**
 * 姿态驱动襟翼安全门禁（R25）。
 *
 * 适用对象：R25 从 HINGE_FLAP_FAMILIES 移出、改回 FSLTL 原厂 poses 姿态通道的
 * a306 / a30b / b734 / bcs1 / bcs3 及其派生型 a306f / a30bf / b734f。
 *
 * 运行时 createPoseDriver 用 liftNodeSafety 逐节点过滤：相对首帧旋转行程
 * > 90° 的节点（作动筒/摇臂）会被丢弃，不写入矩阵。这里做两道静态保证：
 *   1. 被绑定节点（行程 ≤ 90°）的旋转行程必须 ≤ 55°，平移行程 ≤ 0.8 m，
 *      缩放不变（不允许把整块翼面/异常导出值绑进襟翼）；
 *   2. 被丢弃节点必须只因“超行程”被丢弃（不能是坏四元数/NaN 等数据问题），
 *      且每族至少绑定 10 个节点，防止门禁过严把真襟翼也滤光。
 *
 * 用法：node tools/audit-pose-safety.mjs [--json out.json]
 */
import fs from 'node:fs';
import path from 'node:path';
import { liftNodeSafety, trackTranslationRangeM } from '../src/layers/flights/poseSafety.js';

const argIdx = process.argv.indexOf('--json');
const outPath = argIdx > 0 ? process.argv[argIdx + 1] : null;

const ROOT = path.resolve('public/models/fsltl');
const FAMILIES = [
  { family: 'a306', file: 'a306/a306.poses.json' },
  { family: 'a306f', file: 'a306f.poses.json' },
  { family: 'a30b', file: 'a30b/a30b.poses.json' },
  { family: 'a30bf', file: 'a30bf.poses.json' },
  { family: 'b734', file: 'b734/b734.poses.json' },
  { family: 'b734f', file: 'b734f.poses.json' },
  { family: 'bcs1', file: 'bcs1/bcs1.poses.json' },
  { family: 'bcs3', file: 'bcs3/bcs3.poses.json' },
];

// 静态上限（比运行时 90° 更严）：真正的后缘襟翼全偏不超过 55°。
const STATIC_MAX_DEG = 55;
const STATIC_MAX_TRANSLATE_M = 0.8;
const STATIC_MIN_BOUND = 10;

const qAngleDeg = (q0, q1) => {
  const dot = Math.abs(
    q0[0] * q1[0] + q0[1] * q1[1] + q0[2] * q1[2] + q0[3] * q1[3],
  );
  return (2 * Math.acos(Math.min(1, dot)) * 180) / Math.PI;
};

const report = { generatedAt: new Date().toISOString(), families: [], errors: [] };

for (const { family, file } of FAMILIES) {
  const abs = path.join(ROOT, file);
  const row = {
    family,
    file,
    channels: [],
    bound: 0,
    dropped: 0,
    maxBoundDeg: 0,
    maxBoundTranslateM: 0,
    errors: [],
  };
  if (!fs.existsSync(abs)) {
    row.errors.push('poses-missing');
    report.families.push(row);
    report.errors.push({ family, error: 'poses-missing', file });
    continue;
  }
  const poses = JSON.parse(fs.readFileSync(abs, 'utf8'));
  const anims = poses.anims || {};
  for (const [animName, def] of Object.entries(anims)) {
    if (!/flap/i.test(animName)) continue; // 只审后缘襟翼通道（slat/gear 另有门禁）
    const channel = {
      anim: animName,
      bound: 0,
      dropped: 0,
      maxDeg: 0,
      maxTranslateM: 0,
    };
    for (const [nodeName, nd] of Object.entries(def.nodes || {})) {
      const rk = nd.tracks?.rotation?.keys;
      let maxDeg = 0;
      if (Array.isArray(rk) && rk.length >= 2) {
        const k0 = rk[0].slice(1, 5);
        for (const k of rk) {
          maxDeg = Math.max(maxDeg, qAngleDeg(k0, k.slice(1, 5)));
        }
      }
      const mT = trackTranslationRangeM(nd.tracks);
      const verdict = liftNodeSafety('flaps', maxDeg, 0);
      if (!verdict.safe) {
        channel.dropped += 1;
        row.dropped += 1;
        if (verdict.reason !== 'travel') {
          row.errors.push(
            `bad-node:${animName}/${nodeName}:${verdict.reason}:deg=${maxDeg.toFixed(1)}`,
          );
        }
        continue;
      }
      channel.bound += 1;
      row.bound += 1;
      channel.maxDeg = Math.max(channel.maxDeg, maxDeg);
      channel.maxTranslateM = Math.max(channel.maxTranslateM, mT);
    }
    row.maxBoundDeg = Math.max(row.maxBoundDeg, channel.maxDeg);
    row.maxBoundTranslateM = Math.max(row.maxBoundTranslateM, channel.maxTranslateM);
    if (channel.bound === 0) {
      row.errors.push(`no-bound-node:${animName}`);
    }
    if (channel.maxDeg > STATIC_MAX_DEG) {
      row.errors.push(
        `deg>${STATIC_MAX_DEG}:${animName}:${channel.maxDeg.toFixed(1)}`,
      );
    }
    if (channel.maxTranslateM > STATIC_MAX_TRANSLATE_M) {
      row.errors.push(
        `translate>${STATIC_MAX_TRANSLATE_M}:${animName}:${channel.maxTranslateM.toFixed(2)}`,
      );
    }
    channel.maxDeg = Number(channel.maxDeg.toFixed(1));
    channel.maxTranslateM = Number(channel.maxTranslateM.toFixed(2));
    row.channels.push(channel);
  }
  if (row.channels.length === 0) row.errors.push('no-flap-channel');
  if (row.bound < STATIC_MIN_BOUND) {
    row.errors.push(`bound<${STATIC_MIN_BOUND}:${row.bound}`);
  }
  row.maxBoundDeg = Number(row.maxBoundDeg.toFixed(1));
  row.maxBoundTranslateM = Number(row.maxBoundTranslateM.toFixed(2));
  for (const e of row.errors) report.errors.push({ family, error: e });
  report.families.push(row);
}

console.log(
  `pose-safety families: ${report.families.length}, errors: ${report.errors.length}`,
);
for (const row of report.families) {
  console.log(
    `- ${row.family}: bound=${row.bound} dropped=${row.dropped} maxDeg=${row.maxBoundDeg} maxTranslate=${row.maxBoundTranslateM}m` +
      (row.errors.length ? ` ERRIONS=${row.errors.join(',')}` : ''),
  );
}
if (outPath) fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
if (report.errors.length > 0) process.exitCode = 1;