import FSLTL_TEXTURES from './fsltlTextures.json' with { type: 'json' };
import FSLTL_LIVERY_TEXTURES from './fsltlLiveryTextures.json' with { type: 'json' };
import FSLTL_BAKED from './fsltlBakedLiveries.json' with { type: 'json' };
import OFFICIAL_BASE_TYPES from './fsltlOfficialBases.json' with { type: 'json' };
import {
  EXTRA_ALIASES,
  EXTRA_OFFICIAL_TYPES,
  B78X_TYPE,
  E170_TYPE,
  E190_TYPE,
  registrationLookup,
} from './fsltlNearExtra.js';
import { HINGE_FLAP_FAMILIES } from './nearFlapHinges.js';

export const NEAR_ROOT = '/models/fsltl/';
/** 已烘好的整机涂装 GLB：UV 与贴图来自同一份 FSLTL 源，直接使用不会错位。 */
export const BAKED_ROOT = '/models/fsltl/baked/';
/**
 * 官方 FSLTL 底模（out/fsltl-baked/FSLTL_<TYPE>.glb）：UV 未被二次转换破坏，
 * 且动画驱动节点名与近景姿态表一致；shader 路线统一改用它，外部贴图按 V 翻转采样。
 */
export const OFFICIAL_BASE_ROOT = '/models/fsltl/official/';

/**
 * 构建期贴图清单（`public/models/fsltl/tex/*.png|*.webp` 的实际文件名）。
 * 运行时先查表再发 URL：缺图不再 404，也不会把 1×1 默认黑图挂到机身上。
 */
const FSLTL_TEXTURE_SET = new Set(FSLTL_TEXTURES);

/** 按 stem 解析清单里的真实贴图文件名；同 stem 时 WebP 优先，兼容保留的 PNG。 */
export function resolveFsltlTexture(stem) {
  const base = String(stem || '').replace(/\.(png|webp)$/i, '');
  if (!base) return null;
  const webp = `${base}.webp`;
  if (FSLTL_TEXTURE_SET.has(webp)) return webp;
  const png = `${base}.png`;
  if (FSLTL_TEXTURE_SET.has(png)) return png;
  return null;
}

/**
 * 航司级变体兜底：很多航司在 FSLTL 只落了一张带后缀的贴图（如
 * a319_SAS_OC、a21n_RZO_TSF、a320_BAW_IAE），没有裸 `${family}_${airline}`。
 * 按 family + 航司码预先聚合，避免每次查不到裸图都扫一遍 2800+ 清单；
 * 排序把 _VTSM 特殊涂装放最后，其余按文件名稳定排序。
 */
const FSLTL_TEXTURE_VARIANTS = (() => {
  const out = new Map();
  for (const file of FSLTL_TEXTURES) {
    const stem = String(file).replace(/\.(webp|png)$/i, '');
    const parts = stem.split('_');
    if (parts.length < 3) continue;
    const key = `${parts[0].toLowerCase()}_${parts[1].toUpperCase()}`;
    const list = out.get(key) || [];
    if (!list.includes(stem)) list.push(stem);
    out.set(key, list);
  }
  for (const list of out.values()) {
    const rank = (stem) => {
      if (/_VTSM$/i.test(stem)) return 100;
      const tail = stem.split('_').pop().toUpperCase();
      // 常见标准涂装后缀优先于 SPECIAL/ONE 等彩绘，避免 SWA 无注册号时
      // 默认落到 Arizona One 这类彩绘；同档再按文件名稳定排序。
      const idx = [
        'NC',
        'VA',
        'OC',
        'BW',
        'SSW',
        'IAE',
        'CFM',
        'WL',
        'SL',
        'W',
        'N',
      ].indexOf(tail);
      return idx >= 0 ? idx : 50;
    };
    list.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  }
  return out;
})();

function normalizeRegistration(value) {
  return String(value || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '');
}

/**
 * 注册号专属贴图：livery-table.json 的「有效注册号 → 本地贴图文件」关系
 * 编译成静态索引（fsltlRegTextures.json）。FSLTL 大量特殊涂装文件名只带
 * 注册号或内部编号（a20n_FFT_316、a21n_CFG_ISLAND、b737_SWA_ARIZONA_ONE），
 * 不查这张表就会退回通用航司贴图甚至白模。
 */
function nearRegTextureStem(textureFamily, airline, registration) {
  const reg = normalizeRegistration(registration);
  if (!reg) return null;
  const key = `${textureFamily.toUpperCase()}:${reg}`;
  const hit = FSLTL_LIVERY_TEXTURES.byReg?.[key];
  if (!hit) return null;
  const stems = Array.isArray(hit) ? hit : [hit];
  if (!stems.length) return null;
  // 同注册号历史/现役两套涂装（如 LN-NIB：NAN 历史 vs NOZ 现役）时，
  // 优先匹配当前航司码对应的贴图，再退非 _VTSM 的现役版本。
  const base = String(airline || '')
    .toUpperCase()
    .split('_')[0];
  if (base) {
    const airlineHit = stems.find((stem) =>
      stem.startsWith(`${textureFamily}_${base}_`),
    );
    if (airlineHit) return airlineHit;
  }
  return stems.find((stem) => !/_VTSM$/i.test(stem)) || stems[0];
}

