/**
 * 姿态驱动只读诊断与节点位置快照（供验收脚本与调试面板读取）。
 * 仅通过 cesiumModelNodes.js 兼容适配器读节点名与根空间变换，严禁直访私有字段。
 */
import { Cartesian3, Matrix4 } from 'cesium';
import { modelNodeName, modelNodeTransformToRoot } from './cesiumModelNodes.js';

export function createPoseDiagnostics({
  anims,
  byName,
  spinners,
  spoilerAnims,
  reverserAnims,
  matchGroup,
  poseDropped,
  conflictDropped,
  flapDropped,
  spinnerDropped = [],
  flapBound,
  flapPartsBound,
  slatBound,
  slatPartsBound,
  flapFuzzy,
}) {
  /** 验收用：当前升力面节点矩阵快照（去重，按动画顺序）。 */
  function liftSnapshot() {
    const seen = new Set();
    const out = [];
    for (const a of anims) {
      if (!matchGroup('flaps', a.name) && !matchGroup('slats', a.name))
        continue;
      for (const nd of a.nodes) {
        if (seen.has(nd.node)) continue;
        seen.add(nd.node);
        out.push({
          node: nd.srcName || modelNodeName(nd.node),
          matrix: Array.from(nd.node.matrix || []),
        });
      }
    }
    return out;
  }

  /** 验收用：起落架节点在模型根空间的实际位置，用来判定 gear 极性。 */
  function gearNodePositions() {
    const out = [];
    const seen = new Set();
    for (const a of anims) {
      if (!matchGroup('gear', a.name)) continue;
      for (const nd of a.nodes) {
        if (seen.has(nd.node)) continue;
        seen.add(nd.node);
        const m = modelNodeTransformToRoot(nd.node);
        const p = m ? Matrix4.getTranslation(m, new Cartesian3()) : null;
        out.push({
          node: nd.srcName || modelNodeName(nd.node),
          anim: a.name,
          pos: p
            ? [
                Number(p.x.toFixed(3)),
                Number(p.y.toFixed(3)),
                Number(p.z.toFixed(3)),
              ]
            : null,
        });
      }
    }
    return out;
  }

  return {
    liftSnapshot,
    gearNodePositions,
    get animNames() {
      return [...byName.keys()];
    },
    get nodeCount() {
      return anims.reduce((s, a) => s + a.nodes.length, 0);
    },
    get spinnerCount() {
      return spinners.reduce((s, sp) => s + sp.nodes.length, 0);
    },
    // 旋转类诊断：tire/fan/prop 各自绑定的通道数与节点数（验收脚本用）
    get spinnerStats() {
      const out = {
        tire: { anims: 0, nodes: 0 },
        fan: { anims: 0, nodes: 0 },
        prop: { anims: 0, nodes: 0 },
      };
      for (const sp of spinners) {
        if (!out[sp.kind]) continue;
        out[sp.kind].anims += 1;
        out[sp.kind].nodes += sp.nodes.length;
      }
      return out;
    },
    // 缝翼通道绑定情况（验收用）：实际命中多少条、挂了多少节点
    get flapChannels() {
      return anims
        .filter((a) => matchGroup('flaps', a.name))
        .map((a) => ({ name: a.name, nodes: a.nodes.length, tmax: a.tmax }));
    },
    get slatChannels() {
      return anims
        .filter((a) => matchGroup('slats', a.name))
        .map((a) => ({ name: a.name, nodes: a.nodes.length, tmax: a.tmax }));
    },
    /** 起落架通道绑定情况（验收用）。 */
    get gearChannels() {
      return anims
        .filter((a) => matchGroup('gear', a.name))
        .map((a) => ({ name: a.name, nodes: a.nodes.length, tmax: a.tmax }));
    },
    // 舱门/货舱门通道绑定情况（验收用）
    get doorChannels() {
      return anims
        .filter((a) => matchGroup('doors', a.name))
        .map((a) => ({ name: a.name, nodes: a.nodes.length, tmax: a.tmax }));
    },
    // 机翼弯曲通道绑定情况（验收用）
    get wingFlexChannels() {
      return anims
        .filter((a) => matchGroup('wingFlex', a.name))
        .map((a) => ({ name: a.name, nodes: a.nodes.length, tmax: a.tmax }));
    },
    // 每条旋转通道的明细：名称、类型、节点数、是否慢车兜底
    get spinnerNames() {
      return spinners.map((sp) => ({
        name: sp.name,
        kind: sp.kind,
        nodes: sp.nodes.length,
        slow: !!sp.slow,
      }));
    },
    // 旋转通道绑定的节点名（验收定位用；pos 为 glTF 模型空间坐标）
    get spinnerDetail() {
      return spinners.map((sp) => ({
        name: sp.name,
        kind: sp.kind,
        t0: sp.t0,
        t1: sp.t1,
        nodes: sp.nodes.map((nd) => {
          const m = modelNodeTransformToRoot(nd.node);
          const p = m ? Matrix4.getTranslation(m, new Cartesian3()) : null;
          return {
            name: modelNodeName(nd.node),
            pos: p
              ? [
                  Number(p.x.toFixed(2)),
                  Number(p.y.toFixed(2)),
                  Number(p.z.toFixed(2)),
                ]
              : null,
          };
        }),
      }));
    },
    // 扰流板/反推通道明细（验收用）
    get spoilerChannels() {
      return spoilerAnims.map((a) => ({ name: a.name, nodes: a.nodes.length }));
    },
    get reverserChannels() {
      return reverserAnims.map((a) => ({
        name: a.name,
        nodes: a.nodes.length,
      }));
    },
    // 转向通道明细：模式（loop/span）与轨道时间窗（验收用）
    get steerShapes() {
      return anims
        .filter((a) => a.steerShape)
        .map((a) => ({
          name: a.name,
          mode: a.steerShape.mode,
          t0: a.steerShape.t0,
          t1: a.steerShape.t1,
          nodes: a.nodes.length,
          neutral: a.steerShape.neutral,
          posNorm: a.steerShape.posNorm,
          negNorm: a.steerShape.negNorm,
          restGapDeg: a.steerShape.restGapDeg,
          disabled: a.steerShape.disabled,
          disabledReason: a.steerShape.disabledReason || null,
        }));
    },
    get poseDropped() {
      return poseDropped;
    },
    get conflictDropped() {
      return conflictDropped;
    },
    get spinnerDropped() {
      return spinnerDropped;
    },
    // 襟翼诊断：被剔除的作动筒节点、实际绑定数（验收脚本用）
    get flapDropped() {
      return flapDropped;
    },
    get flapBound() {
      return flapBound;
    },
    // 上者中节点名自带 FLAPS 的部分，即真正的襟翼/后缘件
    get flapPartsBound() {
      return flapPartsBound;
    },
    get slatBound() {
      return slatBound;
    },
    get slatPartsBound() {
      return slatPartsBound;
    },
    // 上者中靠后缀模糊匹配（非同名）绑上的部分
    get flapFuzzy() {
      return flapFuzzy;
    },
  };
}
