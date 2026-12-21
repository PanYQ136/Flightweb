let cache = null;
let pending = null;

/**
 * B2 铰链族：襟翼/缝翼由 pivot 节点驱动，pose 表不再绑升力面。
 *
 * R21 验收把 a20n 暂时移出：现有 flap-hinges 只覆盖 3 个面板组，
 * 45% 襟翼时副翼/襟翼整流罩之间会露出锯齿状黑缝，冻结在收上位更稳。
 * 等铰链表补齐 A20N 全部后缘面板后再放回，不在本轮硬猜枢轴。
 *
 * 2026-12-21 R25：移出 a306 / a30b / b734 / bcs1 / bcs3。
 * 这 5 族的 flap-hinges.json 旧条目来自 hinge-map.v2.json（maxDeg 超 60° /
 * maxTranslate 超 0.8 m，运行时门禁整族冻结），而它们的 FSLTL 原始姿态表
 * （poses.json）里 FLAPS 通道本身就是带原厂铰链枢轴的旋转/平移轨道，
 * 且节点名与 official 底模逐位一致（liftHit 100%）。解冻后改回姿态驱动：
 * shader 路线改走 official/<TYPE>.glb（UV 与姿态表同源），由 poseDriver
 * 按 flapDriver 之外的 FLAPS 通道驱动；原冻结条目已从 flap-hinges.json 删除。
 * a388 的旧条目同样已删：它在 2026-12-15 就改用 poses/内置动画驱动，
 * 不在本集合内，残留条目只是死数据。
 */
export const HINGE_FLAP_FAMILIES = new Set([
  'a319',
  'a320',
  'a321',
  'a332',
  'a333',
  'a343',
  'a346',
  // 2026-12-21 AT76：4 块后缘襟翼原在 custom_anim_SIM_ON_GROUND_08（node22/23/36/37_anim），
  // 原父节点原点不在铰链上；底模 + AT76_MDA baked + official 已重挂到 FLAP_PIVOT_AT76_*。
  'at76',
  'b733',
  'b737',
  'b738',
  'b739',
  // B744 官方底模没有独立的后缘襟翼网格：FLAPS 通道绑到的是作动筒/
  // 翼面内层，节点旋转在 Cesium 里不可见（2026-12-15 12 面板 pivot 实测
  // 只能把上翼面 spoiler 掀起，不能形成下偏襟翼）。
  // 2026-12-15 已给 B744 官方底模叠加 4 块独立后缘襟翼 pivot
  // （FLAP_PIVOT_B744_R_IN/R_OUT/L_IN/L_OUT），由 flap-hinges.json 驱动。
  'b744',
  // 2026-12-21 B744F 官方底模 + B744F_CAL/CPA 两套 baked 同步叠加
  // B744 同款 4 块 pivot 襟翼（node4 翼面与 B744 node18 几何一致）。
  'b744f',
  'b748',
  'b763',
  'b772',
  'dh8c',
]);

const HINGE_REVISION = '20261221-pivot6';

/** 加载 18 族铰链面板表（public/models/fsltl/flap-hinges.json）。 */
export function loadNearFlapHinges() {
  if (cache) return Promise.resolve(cache);
  if (pending) return pending;
  pending = fetch(`/models/fsltl/flap-hinges.json?v=${HINGE_REVISION}`, {
    signal: AbortSignal.timeout(8000),
  })
    .then((r) => (r.ok ? r.json() : null))
    .then((json) => {
      cache = json;
      return cache;
    })
    .catch(() => null)
    .finally(() => {
      pending = null;
    });
  return pending;
}

export function nearFlapHingeMeta(family, all = cache) {
  return all?.[String(family || '').toLowerCase()] || null;
}
