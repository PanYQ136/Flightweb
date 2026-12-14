/**
 * 近景姿态通道的安全门禁（纯函数，可单测）。
 *
 * FSLTL 的 poses 来自 MSFS 源模型，部分“襟翼/缝翼”轨道实际绑到作动筒、
 * 摇臂或整组机翼：B788/B789 的 node31/32、50/51 相对首帧转 132.6°；
 * A306/B744 的 SLATS 通道里混入 107–124° 的节点。把这种节点当翼面驱动，
 * 会整块拉离机翼。这里按“行程上限 + 成品/源 rest 朝向差”双重门禁，
 * 只保留真正的升力面；宁可不摆，也不留破面。
 */

export const LIFT_TRAVEL_LIMITS = {
  flaps: 90,
  slats: 90,
};
export const LIFT_REST_DELTA_LIMITS = {
  flaps: 10,
  slats: 15,
};

export function liftKindOfChannel(name) {
  const n = String(name || '');
  if (/slat/i.test(n)) return 'slats';
  if (/flap/i.test(n)) return 'flaps';
  return null;
}

/**
 * @param {'flaps'|'slats'} kind
 * @param {number} travelDeg 相对首帧的最大旋转，度
 * @param {number} restDeltaDeg 成品 rest 与源 rest 的朝向差，度
 * @returns {{ safe: boolean, reason: string|null }}
 */
export function liftNodeSafety(kind, travelDeg, restDeltaDeg = 0) {
  const travelLimit = LIFT_TRAVEL_LIMITS[kind];
  const restLimit = LIFT_REST_DELTA_LIMITS[kind];
  if (!Number.isFinite(travelDeg) || travelDeg < 0) {
    return { safe: false, reason: 'bad-travel' };
  }
  if (travelDeg > travelLimit) return { safe: false, reason: 'travel' };
  if (!Number.isFinite(restDeltaDeg)) {
    return { safe: false, reason: 'bad-rest' };
  }
  if (restDeltaDeg > restLimit) return { safe: false, reason: 'rest' };
  return { safe: true, reason: null };
}

/** 扰动/起落架模块的平移行程：相对首帧的最大 3D 位移（米）。 */
export function trackTranslationRangeM(tracks) {
  const tr = tracks && tracks.translation;
  if (!tr || !tr.keys || tr.keys.length < 2) return 0;
  const k0 = tr.keys[0];
  let max = 0;
  for (const k of tr.keys) {
    const dx = (Number(k[1]) || 0) - (Number(k0[1]) || 0);
    const dy = (Number(k[2]) || 0) - (Number(k0[2]) || 0);
    const dz = (Number(k[3]) || 0) - (Number(k0[3]) || 0);
    max = Math.max(max, Math.hypot(dx, dy, dz));
  }
  return max;
}

/** 扰流板/减速板的物理上限。真实全展约 55–70°；90° 已经接近竖直，
 *  超过就不是扰流板；平移 0.55 m 足够覆盖作动筒行程，再大说明绑到了舱门/
 *  翼梁等别的构件。 */
export const SPOILER_MAX_SAFE_DEG = 90;
export const SPOILER_MAX_SAFE_TRANSLATE_M = 0.55;

/** 轨道第一帧与 rest 朝向的夹角。FSLTL 部分通道的 t=0 不是静止姿态：
 *  e170/e190 的 spoilers 起点高 45–57°，直接驱动 0 会让减速板常驻翘起。 */
export function trackStartDeltaDeg(tracks, restQuat) {
  const k = tracks && tracks.rotation && tracks.rotation.keys?.[0];
  if (!k || !Array.isArray(restQuat) || restQuat.length < 4) return null;
  const dot = Math.min(
    1,
    Math.abs(
      k[1] * restQuat[0] +
        k[2] * restQuat[1] +
        k[3] * restQuat[2] +
        k[4] * restQuat[3],
    ),
  );
  return (2 * Math.acos(dot) * 180) / Math.PI;
}

/** 扰流板/减速板：真实全展约 60°，超过 90° 或平移 >0.55 m 判为绑错件。 */
export function spoilerNodeSafety(travelDeg, translateM = 0) {
  if (!Number.isFinite(travelDeg) || travelDeg > SPOILER_MAX_SAFE_DEG) {
    return { safe: false, reason: 'travel' };
  }
  if (
    !Number.isFinite(translateM) ||
    translateM > SPOILER_MAX_SAFE_TRANSLATE_M
  ) {
    return { safe: false, reason: 'translate' };
  }
  return { safe: true, reason: null };
}

/** 起落架：允许翻转 240°，但平移超过 4 m 或 rest 差 >20° 判为绑错件。 */
export function gearNodeSafety(travelDeg, translateM = 0, restDeltaDeg = 0) {
  if (!Number.isFinite(travelDeg) || travelDeg > 240) {
    return { safe: false, reason: 'travel' };
  }
  if (!Number.isFinite(translateM) || translateM > 4) {
    return { safe: false, reason: 'translate' };
  }
  if (!Number.isFinite(restDeltaDeg) || restDeltaDeg > 20) {
    return { safe: false, reason: 'rest' };
  }
  return { safe: true, reason: null };
}
