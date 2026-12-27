/**
 * FSLTL 近景补充登记：14 个未接机型 + 注册号索引。
 *
 * 由主模块 nearAssets.js 合并；单独成文件是为了不把 63 族清单和注册号
 * 解析逻辑塞进 already-large 的运行时资产模块。所有路径仍受 NEAR_ROOT
 * 白名单约束，不跨模块借资产。
 */
import { readResponseJsonCapped } from '../../../sources/httpBody.js';

const ROOT = '/models/fsltl/';
export const REG_INDEX_MAX_BYTES = 4 * 1024 * 1024;
const OFFICIAL = `${ROOT}official/`;

/** 与已登记 family 共用底模/姿态/锚点的派生型别。 */
export const EXTRA_ALIASES = Object.freeze({
  a306f: 'a306',
  a30bf: 'a30b',
  a321f: 'a321',
  at75f: 'at75',
  b734f: 'b734',
  b737f: 'b737',
  b763f: 'b763',
  b77l: 'b772',
  b77wf: 'b772',
  sf34f: 'sf34',
});

/**
 * 无独立 wide/line 底模、直接用官方 FSLTL_<TYPE>.glb 的族。
 * 姿态表来自 FSLTL 1.7.0 LOD0 源，节点名与官方 GLB 一致。
 */
export const EXTRA_OFFICIAL_TYPES = Object.freeze({
  dhc6: Object.freeze({
    family: 'dhc6',
    liveryMode: 'shader',
    base: `${OFFICIAL}DHC6.glb`,
    anchors: Object.freeze({ bellyM: 1.54, radiusM: 13.3 }),
    liveryReady: true,
    poses: `${ROOT}dhc6.poses.json`,
    /**
     * DHC6 官方 GLB 没有起落架收放动画通道（dhc6.poses.json 只有轮转/转向/
     * 螺旋桨/襟翼），轮腿始终按默认落地姿态悬在机腹下。巡航时按 gear 状态
     * 隐藏整组起落架节点；接地/进近放轮时恢复，避免高空巡航挂轮穿帮。
     */
    gearHideNodes: Object.freeze([
      'Struts.Main',
      'Wheel.L',
      'Wheel.R',
      'Wheel.Front',
      'Struts.Front',
    ]),
    /**
     * DHC6 的 PropBlur_L/R 通道指向无网格的占位节点 PropSpin_*，真正带
     * 螺旋桨几何的是 PropSlow_L/R → Propellers_L/R；旋转类去重时优先保留
     * 慢车通道，否则真实桨叶会被丢弃、巡航时静止成黑块。
     */
    spinnerPreferSlowKinds: Object.freeze(['prop']),
  }),
  p28a: Object.freeze({
    family: 'p28a',
    liveryMode: 'baked',
    base: `${OFFICIAL}P28A.glb`,
    anchors: Object.freeze({ bellyM: 1.19, radiusM: 6.0 }),
    liveryReady: false,
    poses: `${ROOT}p28a.poses.json`,
  }),
  lj25: Object.freeze({
    family: 'lj25',
    liveryMode: 'baked',
    base: `${OFFICIAL}LJ25.glb`,
    anchors: Object.freeze({ bellyM: 0.83, radiusM: 9.4 }),
    liveryReady: false,
    poses: `${ROOT}lj25.poses.json`,
  }),
});

/** B78X 官方底模带完整 B78X 几何；pose 由 787-9 轨道按语义节点重定基生成。 */
export const B78X_TYPE = Object.freeze({
  family: 'b78x',
  liveryMode: 'shader',
  base: `${OFFICIAL}B78X.glb`,
  variants: Object.freeze({
    wide: `${OFFICIAL}B78X.glb`,
    line: `${OFFICIAL}B78X.glb`,
  }),
  anchors: Object.freeze({ bellyM: 4.43, radiusM: 41.4 }),
  liveryReady: true,
  poses: `${ROOT}b78x/b78x.poses.json`,
});

/** E170 旧 wide 底模的 WHEELS 是 7–11m 占位；官方 FSLTL_E170.glb 是正常尺寸。 */
export const E170_TYPE = Object.freeze({
  family: 'e170',
  liveryMode: 'shader',
  base: `${OFFICIAL}E170.glb`,
  variants: Object.freeze({
    wide: `${OFFICIAL}E170.glb`,
    line: `${OFFICIAL}E170.glb`,
  }),
  anchors: Object.freeze({ bellyM: 2.67, radiusM: 21.3 }),
  liveryReady: true,
  poses: `${ROOT}e170/e170.poses.json`,
});