/**
 * FSLTL 近景总闸（2026-12-08 起接入工程，默认开启）。
 *
 * 背景：FSLTL 机模/涂装已完成 41 族灯位、姿态与涂装链路验收；本次把总闸
 * 打开，让跟随态命中 FSLTL 近景资产。`?fsltl=0` 或 localStorage
 * `fsltl.near=0` 仍可临时回退到旧机模，实机演示出问题不用改代码重发版。
 */
export const FSLTL_NEAR_ENABLED = true;

import { B789_LIVERIES } from './b789LiveryManifest.js';
import { A388_LIVERIES } from './a388LiveryManifest.js';
import { SU95_LIVERIES } from './su95LiveryManifest.js';

const B789 = Object.freeze({
  family: 'b789',
  /**
   * 无涂装底模（去贴图 + 双面材质；双面是必须的，MSFS 机身大量反绕面）
   *
   * 2026-12-06：原先指向 b789-clean.glb，但该文件只有 8 个 mesh / 49 节点，
   * 42 个 gear 姿态节点里只有 11 个存在且全部无 mesh，起落架永远不出现。
   * 改为 tools/make-b789-wide.mjs 从 b789-anim.glb 重烘的 b789-wide.glb：
   * 同一去贴图 + 双面规则，保留全部 73 个 mesh、26 个带几何的 gear 节点，
   * 42/42 姿态节点精确命中，收放已在 Cesium 验证台复测。
   */
  base: `${NEAR_ROOT}b789/b789-wide.glb`,
  /** 带基础涂装 + 108 个可驱动姿态节点的版本（灯光/热浪探针用） */
  anim: `${NEAR_ROOT}b789/b789-anim.glb`,
  /** 实测锚点（GLB bbox）：腹部离原点 4.43 m，包围球半径 47.4 m */
  anchors: Object.freeze({ bellyM: 4.43, radiusM: 47.4 }),
  /** 涂装：每套整机 GLB 由 official/B789.glb（369 节点）+ 对应 1024 图集重烘，贴图内嵌 */
  liveryReady: true,
  /** 姿态烘焙表：nodeNN_anim_* → simvar 映射 */
  poses: `${NEAR_ROOT}b789/b789.poses.json`,
  /** 已接入的 FSLTL-Liveries 涂装（航司 ICAO → GLB），清单见 liveryManifest.js */
  liveries: B789_LIVERIES,
});

function shaderType(family, bellyM, radiusM) {
  return Object.freeze({
    family,
    liveryMode: 'shader',
    base: `${NEAR_ROOT}${family}/${family}-wide.glb`,
    variants: Object.freeze({
      wide: `${NEAR_ROOT}${family}/${family}-wide.glb`,
      line: `${NEAR_ROOT}${family}/${family}-line.glb`,
    }),
    anchors: Object.freeze({ bellyM, radiusM }),
    liveryReady: true,
    /**
     * 姿态烘焙表（tools/fsltl-poses-batch.ps1 从源 glTF 动画烘焙）。
     * 运行时由 aircraftPose.js 采样后写 ModelNode.matrix，不播 glTF 内置动画。
     * 缺失时该机型无姿态动画（静止），不影响渲染。
     */
    poses: `${NEAR_ROOT}${family}/${family}.poses.json`,
  });
}

/**
 * 真贴图机型：每套涂装一份 GLB，材质里挂对应航司 PNG。
 * A388 的机身/机翼是 A/B 两张 2K 底图，SU95 是 FUSE/ENGINE 两张；
 * 不能用单张 sampler2D 的 shader 路线，必须走 glTF 原生多材质贴图。
 */
function texturedType(family, bellyM, radiusM, liveries) {
  return Object.freeze({
    family,
    liveryMode: 'baked',
    base: `${NEAR_ROOT}${family}/${family}-wide.glb`,
    variants: Object.freeze({
      wide: `${NEAR_ROOT}${family}/${family}-wide.glb`,
      line: `${NEAR_ROOT}${family}/${family}-line.glb`,
    }),
    anchors: Object.freeze({ bellyM, radiusM }),
    liveryReady: true,
    textured: true,
    liveries,
    poses: `${NEAR_ROOT}${family}/${family}.poses.json`,
  });
}

const TEXTURED_TYPES = Object.freeze({
  a388: texturedType('a388', 3.88, 54.1, A388_LIVERIES),
  su95: texturedType('su95', 0.26, 20.6, SU95_LIVERIES),
});

