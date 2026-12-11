#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.join(HERE, 'output');
const DOC_DIR = path.join(
  process.env.FLIGHTWEB_ARTIFACT_DIR || 'D:/System/文档/Doubao',
  'fsltl-audit-check',
);
const source = JSON.parse(
  fs.readFileSync(path.join(OUT_DIR, 'animation-symptoms.json'), 'utf8'),
);
const runtimeFile = path.join(DOC_DIR, 'runtime-audit-results.json');
const runtime = fs.existsSync(runtimeFile)
  ? JSON.parse(fs.readFileSync(runtimeFile, 'utf8'))
  : [];

const LABELS = {
  missing_pose: '缺姿态表，动画不可驱动',
  flap_no_pose_track: '姿态表无独立襟翼轨道（可能合并进机翼蒙皮）',
  flap_node_unmatched: '襟翼节点未匹配到成品 GLB',
  flap_node_variant_shift: '襟翼基名匹配但变体号偏移，旧 resolveNode 可能漏配',
  flap_left_only: '只检到 LEFT 襟翼轨道，RIGHT 未配对或未提供',
  reverse_translation_track_present:
    '反推/反喷轨道带平移，接入反推后有整流罩分离风险',
  reverse_node_name_ground_like:
    '反推节点名混入地面/起落架语义，有状态串扰风险',
  spinner_no_active_track: '当前选择器未找到可活动风扇/螺旋桨',
  spinner_only_still_or_slow: '仅有静止/慢车变体，当前被排除，转子不转',
  spinner_rotation_constant: '转子烘焙轨道为常量，推进时间不会变姿态',
  spinner_axis_world_Y_suspect: '静态世界轴偏 Y（竖直），需网页目视复核',
  spinner_node_unmatched: '转子节点未匹配到成品 GLB',
  spinner_rest_translation_mismatch:
    '转子静止原点与成品节点不一致，可能偏心/分离',
};

const rows = [];
for (const family of source.families) {
  for (const file of family.models) {
    rows.push({
      code: family.code,
      file,
      status: family.status,
      issues: family.issues.join(';'),
      labels: family.issues.map((i) => LABELS[i] || i).join('；'),
      counts: family.counts ? JSON.stringify(family.counts) : '',
    });
  }
}
const familyFiles = new Set(rows.map((r) => r.file));
for (const m of source.missingModels) {
  if (familyFiles.has(m.file)) continue;
  rows.push({
    code: m.code,
    file: m.file,
    status: m.status,
    issues: 'missing_pose',
    labels: LABELS.missing_pose,
    counts: '',
  });
}

const csv = [
  'code,file,status,issues,labels',
  ...rows.map((r) =>
    [
      r.code,
      r.file,
      r.status,
      `"${r.issues.replace(/"/g, '""')}"`,
      `"${r.labels.replace(/"/g, '""')}"`,
    ].join(','),
  ),
].join('\n');
fs.mkdirSync(DOC_DIR, { recursive: true });
fs.writeFileSync(path.join(DOC_DIR, 'animation-symptoms.csv'), csv, 'utf8');

const byIssue = {};
for (const f of source.families)
  for (const issue of f.issues) (byIssue[issue] ||= []).push(f);

const lines = [];
lines.push('# FSLTL 全量动画问题清单（静态审计 + 运行时线索）', '');
lines.push(`生成时间：${source.generatedAt}`);
lines.push(
  `覆盖：${source.summary.families} 个机型族；${rows.length} 个 GLB；缺姿态表 ${source.summary.missingModels} 个。`,
);
lines.push('', '## 一、已定位的全局原因', '');
lines.push(
  '1. **验证台襟翼被跳过**：`__demo_fsltl.html` 每帧 `setState` 传 `skipFlaps: true`，襟翼按钮只驱动 B789 铰链 meta，不驱动 poses 里的襟翼轨道。',
);
lines.push(
  '2. **生产链路没有独立襟翼状态**：`rendering.js` 按离地高度/地速推断襟翼和起落架；近地默认放襟翼，离地收起，所以视觉上像“只有落轮/地面时襟翼才动”。',
);
lines.push(
  '3. **襟翼配对路径偏弱**：起落架/N1 走 `buildRetargetMap` 基名+变体排序重定向；襟翼仍走旧 `resolveNode` 精确/后缀匹配，变体号整体偏移时会漏配。',
);
lines.push(
  '4. **慢车/静止转子分组不干净**：`ROTOR_EXCLUDE` 含 `slow|still`；若动画名带 slow/still 但成品叶片节点名干净，可能只保留部分叶片，同组出现“一部分转、一部分不转”。',
);
lines.push(
  '5. **部分螺旋桨轨道本身是常量**：AT75/AT76/SF34 等烘焙关键帧不随姿态变化，即使节点被识别，矩阵也不会转动。',
);
lines.push(
  '6. **反推轨道带平移**：14 个机型族存在反推/反喷平移轨道，幅度约 0.27–0.87 模型单位；当前代码未主动驱动反推，一旦接入反推状态，整流罩/喷口可能被平移轨道带离发动机。',
);
lines.push(
  '7. **转子轴需区分本地轴和世界轴**：静态审计已按父节点层级把本地四元数轴换算到世界轴；仍偏世界 Y 的机型需在 Cesium 验证台目视确认。',
);

