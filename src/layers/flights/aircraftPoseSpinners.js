/**
 * 持续旋转类（轮胎 / 风扇 / 螺旋桨）通道提取、去重、主导轴过滤与相位更新。
 * 单向依赖 aircraftPoseCore.js 与 cesiumModelNodes.js，不回引 aircraftPose.js。
 */
import { classifySpinner, rotationAxisOf } from './aircraftPoseCore.js';
import { modelNodeName } from './cesiumModelNodes.js';

/**
 * 构建持续旋转类列表。一个节点只交给一条轨道（blur 与 slow 变体常指向同一
 * 节点，叠加会双倍转速）；轮组按多数轴过滤，避免转向件被按滚动轨道甩出。
 */
export function buildPoseSpinners(anims, options = {}) {
  const preferSlowKinds = new Set(
    (options.preferSlowKinds || []).map((k) => String(k).toLowerCase()),
  );
  const spinners = [];
  const claimedNodes = new Set();
  const spinnerDropped = [];
  for (const a of anims) {
    const nodes = [];
    for (const nd of a.nodes) {
      if (claimedNodes.has(nd.node)) {
        if (/wheel|tire/i.test(a.name))
          spinnerDropped.push({
            anim: a.name,
            node: modelNodeName(nd.node),
            why: 'claimed',
          });
        continue;
      }
      const nodeName = modelNodeName(nd.node);
      const kind = classifySpinner(a.name, nodeName);
      if (kind) {
        nodes.push({ ...nd, spinnerKind: kind });
        claimedNodes.add(nd.node);
      } else if (/wheel|tire/i.test(a.name)) {
        spinnerDropped.push({
          anim: a.name,
          node: nodeName,
          why: 'class-none',
        });
      }
    }
    if (nodes.length) {
      // 轨道自带时间窗口（很多族把滚动关键帧放在 tmax 的后半段，如 bcs1/e290
      // 4.1667→8.3333、e75l 8.3333→12.5、at75 100→104.17）。相位必须映射到
      // 这个窗口，否则 0.5 相位落进静止段，轮子看着不动。
      let t0 = 0;
      let t1 = a.tmax || 1;
      for (const nd of nodes) {
        const rk = nd.tracks && nd.tracks.rotation && nd.tracks.rotation.keys;
        if (rk && rk.length > 1) {
          t0 = rk[0][0];
          t1 = rk[rk.length - 1][0];
          break;
        }
      }
      spinners.push({
        name: a.name,
        kind: nodes[0].spinnerKind,
        nodes,
        phase: 0,
        t0,
        t1: t1 > t0 ? t1 : t0 + 1,
        slow: /slow|still/i.test(a.name),
      });
    }
  }
  // 同 kind 既有快转又有慢车变体时默认只留快转，避免两套轨道各转各的。
  // 少数机型（DHC6）的快转 blur 通道指向无网格占位节点，真实桨叶挂在 slow
  // 通道上；此时按族配置优先保留 slow，否则桨叶会被静默丢弃。
  for (const kind of new Set(spinners.map((s) => s.kind))) {
    const preferSlow = preferSlowKinds.has(kind);
    const hasPreferred = spinners.some(
      (s) => s.kind === kind && Boolean(s.slow) === preferSlow,
    );
    if (!hasPreferred) continue;
    for (let i = spinners.length - 1; i >= 0; i--) {
      if (
        spinners[i].kind === kind &&
        Boolean(spinners[i].slow) !== preferSlow
      ) {
        spinnerDropped.push({
          kind,
          name: spinners[i].name,
          why: preferSlow ? 'prefer-slow' : 'prefer-fast',
        });
        spinners.splice(i, 1);
      }
    }
  }
  // 轮组通道里混着前轮转向/舱门节点时（同一 WHEEL_ROLL 组里个别节点绕竖直轴），
  // 按族的多数轴过滤：只保留与主导轴一致的节点，避免转向件被按滚动轨道转 180° 甩出。
  const tires = spinners.filter((s) => s.kind === 'tire');
  const votes = [0, 0, 0];
  for (const sp of tires) {
    for (const nd of sp.nodes) {
      const ax = rotationAxisOf(nd);
      if (!ax) continue;
      const [x, y, z] = ax.map(Math.abs);
      if (x >= y && x >= z) votes[0] += 1;
      else if (y >= z) votes[1] += 1;
      else votes[2] += 1;
    }
  }
  const dom = votes.indexOf(Math.max(...votes));
  for (const sp of tires) {
    sp.nodes = sp.nodes.filter((nd) => {
      const ax = rotationAxisOf(nd);
      return !!ax && Math.abs(ax[dom]) > 0.7;
    });
  }
  for (let i = spinners.length - 1; i >= 0; i -= 1) {
    if (!spinners[i].nodes.length) spinners.splice(i, 1);
  }
  return { spinners, spinnerDropped };
}

/**
 * 每帧推进旋转相位并写节点矩阵。n1 0..1 发动机转速比；groundSpeedMs 地速。
 * 风扇视觉转速取 n1*3 rps、螺旋桨 n1*5（真实转速会频闪混叠，此为可视化取值，
 * 非官方参数）；轮胎按地速/周长滚动，半径取 0.6 m（B789 主轮约 1.2 m 直径）。
 */
export function updatePoseSpinners(
  spinners,
  byName,
  dt,
  { n1 = 0, groundSpeedMs = 0 } = {},
  applyNode,
) {
  for (const sp of spinners) {
    let rps;
    if (sp.kind === 'tire') rps = groundSpeedMs / (2 * Math.PI * 0.6);
    else if (sp.kind === 'prop') rps = n1 * 5;
    else rps = n1 * 3;
    if (rps <= 0) continue;
    sp.phase = (sp.phase + dt * rps) % 1;
    const anim = byName.get(sp.name);
    if (!anim) continue;
    const t = sp.t0 + sp.phase * (sp.t1 - sp.t0);
    for (const nd of sp.nodes) applyNode(nd, t);
  }
}