const SHADER_TYPES = Object.freeze({
  a320: shaderType('a320', 2.77, 25.5),
  b738: shaderType('b738', 1.82, 26.9),
  a20n: shaderType('a20n', 2.92, 25.9),
  a321: shaderType('a321', 2.77, 28),
  a319: shaderType('a319', 2.77, 24.1),
  a333: shaderType('a333', 4.24, 43.8),
  a359: shaderType('a359', 3.17, 46.4),
  at76: shaderType('at76', 1.48, 19.1),
  b737: shaderType('b737', 1.82, 24.7),
  a332: shaderType('a332', 4.24, 42.1),
  // e190 与 e170 同批底模问题，暂移除（理由见 md11f 下方注释）。
  // e190: shaderType('e190', 1.86, 23.2),
  dh8d: shaderType('dh8d', 3.29, 21.8),
  b763: shaderType('b763', 3.54, 36.4),
  b788: shaderType('b788', 4.43, 41.4),
  at75: shaderType('at75', 1.48, 19.1),
  b772: shaderType('b772', 4.1, 44.8),
  b739: shaderType('b739', 1.82, 27.7),
  a343: shaderType('a343', 3.67, 43.8),
  bcs3: shaderType('bcs3', 1.49, 25.9),
  md11f: shaderType('md11f', 3.43, 40.3),
  // e170/e190 暂移除：wide 底模的 "WHEELS FRONT/REAR" 是 7–11 m 的立方体占位
  // （LOD0 转换产物，见 2026-12-06 起落架审计），一显示就是机身旁边一个大方盒，
  // 起落架收放再正确也无法满足"不穿模"，等重新烘焙底模后再接回。
  // e170: shaderType('e170', 3.5, 20.7),
  a346: shaderType('a346', 4.7, 49.3),
  b748: shaderType('b748', 3.51, 51.1),
  crj7: shaderType('crj7', 1.25, 19.9),
  at45: shaderType('at45', 1.4, 16.6),
  dh8c: shaderType('dh8c', 3.27, 18.8),
  e170: E170_TYPE,
  b733: shaderType('b733', 1.77, 22.1),
  b744: shaderType('b744', 3.3, 47.9),
  b78x: shaderType('b78x', 3.67, 45.8),
  at46: shaderType('at46', 1.4, 16.6),
  sf34: shaderType('sf34', 1.97, 15.7),
  bcs1: shaderType('bcs1', 1.49, 24.7),
  e290: shaderType('e290', 0.1, 25.1),
  e75l: shaderType('e75l', 1.88, 21.8),
  b734: shaderType('b734', 1.77, 23.3),
  a306: shaderType('a306', 4.19, 35.2),
  crjx: shaderType('crjx', 1.05, 23.5),
  a30b: shaderType('a30b', 4.19, 34.9),
});

/**
 * 派生型别（同一机体底模、不同 FSLTL 目录/贴图前缀）。
 *
 * 国内/港澳台 183 个涂装包里，A21N、B77W、B77LF、B748F、B744F、B733F、
 * B738F、A332F、A333F、E190 共 40 个包原先因为 NEAR_TYPES 没有对应
 * family 而完全进不了近景。这里把它们挂到最接近的同族底模上：
 *   - 底模/姿态/锚点复用 baseFamily；
 *   - 贴图仍按自己的 family 前缀查找（如 b77w_AAL.png）。
 * 这是“先接进来”的近似，不改变原底模几何；后续有源模型再逐族替换。
 */
/**
 * 官方底模与 wide 底模节点序号不一致的派生型别，必须使用按官方 GLB 源
 * LOD0 重新烘焙的 poses；复用同族 poses 会出现 0 命中、起落架不绑。
 */
const ALIAS_POSES = Object.freeze({
  a306f: `${NEAR_ROOT}a306f.poses.json`,
  at75f: `${NEAR_ROOT}at75f.poses.json`,
  b763f: `${NEAR_ROOT}b763f.poses.json`,
  b77l: `${NEAR_ROOT}b77l.poses.json`,
  b77wf: `${NEAR_ROOT}b77wf.poses.json`,
  a21n: `${NEAR_ROOT}a21n.poses.json`,
  a30bf: `${NEAR_ROOT}a30bf.poses.json`,
  a321f: `${NEAR_ROOT}a321f.poses.json`,
  b734f: `${NEAR_ROOT}b734f.poses.json`,
  b737f: `${NEAR_ROOT}b737f.poses.json`,
  b77w: `${NEAR_ROOT}b77w.poses.json`,
  b77lf: `${NEAR_ROOT}b77lf.poses.json`,
  b748f: `${NEAR_ROOT}b748f.poses.json`,
  b744f: `${NEAR_ROOT}b744f.poses.json`,
  b733f: `${NEAR_ROOT}b733f.poses.json`,
  b738f: `${NEAR_ROOT}b738f.poses.json`,
  a332f: `${NEAR_ROOT}a332f.poses.json`,
  a333f: `${NEAR_ROOT}a333f.poses.json`,
});