/** E190 与 E170 同批底模；官方 FSLTL_E190.glb + 由 E170 轨道重定基的原生 pose。 */
export const E190_TYPE = Object.freeze({
  family: 'e190',
  liveryMode: 'shader',
  base: `${OFFICIAL}E190.glb`,
  variants: Object.freeze({
    wide: `${OFFICIAL}E190.glb`,
    line: `${OFFICIAL}E190.glb`,
  }),
  anchors: Object.freeze({ bellyM: 2.7, radiusM: 21.7 }),
  liveryReady: true,
  poses: `${ROOT}e190/e190.poses.json`,
});

let REG_INDEX = null;
let SPECIAL_BY_REG = Object.create(null);
let regPromise = null;

const normalizeReg = (value) =>
  String(value || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '');

function adoptRegistrationIndex(index) {
  if (!index || !index.regs) {
    REG_INDEX = null;
    SPECIAL_BY_REG = Object.create(null);
    return null;
  }
  REG_INDEX = index;
  SPECIAL_BY_REG = Object.create(null);
  for (const [rawKey, value] of Object.entries(index.special || {})) {
    // reg-index.json 里同一涂装覆盖多架飞机时会写成「D-ANMW、D-ANMX」这种合并键，
    // 运行时按单个注册号查询，必须把合并键展开成逐注册号的精确索引。
    for (const part of String(rawKey).split(/[、,，;；\s]+/)) {
      const reg = normalizeReg(part);
      if (reg) SPECIAL_BY_REG[reg] = value;
    }
  }
  return REG_INDEX;
}

/** 单测/离线构建注入注册号索引（与 /models/fsltl/reg-index.json 同构）。 */
export function setRegistrationIndex(index) {
  adoptRegistrationIndex(index);
}

/** 注册号 → 航司/机型/特殊涂装；索引未加载时返回 null，调用方回退航司。 */
export function registrationLookup(registration) {
  const reg = normalizeReg(registration);
  if (!reg || !REG_INDEX) return null;
  const hit = REG_INDEX.regs?.[reg];
  const special = SPECIAL_BY_REG[reg] || null;
  if (!Array.isArray(hit) && !special) return null;
  let airline = Array.isArray(hit) ? hit[0] || null : null;
  let type = Array.isArray(hit) ? hit[1] || null : null;
  if (special) {
    // 特殊涂装索引自身就带「机型:涂装码」，regs 缺该注册号时也能反推出
    // 机型与基础航司码（如 A21N:CFG、A320:FHY_FHI → FHY）。
    const [specialType, specialCode] = String(special).split(':');
    if (!type && specialType) type = specialType;
    if (!airline && specialCode && specialCode !== '—') {
      airline = specialCode.split('_')[0] || null;
    }
  }
  return { airline, type, special };
}

/**
 * 启动时拉取注册号反向索引（40,832 个注册号，约 0.96 MB）。
 * 失败不阻塞渲染：selection 仍走 meta.airlineIcao / callsign 回退。
 */
export function loadRegistrationIndex() {
  if (REG_INDEX) return Promise.resolve(REG_INDEX);
  if (regPromise) return regPromise;
  if (typeof fetch !== 'function') return Promise.resolve(null);
  const signal = AbortSignal.timeout(10_000);
  const job = fetch(`${ROOT}reg-index.json`, { signal })
    .then((r) => {
      if (!r?.ok) return null;
      if (
        r.headers &&
        typeof r.headers.get === 'function' &&
        (r.body || typeof r.text === 'function')
      ) {
        return readResponseJsonCapped(r, REG_INDEX_MAX_BYTES, signal);
      }
      return typeof r.json === 'function' ? r.json() : null;
    })
    .then((json) => {
      if (json?.regs) adoptRegistrationIndex(json);
      else regPromise = null;
      return REG_INDEX;
    });
  regPromise = job.catch(() => {
    regPromise = null;
    return null;
  });
  return regPromise;
}

if (typeof window !== 'undefined') loadRegistrationIndex();
