/**
 * 内置 glTF 动画驱动（a388 涂装专用）。
 *
 * a388 的 baked 涂装 GLB 自带 17 条 glTF 动画（libxplanemp/*），直接给
 * ModelNode.matrix 写绝对 TRS 会打坏 Cesium 的包围球（updateFrustums 抛
 * "Invalid array length"）；改用 Cesium 官方 ModelAnimationCollection：
 * 每条动画用 animationTime 回调把归一化状态映射成局部时间，不碰节点矩阵。
 *
 * 官方依据：Cesium ModelAnimation.animationTime / ModelAnimationCollection.add。
 */
import { clamp01, isFlapChannel, isSlatChannel } from './aircraftPoseCore.js';

export function createBuiltinAnimDriver(model, options = {}) {
  const {
    skipFlaps = false,
    skipLiftDevices = false,
    family = '',
    freezeLiftPercent = false,
  } = options;
  const state = {
    gear: family === 'a388' ? 0 : 1,
    flaps: 0,
    slats: 0,
    spoiler: 0,
    reverser: 0,
    doors: 0,
  };
  const names =
    model?.sceneGraph?.components?.animations?.map((a) => a.name) || [];
  // Cesium 的 ModelAnimationCollection.update 默认要求 frameState.time 变化才会
  // 重新求值（animateWhilePaused=false）；FlightWeb 的演示/回放时钟是暂停的，
  // 不打开这个开关时 animationTime 回调只在第一帧被采样一次，之后起落架/襟翼
  // /反推全部冻结（R25 实测：flapsOverride 0→1 节点矩阵完全不变）。打开后
  // 暂停态也逐帧按回调返回值求值。
  if (model?.activeAnimations) model.activeAnimations.animateWhilePaused = true;
  const targets = new Map();
  const added = [];
  const targetFor = (name) => {
    // 某些 baked 涂装的静止节点本身是破损姿态，只有内置动画 t=0 才是完整机翼；
    // 这类家族保留动画通道但把百分比钉在 0，避免绕开动画后露出默认破面。
    if (freezeLiftPercent && (isFlapChannel(name) || isSlatChannel(name)))
      return 0;
    if (isFlapChannel(name)) return state.flaps;
    if (isSlatChannel(name)) return state.slats;
    if (/speed_brake|spoiler/i.test(name)) return state.spoiler;
    if (/reverser/i.test(name)) return state.reverser;
    if (/door/i.test(name)) return state.doors;
    // 涂装的 gear_ratio：0=收起、1=放下（与运行时 gear 语义一致）。
    // A388 涂装 GLB（libxplanemp）实测 t=1 把起落架沿 -Y 下移 2.43 m，
    // 是放下而非收起；旧注释写反导致巡航放轮、地面收轮。
    // 其余走内置动画的家族沿用旧约定（0=放下、1=收起）。
    if (/gear_ratio|gear_deflection|tire_vertical/i.test(name))
      return family === 'a388' ? state.gear : 1 - state.gear;
    if (/tire_rotation|nws|yoke|engine_rotation/i.test(name)) return 0;
    return 0;
  };
  for (const name of names) {
    if (skipLiftDevices && (isFlapChannel(name) || isSlatChannel(name)))
      continue;
    if (skipFlaps && isFlapChannel(name)) continue;
    try {
      const anim = model.activeAnimations.add({
        name,
        animationTime: () => targets.get(name) ?? 0,
      });
      targets.set(name, 0);
      added.push(anim);
    } catch {
      // 同名动画缺失或 add 失败时跳过，不污染 targets/added/animNames
    }
  }
  function setState({
    gear = family === 'a388' ? 0 : 1,
    flaps = 0,
    slats = null,
    doors = 0,
    spoiler = 0,
    reverser = 0,
  } = {}) {
    state.gear = clamp01(gear);
    state.flaps = clamp01(flaps);
    state.slats = clamp01(slats === null ? flaps : slats);
    state.doors = clamp01(doors);
    state.spoiler = clamp01(spoiler);
    state.reverser = clamp01(reverser);
    for (const name of targets.keys()) targets.set(name, targetFor(name));
  }
  function reset() {
    // 全部动画通道回到时间 0；A388 的 0 表示起落架收起，其余族沿用 0=放下。
    state.gear = family === 'a388' ? 0 : 1;
    state.flaps = 0;
    state.slats = 0;
    state.spoiler = 0;
    state.reverser = 0;
    state.doors = 0;
    for (const name of targets.keys()) targets.set(name, 0);
  }
  /** 验收/调试用：单独驱动升力面百分比（襟翼与缝翼联动）。 */
  function setLiftPercent(percent) {
    const p = clamp01(Number(percent) || 0);
    state.flaps = p;
    state.slats = p;
    for (const name of targets.keys()) targets.set(name, targetFor(name));
  }
  /** 单条动画实际驱动的节点数（未注册成功 = 0，不虚报）。 */
  function nodesOf(name) {
    const a = added.find((x) => x.name === name);
    if (!a) return 0;
    return a.runtimeChannels?.length || 1;
  }
  function getLiftChannels() {
    return [...targets.keys()]
      .filter((name) => isFlapChannel(name) || isSlatChannel(name))
      .map((name) => ({ name, target: targets.get(name) }));
  }
  function getFlapChannels() {
    return getLiftChannels()
      .filter((c) => isFlapChannel(c.name))
      .map((c) => ({
        name: c.name,
        nodes: nodesOf(c.name),
        target: c.target,
      }));
  }
  function getSlatChannels() {
    return getLiftChannels()
      .filter((c) => isSlatChannel(c.name))
      .map((c) => ({
        name: c.name,
        nodes: nodesOf(c.name),
        target: c.target,
      }));
  }
  return {
    setState,
    reset,
    setLiftPercent,
    update() {},
    get animNames() {
      return [...targets.keys()];
    },
    get liftChannels() {
      return getLiftChannels();
    },
    // 与 createPoseDriver 同形的验收字段：让 trackedModelStats 对内置动画
    // 路线也能报出 flapBound/slatBound/flapChannelNames（R25 A388 涂装解冻）。
    // nodes 取 Cesium ModelAnimation.runtimeChannels 数量（一条 flap_ratio 动画
    // 实际带动 11 个转轴节点）；动画未注册成功时返回 0（不虚报），只有已注册
    // 但 Cesium 尚未暴露 runtimeChannels 时才退化为 1。
    get flapChannels() {
      return getFlapChannels();
    },
    get slatChannels() {
      return getSlatChannels();
    },
    get flapBound() {
      return getFlapChannels().length;
    },
    get slatBound() {
      return getSlatChannels().length;
    },
    get nodeCount() {
      return added.reduce(
        (n, a) => n + (a.runtimeChannels ? a.runtimeChannels.length : 0),
        0,
      );
    },
    get animationCount() {
      return added.length;
    },
    get builtin() {
      return true;
    },
    get family() {
      return family;
    },
  };
}