/**
 * 官方 GLB 里用 Asobo 通用名承载的升力面通道。
 *
 * 这些通道不是“没有动画”，而是名字里没有 flap/slat：A321F/A21N 的襟翼是
 * `SIM_ON_GROUND_05`、缝翼是 `SIM_ON_GROUND_09`；B737F/B738F/B733F 的
 * 襟翼组是 `SIM_ON_GROUND_03`；B763F 是 06/07；B748F 是 05。
 * 通道里的节点本身就是带 quaternion 的铰链 pivot（部分为蒙皮骨），
 * 只需把语义接回 flaps/slats，不能再用 onGround 整组驱动。
 */
export const LIFT_POSE_GROUPS = Object.freeze({
  // 2026-12-21 A20N：不在 HINGE_FLAP_FAMILIES（铰链表只覆盖 3 块面板，45%
  // 时露锯齿黑缝），此前两个升力通道都没映射 → 襟翼永远收上。a20n.poses.json
  // 里 ON_GROUND_05 是 10 节点 38°/0.41m 的 Fowler 襟翼（与 A21N 同源），
  // 映射为 flaps 走姿态驱动（liftNodeSafety 逐节点门禁仍生效）；缝翼通道
  // ON_GROUND_06 拆成主组 4 节点 + 6 条单节点变体，暂不映射，避免误驱动。
  a20n: {
    flaps: ['custom_anim_SIM_ON_GROUND_05'],
    slats: [],
  },
  a321f: {
    flaps: ['custom_anim_SIM_ON_GROUND_05'],
    slats: ['custom_anim_SIM_ON_GROUND_09'],
  },
  a21n: {
    flaps: ['custom_anim_SIM_ON_GROUND_05'],
    slats: ['custom_anim_SIM_ON_GROUND_09'],
  },
  at75f: { flaps: ['custom_anim_SIM_ON_GROUND_08'], slats: [] },
  b733f: { flaps: ['custom_anim_SIM_ON_GROUND_03'], slats: [] },
  b737f: { flaps: ['custom_anim_SIM_ON_GROUND_03'], slats: [] },
  b738f: { flaps: ['custom_anim_SIM_ON_GROUND_03'], slats: [] },
  b763f: {
    flaps: ['custom_anim_SIM_ON_GROUND_06'],
    slats: ['custom_anim_SIM_ON_GROUND_07'],
  },
  b748f: { flaps: ['custom_anim_SIM_ON_GROUND_05'], slats: [] },
  b77lf: {
    flaps: [
      'custom_anim_TRAILING_EDGE_FLAPS_LEFT_PERCENT_05',
      'custom_anim_TRAILING_EDGE_FLAPS_LEFT_PERCENT_06',
    ],
    slats: [],
  },
  a333f: { flaps: ['custom_anim_00'], slats: [] },
});

export function liftPoseGroupsFor(family) {
  return LIFT_POSE_GROUPS[String(family || '').toLowerCase()] || null;
}

function aliasType(
  family,
  baseFamily,
  textureFamily = family,
  poseOverride = null,
) {
  const base = SHADER_TYPES[baseFamily];
  if (!base) throw new Error(`aliasType: unknown base ${baseFamily}`);
  return Object.freeze({
    ...base,
    family,
    textureFamily,
    poses: poseOverride || base.poses,
    aliasOf: baseFamily,
  });
}

const ALIAS_TYPES = Object.freeze({
  ...Object.fromEntries(
    Object.entries(EXTRA_ALIASES).map(([family, base]) => [
      family,
      aliasType(family, base, family, ALIAS_POSES[family] || null),
    ]),
  ),
  a21n: aliasType('a21n', 'a321', 'a21n', ALIAS_POSES.a21n),
  b77w: aliasType('b77w', 'b772', 'b77w', ALIAS_POSES.b77w),
  b77lf: aliasType('b77lf', 'b772', 'b77lf', ALIAS_POSES.b77lf),
  b748f: aliasType('b748f', 'b748', 'b748f', ALIAS_POSES.b748f),
  b744f: aliasType('b744f', 'b744', 'b744f', ALIAS_POSES.b744f),
  b733f: aliasType('b733f', 'b733', 'b733f', ALIAS_POSES.b733f),
  b738f: aliasType('b738f', 'b738', 'b738f', ALIAS_POSES.b738f),
  a332f: aliasType('a332f', 'a332', 'a332f', ALIAS_POSES.a332f),
  a333f: aliasType('a333f', 'a333', 'a333f', ALIAS_POSES.a333f),
});

export const NEAR_MODULE = Object.freeze({
  id: 'near',
  scope: 'follow',
  root: NEAR_ROOT,
  allowPrefixes: Object.freeze([NEAR_ROOT]),
  types: Object.freeze({
    b789: B789,
    ...TEXTURED_TYPES,
    ...SHADER_TYPES,
    ...EXTRA_OFFICIAL_TYPES,
    b78x: B78X_TYPE,
    e190: E190_TYPE,
    ...ALIAS_TYPES,
  }),
});

/**
 * 型别码 → 可驱动的近景家族。
 *
 * 货运/子型（A306F、A21N、B77W 等）在 NEAR_MODULE 里各有官方底模条目，
 * 但官方 GLB 的节点编号不含 B2 铰链 pivot；把它们统一折到 `type.family`
 * 指向的宽体/基础家族，才能共用同一套 hinge/pose 通道。只做一层折叠，
 * 且要求目标家族确实有近景资产。
 */