lines.push('', '## 二、按问题汇总机型族', '');
for (const [issue, families] of Object.entries(byIssue).sort()) {
  lines.push(`### ${LABELS[issue] || issue}（${families.length}）`);
  for (const f of families)
    lines.push(
      `- 「${f.code}」：${f.modelCount} 架；代表 ${f.representative || '-'}${f.counts ? `；襟翼 ${f.counts.flapNodes}，风扇 ${f.counts.fanActive}，螺旋桨 ${f.counts.propActive}，排除慢车/静止 ${f.counts.excludedStillSlow}，常量转子 ${f.counts.constantRotors}，世界 Y 可疑 ${f.counts.suspectAxisY}` : ''}`,
    );
  lines.push('');
}

if (runtime.length) {
  lines.push('', '## 三、Cesium 验证台运行时复测样本', '');
  lines.push(
    '矩阵变化判定：直接调用 `driver.setState({flaps:1, gear:0, skipFlaps:false})` 后对比襟翼节点；N1 拉到 1 后等待 400ms 对比转子节点。',
  );
  lines.push('');
  lines.push(
    '| 机型 | 文件 | 姿态节点 | 转子数 | 襟翼节点 | 襟翼变化 | 转子节点 | 转子变化 | 反推节点 | 备注 |',
  );
  lines.push('|---|---|---:|---:|---:|---:|---:|---:|---:|---|');
  for (const r of runtime) {
    const note = r.error
      ? `错误：${r.error}`
      : (r.flapNodes > 0 && r.flapChanged === 0
          ? '襟翼轨道存在但节点未响应'
          : r.flapChanged < r.flapNodes
            ? `襟翼仅 ${r.flapChanged}/${r.flapNodes} 节点响应`
            : '') +
        (r.rotorNodes > 0 && r.rotorChanged === 0
          ? '；转子矩阵未变化'
          : r.rotorChanged < r.rotorNodes
            ? `；转子仅 ${r.rotorChanged}/${r.rotorNodes} 变化`
            : '');
    lines.push(
      `| ${r.code} | ${r.file} | ${r.driverNodes} | ${r.spinnerCount} | ${r.flapNodes} | ${r.flapChanged} | ${r.rotorNodes} | ${r.rotorChanged} | ${r.reverseNodes?.length || 0} | ${note.trim() || '-'} |`,
    );
  }
}

lines.push('## 四、逐机型族明细', '');
for (const f of source.families.sort((a, b) => a.code.localeCompare(b.code))) {
  lines.push(`### ${f.code}（${f.modelCount} 架，${f.status}）`);
  if (f.representative) lines.push(`代表模型：${f.representative}`);
  lines.push(
    `问题：${f.issues.map((i) => LABELS[i] || i).join('；') || '无明显静态症状'}`,
  );
  if (f.counts)
    lines.push(
      `统计：襟翼节点 ${f.counts.flapNodes}，反推节点 ${f.counts.reverseNodes}，活动风扇 ${f.counts.fanActive}，活动螺旋桨 ${f.counts.propActive}，轮胎 ${f.counts.tire}，排除慢车/静止 ${f.counts.excludedStillSlow}，常量转子 ${f.counts.constantRotors}，世界 Y 可疑 ${f.counts.suspectAxisY}，未匹配转子 ${f.counts.unmatched}，原点偏移 ${f.counts.restMismatch}`,
    );
  if (f.samples?.reversers?.length) {
    for (const a of f.samples.reversers)
      lines.push(
        `- 反推轨道「${a.animName}」：最大平移 ${a.maxTranslation.toFixed(4)}；节点 ${a.nodes.map((n) => n.nodeName.split('_anim_').pop()).join('、')}`,
      );
  }
  if (f.samples?.spinners?.length) {
    for (const a of f.samples.spinners.slice(0, 4))
      lines.push(
        `- 转子轨道「${a.animName}」：${a.nodes.map((n) => `${n.productName || n.nodeName} axis=${n.axis || '-'} constant=${n.constantRotation}`).join('；')}`,
      );
  }
  lines.push(`- 文件：${f.models.join('、')}`);
  lines.push('');
}

fs.writeFileSync(
  path.join(DOC_DIR, 'animation-symptoms-report.md'),
  lines.join('\n'),
  'utf8',
);
console.log('rows', rows.length);
console.log('MD', path.join(DOC_DIR, 'animation-symptoms-report.md'));
console.log('CSV', path.join(DOC_DIR, 'animation-symptoms.csv'));