export function nearCanonicalFamily(family) {
  const key = String(family || '').toLowerCase();
  const type = NEAR_MODULE.types[key];
  const canonical = String(type?.aliasOf || type?.family || key).toLowerCase();
  if (!canonical || canonical === key) return key;
  return NEAR_MODULE.types[canonical] && hasNearAssets(canonical)
    ? canonical
    : key;
}

/** 机型底模；`variant: 'anim'` 取可驱动姿态版本，'wide'/'line' 取着色器版式。 */
export function nearModelUrl(family, variant = 'base') {
  if (!FSLTL_NEAR_ENABLED) return null;
  const type = NEAR_MODULE.types[family];
  if (!type) return null;
  if (variant === 'base') return type.base || null;
  if (variant === 'anim') return type.anim || null;
  return type.variants?.[variant] || type.base || null;
}

/**
 * 涂装码归一：FSLTL 有大量变体后缀（_VA 虚拟航司 / _VTSM 特殊涂装 / _NC 新涂装 /
 * _100 / _2 / _BL / _FREDDIE / _INDEPENDENCE），真实航班只会带基础 ICAO 码，
 * 因此先精确匹配，再按「去后缀 → 取首段」两级回退。
 */
function liveryCandidates(airline) {
  const code = String(airline || '').toUpperCase();
  if (!code) return [];
  const base = code.split('_')[0];
  return [code, base];
}

/** 注册号精确特殊涂装：返回 { type, code }，索引未命中返回 null。 */
function specialLivery(registration) {
  const special = registrationLookup(registration)?.special;
  if (!special) return null;
  const [type, code] = String(special).split(':');
  return type && code ? { type: type.toUpperCase(), code } : null;
}

/** 注册号专属涂装命中已烘焙整机表：byReg 给出同机型贴图代号且清单里有该 GLB 时返回 URL。 */
function nearRegBakedLivery(table, family, registration) {
  const reg = normalizeRegistration(registration);
  if (!reg || !table) return null;
  const familyName = String(family || '').toLowerCase();
  const hit =
    FSLTL_LIVERY_TEXTURES.byReg?.[`${familyName.toUpperCase()}:${reg}`];
  const stems = Array.isArray(hit) ? hit : [hit].filter(Boolean);
  const prefix = `${familyName}_`;
  for (const stem of stems) {
    const s = String(stem || '');
    if (!s.startsWith(prefix)) continue;
    const code = s.slice(prefix.length);
    if (table[code]) return table[code];
  }
  return null;
}

/** 机型 + 航司涂装；注册号专属整机/特殊涂装优先，该航司没做就返回 null。 */
export function nearLiveryUrl(family, airline, registration) {
  if (!FSLTL_NEAR_ENABLED) return null;
  const type = NEAR_MODULE.types[family];
  if (!type) return null;
  const table = type.liveries || {};
  // byReg 能区分同航司多套注册号专属涂装（如 B789 的 ANZ_BL / QFA_100 /
  // LOT_INDEPENDENCE / RXI_INDIGO / QFA_2），优先于 reg-index 的通用航司码。
  const regBaked = nearRegBakedLivery(
    table,
    type.family || family,
    registration,
  );
  if (regBaked) return regBaked;
  const special = specialLivery(registration);
  if (
    special &&
    special.type === String(type.family || family).toUpperCase() &&
    table[special.code]
  ) {
    return table[special.code];
  }
  for (const key of liveryCandidates(airline)) {
    if (table[key]) return table[key];
  }
  // 变体后缀：QFA_100 这类，用 前缀 精确到变体表
  const code = String(airline || '').toUpperCase();
  if (code) {
    const hit = Object.keys(table).find(
      (k) => k.split('_')[0] === code || k === `${code}_NC`,
    );
    if (hit) return table[hit];
  }
  return null;
}

/** 该机型的涂装实现方式：'baked'（每航司一份 GLB）/ 'shader'（运行时按配色换色）。 */
export function nearLiveryMode(family) {
  return NEAR_MODULE.types[family]?.liveryMode || 'baked';
}

/** 起落架缺少动画通道、需在收轮态整组隐藏的节点名（DHC6）。 */
export function nearGearHideNodes(family) {
  return NEAR_MODULE.types[family]?.gearHideNodes || null;
}

/** 旋转通道去重时需要优先保留慢车轨道的类别（DHC6 的真实桨叶在 PropSlow）。 */
export function nearSpinnerPreferSlowKinds(family) {
  return NEAR_MODULE.types[family]?.spinnerPreferSlowKinds || null;
}

/** B77L（客机）与 B77LF（777F 货机）共用 ICAO B77L，贴图前缀分两套。 */
const FSLTL_TEXTURE_FAMILY_FALLBACKS = Object.freeze({
  b77l: Object.freeze(['b77lf']),
  b77lf: Object.freeze(['b77l']),
});

/**
 * 真涂装贴图地址：`/models/fsltl/tex/<family>_<CODE>.webp`（未转换的保留 `.png`）。
 *
 * 由 tools/build-livery-textures.mjs 从 FSLTL-Liveries 的 DDS 批量转出（512²）。
 * 文件名里的机型段用 family（都是小写），与 FSLTL 目录名 `FSLTL_<TYPE>_<CODE>` 对齐。
 * 找不到时返回 null，渲染层回退白模，不跨模块借远景贴图。
 */
export function nearLiveryTexUrl(family, airline, registration) {
  if (!FSLTL_NEAR_ENABLED) return null;
  const type = NEAR_MODULE.types[family];
  if (!type) return null;
  const textureFamily = String(type.textureFamily || family).toLowerCase();
  const families = FSLTL_TEXTURE_FAMILY_FALLBACKS[textureFamily]
    ? [textureFamily, ...FSLTL_TEXTURE_FAMILY_FALLBACKS[textureFamily]]
    : [textureFamily];
  for (const tf of families) {
    const hit = nearLiveryTexUrlForFamily(
      tf,
      type,
      family,
      airline,
      registration,
    );
    if (hit) return hit;
  }
  return null;
}

function nearLiveryTexUrlForFamily(
  textureFamily,
  type,
  family,
  airline,
  registration,
) {
  const reg = normalizeRegistration(registration);
  // 注册号专属贴图（含按注册号分发的特殊涂装）优先于航司通用贴图与
  // reg-index 的通用 special 码，避免 a21n_CFG_ISLAND 被 a21n_CFG 顶掉。
  const regFile = resolveFsltlTexture(
    nearRegTextureStem(textureFamily, airline, reg),
  );
  if (regFile) return `${NEAR_ROOT}tex/${regFile}`;
  const special = specialLivery(registration);
  if (special && special.type === String(type.family || family).toUpperCase()) {
    const specialFile = resolveFsltlTexture(`${textureFamily}_${special.code}`);
    if (specialFile) return `${NEAR_ROOT}tex/${specialFile}`;
  }
  const code = String(airline || '').toUpperCase();
  if (!code) return null;
  // 注册号级变体（如 a21n_AIZ_4X-AGH.webp）：同航司不同机尾号各有独立涂装时，
  // 先按 <family>_<航司>_<注册号> 精确命中，再走通用航司回退。
  if (/^[A-Z0-9]{3}$/.test(code) && reg) {
    const regFileByRule = resolveFsltlTexture(
      `${textureFamily}_${code}_${reg}`,
    );
    if (regFileByRule) return `${NEAR_ROOT}tex/${regFileByRule}`;
  }
  // 精确 → 去后缀，两级回退（与 liveryCandidates 同口径）。先让
  // AAN_VA/AIC_VTI 这类带变体后缀的航司命中真实贴图，再退回基名。
  const exactFile = resolveFsltlTexture(`${textureFamily}_${code}`);
  if (exactFile) return `${NEAR_ROOT}tex/${exactFile}`;
  const base = code.split('_')[0];
  // 构建期清单先行判定：只有真实存在的贴图才发 URL，避免 404 后挂到
  // Cesium 的 1×1 默认贴图（表现为整机灰黑，而不是白模）。
  const file = resolveFsltlTexture(`${textureFamily}_${base}`);
  if (file) return `${NEAR_ROOT}tex/${file}`;
  // 航司码与 FSLTL 贴图前缀不一致的别名（如 EDV→crj7_DAL、RKT→b738_TEJ2_VA、
  // AFR→e170_HOP）：只收录涂装表里无歧义的一对一映射，避免白模。
  const aliasStem =
    FSLTL_LIVERY_TEXTURES.byAirline?.[`${textureFamily.toUpperCase()}:${base}`];
  if (aliasStem) {
    const aliasFile = resolveFsltlTexture(aliasStem);
    if (aliasFile) return `${NEAR_ROOT}tex/${aliasFile}`;
  }
  // FSLTL 对同一航司常用 _NC/_VA 等变体后缀落盘；基础码没有裸图时按
  // 固定顺序兜底，避免 ACA/B77L 这类只有 _NC 的航司被误判成“无涂装”
  // 而退回白模。_VTSM 属于特殊涂装，UV 可能对应不同机身，暂不兜底。
  for (const suffix of ['_NC', '_VA']) {
    const variant = resolveFsltlTexture(`${textureFamily}_${base}${suffix}`);
    if (variant) return `${NEAR_ROOT}tex/${variant}`;
  }
  // 其余航司只落了单张后缀贴图（如 a319_SAS_OC、a21n_RZO_TSF、
  // a320_BAW_IAE）；取非 _VTSM 的首张，至少不再整机白模。
  const variants = FSLTL_TEXTURE_VARIANTS.get(
    `${textureFamily}_${base.toUpperCase()}`,
  );
  if (variants?.length) {
    const variantFile = resolveFsltlTexture(variants[0]);
    if (variantFile) return `${NEAR_ROOT}tex/${variantFile}`;
  }
  return null;
}

/**
 * 铰链族里宽体成品件蒙皮/UV 破损、但官方底模几何完整的机型。
 * 这些机型宁可失去 B2 铰链驱动，也不能把破面渲染给用户。
 */
const OFFICIAL_GEOMETRY_OVERRIDES = new Set(['b744', 'b744f', 'a320']);

/**
 * 官方底模缓存版本：文件同 URL 时浏览器会按 max-age 缓存一小时，重烘后
 * 验收页面仍会拿到旧 GLB。只给真正重烘过的族加 query，不污染其他机型。
 */
const OFFICIAL_BASE_REVISION = Object.freeze({
  B744: '20261215-flap2',
  // 2026-12-21 AT76 官方底模补 4 块 pivot 襟翼（FLAP_PIVOT_AT76_*）
  AT76: '20261221-flap',
});

/**
 * 已烘好的整机涂装 GLB：`/models/fsltl/baked/<TYPE>_<CODE>.glb`。
 *
 * 这些文件是 `out/fsltl-baked` 里按 FSLTL 源模型 + 同源图集烘出的整机，
 * UV 与贴图天然对齐，起落架/襟翼节点名也保留；只要命中就优先走它们，
 * 不再用「底模 + 外部 PNG」的 shader 路线去猜 UV。
 *
 * 清单 `fsltlBakedLiveries.json` 是构建期扫描实际文件生成的，没列出的
 * 航司不会发 URL，避免 404 后整机回退。
 */
export function nearOfficialBaseUrl(family) {
  if (!FSLTL_NEAR_ENABLED) return null;
  const type = NEAR_MODULE.types[family];
  if (!type) return null;
  // B2 铰链族的 pivot/翼面父节点只存在于 wide 成品件；官方底模是另一套
  // 节点编号，切回官方会丢失铰链驱动。破损严重的机型单独放行。
  if (HINGE_FLAP_FAMILIES.has(String(family || '').toLowerCase())) {
    if (!OFFICIAL_GEOMETRY_OVERRIDES.has(String(family || '').toLowerCase())) {
      return null;
    }
  }
  return nearOfficialBaseAnyUrl(family);
}

/**
 * 仅按官方底模是否存在返回 URL，不看铰链族限制。
 * 用于 shader 涂装路线：wide 底模的 UV 与 FSLTL 外部贴图不匹配（实测
 * b738-wide + b738_AAL.webp 整机近纯白），官方底模 + V 翻转采样才能
 * 正确显示真涂装。涂装正确优先于铰链驱动；有 baked 整机的航司仍走 baked。
 */
export function nearOfficialBaseAnyUrl(family) {
  if (!FSLTL_NEAR_ENABLED) return null;
  const type = NEAR_MODULE.types[family];
  if (!type) return null;
  const code = String(type.family || family).toUpperCase();
  if (!OFFICIAL_BASE_TYPES.includes(code)) return null;
  const revision = OFFICIAL_BASE_REVISION[code];
  return `${OFFICIAL_BASE_ROOT}${code}.glb${revision ? `?v=${revision}` : ''}`;
}

export function nearBakedLiveryUrl(family, airline, registration) {
  if (!FSLTL_NEAR_ENABLED) return null;
  const type = NEAR_MODULE.types[family];
  const code = String(airline || '').toUpperCase();
  if (!type || !code) return null;
  const typeCode = String(type.family || family).toUpperCase();
  const list = FSLTL_BAKED[typeCode];
  if (!Array.isArray(list) || !list.length) return null;
  // 注册号级特殊涂装优先：只认同机型且 baked 清单里真实存在的包。
  const special = nearSpecialBakedLiveryUrl(family, registration);
  if (special) return special;
  // 特殊涂装没有 baked 包、但已有专属 shader 贴图（如 B-5159 → CXA_AIR-ROAD）时，
  // 不能退回同航司的通用 baked 整机，否则会盖掉专属涂装贴图。
  const specialRaw = registrationLookup(registration)?.special;
  if (specialRaw) {
    const [specialType] = String(specialRaw).split(':');
    if (
      specialType === typeCode &&
      nearLiveryTexUrl(family, airline, registration)
    ) {
      return null;
    }
  }
  const base = code.split('_')[0];
  const hit =
    list.find((item) => item === code) ||
    list.find((item) => item.split('_')[0] === base);
  if (!hit) return null;
  return `${BAKED_ROOT}${typeCode}_${hit}.glb`;
}

/**
 * 注册号绑定的特殊涂装（如 A359_CSC_PANDA）：这类包不能按航司 PNG
 * 图集替换，否则特殊涂装会被普通航司涂装顶掉。
 */
export function nearSpecialBakedLiveryUrl(family, registration) {
  if (!FSLTL_NEAR_ENABLED) return null;
  const type = NEAR_MODULE.types[family];
  if (!type) return null;
  const typeCode = String(type.family || family).toUpperCase();
  const list = FSLTL_BAKED[typeCode];
  if (!Array.isArray(list) || !list.length) return null;
  const special = registrationLookup(registration)?.special;
  if (!special) return null;
  const [specialType, specialCode] = special.split(':');
  if (specialType !== typeCode || !list.includes(specialCode)) return null;
  return `${BAKED_ROOT}${typeCode}_${specialCode}.glb`;
}

/** SF34/SF34F 使用官方重烘底模；早期 CSL 备用整机副本已清理。 */
export function isSf34Family(family) {
  const code = String(family || '').toLowerCase();
  return code === 'sf34' || code === 'sf34f';
}

/** 该机型是否已具备近景资产（决定跟随态能否升级）。 */
export function hasNearAssets(family) {
  return Boolean(NEAR_MODULE.types[family]);
}

/** 姿态表缓存版本：与 OFFICIAL_BASE_REVISION 同步，避免重烘后被旧 JSON 顶掉。 */
const POSE_REVISION = Object.freeze({
  b744: '20261215-flap2',
});

/** 姿态烘焙表地址（无则返回 null，调用方按"无动画"处理）。 */
export function nearPosesUrl(family) {
  if (!FSLTL_NEAR_ENABLED) return null;
  const url = NEAR_MODULE.types[family]?.poses || null;
  const revision = POSE_REVISION[String(family || '').toLowerCase()];
  return url && revision ? `${url}?v=${revision}` : url;
}

/**
 * 涂装 GLB 专用姿态表。
 * A388 的 32 套 baked 涂装节点名是 libxplanemp/controls/*，与底模
 * custom_anim_* 命名不同，必须按涂装自己的动画通道生成同名姿态表。
 *
 * B789 涂装 GLB 由 official/B789.glb（369 节点）重烘，节点编号/动画后缀与
 * b789-wide.glb（b789-anim.glb，352 节点）不同，不能复用族级 b789.poses.json；
 * 使用按世界坐标与语义通道重映射到 official 节点名的 b789-livery.poses.json。
 *
 * 其余家族（如 SU95）没有逐涂装姿态表，返回 null，由调用方回落族级姿态表。
 */
const LIVERY_POSES_OVERRIDE = Object.freeze({
  b789: `${NEAR_ROOT}b789/b789-livery.poses.json`,
});
const PER_LIVERY_POSES_FAMILIES = new Set(['a388']);

export function liveryPosesUrl(liveryUrl, family) {
  if (!FSLTL_NEAR_ENABLED || !liveryUrl) return null;
  if (!/\.glb$/i.test(liveryUrl)) return null;
  const code = String(family || '').toLowerCase();
  const override = LIVERY_POSES_OVERRIDE[code];
  if (override) return override;
  if (!PER_LIVERY_POSES_FAMILIES.has(code)) return null;
  return liveryUrl.replace(/\.glb$/i, '.poses.json');
}

/** 近景机型锚点（腹部/半径），供渲染层按真实尺寸摆位。 */
export function nearAnchors(family) {
  return NEAR_MODULE.types[family]?.anchors || null;
}

/** 近景涂装是否已可用（底模 + 该航司有喷绘文件）。 */
export function nearLiveryReady(family, airline, registration) {
  const type = NEAR_MODULE.types[family];
  if (!type || type.liveryReady !== true) return false;
  // 着色器路线：颜色在运行时按航司配色表调，任何航司（含未知）都能出图，恒可用。
  if (type.liveryMode === 'shader') return true;
  return Boolean(nearLiveryUrl(family, airline, registration));
}

/** 已接入的涂装数量（验收/自检用）。 */
export function nearLiveryCount(family) {
  const type = NEAR_MODULE.types[family];
  return type ? Object.keys(type.liveries || {}).length : 0;
}

/**
 * 跟随态近景总开关。`FSLTL_NEAR_ENABLED=false` 时恒关；总闸打开后仍支持
 * `?fsltl=0` 或 localStorage `fsltl.near=0` 临时回退，实机演示出问题时
 * 不用改代码重发版。
 */
export function isNearTierEnabled() {
  if (!FSLTL_NEAR_ENABLED) return false;
  try {
    if (typeof location !== 'undefined') {
      const q = new URLSearchParams(location.search).get('fsltl');
      if (q === '0' || q === 'off') return false;
    }
    if (
      typeof localStorage !== 'undefined' &&
      localStorage.getItem('fsltl.near') === '0'
    )
      return false;
  } catch {
    /* 隐私模式等：按默认开处理 */
  }
  return true;
}

const blockedFamilies = new Set();

/** 运行期熔断：某家族近景加载失败一次，本次会话不再尝试（直接远景）。 */
export function blockNearTier(family) {
  if (family) blockedFamilies.add(family);
}

export function isNearTierBlocked(family) {
  return blockedFamilies.has(family);
}

/** 会话内熔断状态（调试/演示前自检用）。 */
export function nearTierState() {
  return { enabled: isNearTierEnabled(), blocked: [...blockedFamilies] };
}
