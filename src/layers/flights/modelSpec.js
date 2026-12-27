import { CLASS_MODEL_REAL } from '../../domain/aircraftClass.js';
import { airlineLiveryCode } from '../../domain/airlineRegistry.js';
import {
  AIRCRAFT_TYPES,
  MODEL_ASSETS,
  typeModelKey,
} from '../../domain/aircraftType.js';
import {
  LIVERY_COLOR_BLEND_AMOUNT,
  guessLiveryUrl,
  isNoUvFamily,
  liveryModelUrl,
} from '../../data/liveryRegistry.js';
import {
  trailAnchorForModel,
  visualCenterForModel,
} from '../../render/modelVisualAnchor.js';
import { MODEL_COLOR_BLEND_AMOUNT } from './policy.js';
import { DEFAULT_PALETTE, paletteFor } from './assets/liveryPalette.js';
import {
  hasNearAssets,
  isNearTierBlocked,
  isNearTierEnabled,
  nearAnchors,
  nearBakedLiveryUrl,
  nearOfficialBaseUrl,
  nearOfficialBaseAnyUrl,
  nearLiveryMode,
  nearLiveryReady,
  nearLiveryTexUrl,
  nearLiveryUrl,
  nearModelUrl,
  nearSpecialBakedLiveryUrl,
  isSf34Family,
} from './assets/nearAssets.js';
import { registrationLookup } from './assets/fsltlNearExtra.js';

const FAMILY_FALLBACK_BLOCKLIST = new Set(['b757']);

/**
 * 近似涂装禁用的型号码。
 *
 * `typeModelKey()` 把没有专用资产的机型退到家族壳（A20N/A21N→a320、
 * B38M→b737）。这些同厂家族壳与真机只差机身长度/翼尖，贴同航司涂装是
 * 可接受的“同家示意”；但 C919 是另一家制造商的全新机型，套 A320 涂装
 * 会指鹿为马，宁可保持中性底漆。
 */
const APPROX_PAINT_BLOCKED_TYPES = new Set(['C919']);

/**
 * Airline-specific type corrections that are semantic, not cosmetic.
 * CLX is Cargolux's freighter code: a B744 contact must render as the 747-400F
 * hull (b74f), never the passenger hull. This is an airline+type override, not
 * a global B744 change, so other B744 paints stay on b744.
 */
const AIRLINE_TYPE_OVERRIDES = Object.freeze({
  B744: Object.freeze({ CLX: 'B74F' }),
});

/**
 * Livery GLBs whose embedded geometry is a different asset from the FR24 base.
 * B752 uses the CSL 757-200 mesh, which is the same physical variant, so it is
 * trusted below. B789 now uses native X-CSL atlases on the true 787-9 hull and
 * is removed from this list. Keep this list asset-derived, not guessed.
 */
const FOREIGN_LIVERY_GEOMETRY = Object.freeze({
  B752: new Set([
    'AAL',
    'BAW',
    'ELY',
    'EVA',
    'EZY',
    'KLM',
    'LOT',
    'MAS',
    'MSR',
    'PIA',
    'SAS',
    'THY',
  ]),
});

/**
 * Real hull behind a foreign livery GLB. The livery supplies the mesh, so the
 * anchors/radius/belly must use this asset, never the requested variant's
 * metadata. B752 is the exact 757-200 CSL mesh and is handled by
 * TRUSTED_FOREIGN_GEOMETRY below. B789 no longer needs a foreign base: the four
 * X-CSL B789 atlases now ship on the native 787-9 HVN mesh.
 */
const FOREIGN_GEOMETRY_BASE = Object.freeze({
  B752: 'b757',
});

/**
 * B752 liveries embed the CSL 757-200 mesh: bbox 38.4 m span × 48.9 m length,
 * which matches the 757-200 airframe. It is a different asset from the FR24
 * b752 base, but not a different variant, so it stays exact after the anchor
 * switch to b757. B789 no longer uses a foreign hull.
 */
const TRUSTED_FOREIGN_GEOMETRY = new Set(['B752']);

/**
 * Keys whose family base is the same physical airframe even though the GLB
 * filename differs (CSL A320, 777-200LR, A350-900, 757-200).
 * `radiusM` is a bounding-sphere radius, not a fuselage length, so it cannot
 * decide geometry compatibility by itself.
 */
const FAMILY_FALLBACK_SAME_GEOMETRY = new Set([
  'a320csl',
  'b77l',
  'a359',
  'b752',
]);

/**
 * Near-equal bounding radii that still hide a different fuselage length.
 * A330-200 is 58.8 m while the A330 family shell is the 63.7 m A330-300;
 * A350-1000 is 73.8 m while A350-900 is 66.8 m.
 */
const FAMILY_FALLBACK_GEOMETRY_BLOCKLIST = new Set(['a332', 'a35k']);

/**
 * A family fallback that changes the hull length by more than 4% is not a
 * paint fallback; it is a visible geometry substitution. Keep the dedicated
 * hull and show neutral paint instead unless the caller explicitly opts into
 * approximate geometry.
 */
function familyFallbackChangesGeometry(resolved) {
  const family = resolved.family;
  if (!family || family === resolved.key) return false;
  if (FAMILY_FALLBACK_SAME_GEOMETRY.has(resolved.key)) return false;
  if (FAMILY_FALLBACK_GEOMETRY_BLOCKLIST.has(resolved.key)) return true;
  const typeAsset = MODEL_ASSETS[resolved.key];
  const familyAsset = MODEL_ASSETS[family];
  const typeRadius = typeAsset?.radiusM;
  const familyRadius = familyAsset?.radiusM;
  if (!typeRadius || !familyRadius) return false;
  return (
    Math.abs(typeRadius - familyRadius) / Math.max(typeRadius, familyRadius) >
    0.04
  );
}

/** Apply airline+type semantic override; unknown pairs are returned unchanged. */
function applyAirlineTypeOverride(resolved, airlineIcao) {
  const target = AIRLINE_TYPE_OVERRIDES[resolved.typeCode]?.[airlineIcao];
  if (!target) return resolved;
  const t = AIRCRAFT_TYPES[target];
  if (!t?.model || !MODEL_ASSETS[t.model]) return resolved;
  return {
    key: t.model,
    exact: t.exact === true,
    family: t.family,
    typeName: t.name,
    typeCode: target,
    geometrySource: t.geometrySource,
  };
}

/**
 * 该涂装 GLB 是否自带一套外来机体几何。
 * 只有明确登记在 FOREIGN_LIVERY_GEOMETRY 的「机型 + 航司」组合才算；
 * 没有涂装 URL 或组合未登记时一律返回 false，避免误切机体。
 */
function hasForeignLiveryGeometry(resolved, airlineIcao, liveryUrl) {
  if (!liveryUrl) return false;
  const airlines = FOREIGN_LIVERY_GEOMETRY[resolved.typeCode];
  return Boolean(airlines && airlines.has(airlineIcao));
}

function foreignGeometryFor(resolved, airlineIcao, liveryUrl) {
  if (!hasForeignLiveryGeometry(resolved, airlineIcao, liveryUrl)) {
    return { geometryKey: null, mismatch: false };
  }
  return {
    geometryKey: FOREIGN_GEOMETRY_BASE[resolved.typeCode] || null,
    mismatch: !TRUSTED_FOREIGN_GEOMETRY.has(resolved.typeCode),
  };
}

/** Runtime paint key: explicit 3-letter code first, then the callsign prefix. */
function paintAirlineIcao(meta) {
  // 注册号索引优先：机尾号能区分湿租/特殊涂装；索引未命中再回退显式航司码与呼号。
  const reg = registrationLookup(meta?.registration);
  if (reg?.airline) return reg.airline;
  const explicit = String(meta?.airlineIcao || '')
    .trim()
    .toUpperCase();
  if (/^[A-Z0-9]{3}$/.test(explicit)) return explicit;
  return airlineLiveryCode(meta?.callsign);
}

/**
 * 机型码解析顺序：特殊涂装包 > 显式 ADS-B 机型 > 注册号反查。
 *
 * 注册号索引是涂装资产清单，不是适航数据库：同一机尾号可能因历史涂装/
 * 测试残留被登记成别的家族（例如 B-2035 被登记为 B789，而航班实际是
 * B77W）。显式 meta.typeCode 与 UI 标签同源，必须优先，否则会出现
 * “标签 B77W、机体 B789”的错配；注册号只在 meta 没有可用机型时兜底。
 */
function typeCodeFor(meta) {
  const reg = registrationLookup(meta?.registration);
  const specialType = reg?.special ? String(reg.special).split(':')[0] : '';
  return String(specialType || meta?.typeCode || reg?.type || '').toUpperCase();
}

function resolvePaint(
  resolved,
  airlineIcao,
  { allowGuess = false, allowApproxPaint = false, preferGeometry = true } = {},
) {
  // 未选中态仍守 P1-11：exact=false 不取涂装。选中态允许同航司的家族示意，
  // 但只限同一航司，不允许拿别家航司的代表涂装冒充。
  if (!resolved.exact && !allowGuess && !allowApproxPaint)
    return { key: resolved.key, url: null, guess: false };
  const direct = liveryModelUrl(resolved.key, airlineIcao);
  if (direct) return { key: resolved.key, url: direct, guess: false };
  const family = resolved.family;
  const familyFallbackAllowed =
    !preferGeometry || !familyFallbackChangesGeometry(resolved);
  if (
    familyFallbackAllowed &&
    family &&
    family !== resolved.key &&
    MODEL_ASSETS[family] &&
    !isNoUvFamily(family) &&
    !FAMILY_FALLBACK_BLOCKLIST.has(family)
  ) {
    const familyUrl = liveryModelUrl(family, airlineIcao);
    if (familyUrl) return { key: family, url: familyUrl, guess: false };
  }
  if (!allowGuess) return { key: resolved.key, url: null, guess: false };
  // 未知航司：优先类型专用目录的代表涂装，没有再退家族代表涂装。
  const directGuess = isNoUvFamily(resolved.key)
    ? null
    : guessLiveryUrl(resolved.key);
  if (directGuess) return { key: resolved.key, url: directGuess, guess: true };
  if (
    familyFallbackAllowed &&
    family &&
    family !== resolved.key &&
    MODEL_ASSETS[family] &&
    !isNoUvFamily(family) &&
    !FAMILY_FALLBACK_BLOCKLIST.has(family)
  ) {
    const familyGuess = guessLiveryUrl(family);
    if (familyGuess) return { key: family, url: familyGuess, guess: true };
  }
  return { key: resolved.key, url: null, guess: false };
}

/**
 * What one contact renders with.
 *
 * Resolution order:
 *  1. ICAO type designator → family → dedicated GLB (`aircraftType.js`).
 *     A321 → a320.glb, B748 → airplane.glb, unknown type → silhouette class.
 *  2. If the airline is known AND a livery GLB exists for (type hull, airline),
 *     that URL wins: same mesh, airline paint.
 *  3. Type hull has no airline paint but its base family does → use the base
 *     family GLB and its airline paint together (same family geometry, no
 *     cross-family substitution).
 *  4. Otherwise the family's base paint, at the fleet's near-white blend.
 *
 * `exact` is false when the type had no dedicated asset and fell back to its
 * class representative — callers may badge it as approximate rather than imply
 * the airframe is right.
 *
 * @param {string|{klass?:string,typeCode?:string|null,callsign?:string|null,airlineIcao?:string|null}} input
 *   A class string (legacy) or a record/marker carrying class, type, callsign and airline.
 */
export function civilAircraftModelSpec(
  input,
  { preferGeometry = true, allowApproxPaint = true } = {},
) {
  const meta = typeof input === 'string' ? { klass: input } : input || {};
  const klass = meta.klass || 'airliner';
  const airlineIcao = paintAirlineIcao(meta);
  const requestedType = typeCodeFor(meta);
  const resolved = applyAirlineTypeOverride(
    typeModelKey(requestedType, klass, CLASS_MODEL_REAL),
    airlineIcao,
  );
  const paint = resolvePaint(resolved, airlineIcao, {
    preferGeometry,
    allowApproxPaint:
      allowApproxPaint && !APPROX_PAINT_BLOCKED_TYPES.has(requestedType),
  });
  const liveryUrl = paint.url;
  const familyFallback = paint.key !== resolved.key;
  const foreign = foreignGeometryFor(resolved, airlineIcao, liveryUrl);
  const geometryMismatch = foreign.mismatch;
  // A foreign livery owns its mesh: anchors/radius/belly must come from the
  // actual hull, not from the requested variant's metadata.
  const geometryKey = foreign.geometryKey || paint.key;
  const asset =
    MODEL_ASSETS[geometryKey] || MODEL_ASSETS[paint.key] || MODEL_ASSETS.b747;
  const exact = resolved.exact && !familyFallback && !geometryMismatch;
  return {
    url: liveryUrl || asset.url,
    /** Base paint — anchors are registered by this URL, never by the livery. */
    baseUrl: asset.url,
    modelKey: paint.key,
    geometryKey,
    exact,
    typeName: resolved.typeName,
    geometrySource: geometryMismatch
      ? 'foreign'
      : familyFallback
        ? 'family'
        : resolved.geometrySource,
    livery: !!liveryUrl,
    /** 类型 hull 无该航司涂装，已整体切到同家族底模+涂装。 */
    familyFallback,
    /** 直连涂装 GLB 自带的是别型网格（B789→b788 仍近似；B752→b757 为可信同型）。 */
    geometryMismatch,
    /** 类型已精确，但换用了家族底模 → 几何仍为近似，UI 应标注。 */
    approximate: !exact || familyFallback || geometryMismatch,
    scale: 1,
    nativeRadiusM: asset.radiusM,
    bellyM: asset.bellyM,
    blendAmount: liveryUrl
      ? LIVERY_COLOR_BLEND_AMOUNT
      : MODEL_COLOR_BLEND_AMOUNT,
    visualCenterNative: visualCenterForModel(asset.url),
    trailAnchorNative: trailAnchorForModel(asset.url),
  };
}

/**
 * P1-7：加载失败后的退避判定。
 *
 * 涂装 GLB 缺位是“换底漆”信号，不是坏底模：带基座（baseUrl）的涂装失败不能
 * 写入 modelFailures，否则 demote 后还要白等 1.5s 起步的退避。只有底模本身
 * 失败（无涂装，或连 baseUrl 都没有）才进入指数退避。
 *
 * @param {{livery?:boolean, baseUrl?:string|null}|null|undefined} spec
 * @returns {boolean} true 表示应写 modelFailures
 */
export function shouldBackoffModelFailure(spec) {
  return !(spec?.livery && spec?.baseUrl);
}

/**
 * Base paint for a contact whose livery GLB is not on this machine.
 *
 * Livery art is generated locally from licensed textures and kept locally with
 * the project (self-use only); never push it to any remote. A machine without the
 * art 404s every livery URL. Dropping the airline from the
 * lookup resolves to the family's base paint while keeping every other field (mesh,
 * scale, anchors, belly) identical to what the livery spec would have carried.
 */
export function basePaintModelSpec(input) {
  const meta = typeof input === 'string' ? { klass: input } : input || {};
  return civilAircraftModelSpec({ klass: meta.klass, typeCode: meta.typeCode });
}

/**
 * R6：选中态旁路规格 —— 与 civilAircraftModelSpec 同几何/锚点/腹部高度。
 * 默认只接受同一航司的涂装：exact=false 时仍可用同家族的代表船体，但涂装
 * 必须属于该航班呼号对应的航司；查不到航司就回中性底漆，不再借别家航司
 * 的涂装充当“示意”。显式传 { allowGuess: true } 才保留旧的示意涂装路径。
 * 无 UV 家族（isNoUvFamily）仍拒发涂装 URL：3D 保持底漆 + noUv 标记。
 */
export function selectedPaintModelSpec(
  input,
  { allowGuess = false, preferGeometry = true } = {},
) {
  const meta = typeof input === 'string' ? { klass: input } : input || {};
  const klass = meta.klass || 'airliner';
  const airlineIcao = paintAirlineIcao(meta);
  const resolved = applyAirlineTypeOverride(
    typeModelKey(typeCodeFor(meta), klass, CLASS_MODEL_REAL),
    airlineIcao,
  );
  const paint = resolvePaint(resolved, airlineIcao, {
    allowGuess,
    allowApproxPaint: true,
    preferGeometry,
  });
  const liveryUrl = paint.url;
  const noUv = isNoUvFamily(resolved.key) && !paint.url;
  // 默认路径下 liveryGuess 恒为 false；仅显式 allowGuess 才可能为 true。
  const liveryGuess = paint.guess;
  const familyFallback = paint.key !== resolved.key;
  const foreign = foreignGeometryFor(resolved, airlineIcao, liveryUrl);
  const geometryMismatch = foreign.mismatch;
  const geometryKey = foreign.geometryKey || paint.key;
  const asset =
    MODEL_ASSETS[geometryKey] || MODEL_ASSETS[paint.key] || MODEL_ASSETS.b747;
  const exact = resolved.exact && !familyFallback && !geometryMismatch;
  // 涂装不可得（无同航司资产 / assetsAbsent）→ 白色中性机体。
  const selectedBase = !liveryUrl;
  return {
    url: liveryUrl || asset.url,
    baseUrl: asset.url,
    modelKey: paint.key,
    geometryKey,
    exact,
    typeName: resolved.typeName,
    geometrySource: geometryMismatch
      ? 'foreign'
      : familyFallback
        ? 'family'
        : resolved.geometrySource,
    livery: !!liveryUrl,
    /** 示意涂装：航司未注册时的同家族代表航司涂装。 */
    liveryGuess,
    /** 示意也不可得 → 白色底漆兜底（渲染层 SELECTED_BASE_BLEND_AMOUNT）。 */
    selectedBase,
    /** 直连涂装 GLB 自带的是别型网格（B789→b788 仍近似；B752→b757 为可信同型）。 */
    geometryMismatch,
    /** 机型无专用资产，或类型涂装缺失已换家族底模 → UI 必须标注近似。 */
    approximate: !exact || familyFallback || geometryMismatch,
    /** 类型 hull 无该航司涂装，已整体切到同家族底模+涂装。 */
    familyFallback,
    /** 底模缺 UV：任何贴图都贴不上，选中态也保持底漆。 */
    noUv,
    scale: 1,
    nativeRadiusM: asset.radiusM,
    bellyM: asset.bellyM,
    blendAmount: liveryUrl
      ? LIVERY_COLOR_BLEND_AMOUNT
      : MODEL_COLOR_BLEND_AMOUNT,
    visualCenterNative: visualCenterForModel(asset.url),
    trailAnchorNative: trailAnchorForModel(asset.url),
  };
}

/* ------------------------------------------------------------------ *
 * 近景（near）规格：点击并跟随才用 FSLTL 机模，绝不与远景资产混用。
 * 涂装 UV 未修好前只发无涂装底模（liveryReady=false），避免实机演示拉花。
 * ------------------------------------------------------------------ */
const NEAR_FAMILY_BY_MODEL = Object.freeze({ b787: 'b789' });

/**
 * FSLTL 机型码 → 近景家族快查表。这里列出经过人工回归的常用机型；
 * 未列出的型号码仍会在 `nearFamilyFor()` 里走 `hasNearAssets()` 全量判断，
 * 所以本表不是白名单，新增已转换 GLB 的机型无需逐条维护。
 */
const NEAR_FAMILY_BY_TYPE = Object.freeze({
  B789: 'b789',
  B78X: 'b78x',
  A320: 'a320',
  B738: 'b738',
  A20N: 'a20n',
  A321: 'a321',
  A319: 'a319',
});

/**
 * 同航司精确机型缺少完整涂装时的官方邻近机型替代：
 * - CRK（香港航空）A321 无 FSLTL-Liveries 完整涂装，硬把 A320 贴图套到 A321
 *   机身会因两套 FAIB UV 图集不同而出现黑块/错位；改用同航司 A320 官方完整
 *   涂装整机（A320_CRK.glb），几何、贴图、姿态表同源，视觉完整。
 * 键为 `<航司ICAO>:<型号码>`。
 */
const NEAR_FAMILY_BY_AIRLINE_TYPE = Object.freeze({
  'CRK:A321': 'a320',
});

/** 远景规格 → 近景家族；未覆盖的家族返回 null（保持远景）。 */
export function nearFamilyFor(farSpec, meta) {
  if (!isNearTierEnabled()) return null;
  const key = farSpec?.geometryKey || farSpec?.modelKey || '';
  const type = typeCodeFor(meta);
  const airlineType = `${paintAirlineIcao(meta)}:${type}`;
  if (NEAR_FAMILY_BY_AIRLINE_TYPE[airlineType]) {
    return NEAR_FAMILY_BY_AIRLINE_TYPE[airlineType];
  }
  if (NEAR_FAMILY_BY_TYPE[type]) return NEAR_FAMILY_BY_TYPE[type];
  // 已转换 GLB 的机型：型号码小写即家族目录名，不再需要逐条维护映射表。
  const lower = type.toLowerCase();
  if (lower && hasNearAssets(lower)) return lower;
  // 型号码未单独登记时（如 B38M/B39M 等 MAX 系列），用远景家族壳的
  // geometryKey 对齐近景家族（B38M → b737），否则会绕过 FSLTL 近景整机涂装。
  if (key && hasNearAssets(key)) return key;
  return NEAR_FAMILY_BY_MODEL[key] || null;
}

/**
 * 跟随态规格：命中近景家族且开关打开时返回 FSLTL 规格，否则 null。
 * 熔断（blockNearTier）后同样返回 null —— 渲染层下一拍自动回远景。
 */
export function nearModelSpec(farSpec, meta) {
  if (!isNearTierEnabled()) return null;
  const family = nearFamilyFor(farSpec, meta);
  if (!family || !hasNearAssets(family)) return null;
  if (!isNearTierEnabled() || isNearTierBlocked(family)) return null;
  const baseUrl = nearModelUrl(family, 'base');
  if (!baseUrl) return null;
  const anchors = nearAnchors(family) || {};
  const airline = paintAirlineIcao(meta);
  const mode = nearLiveryMode(family);
  const common = {
    modelKey: family,
    geometryKey: family,
    exact: true,
    typeName: farSpec?.typeName || family.toUpperCase(),
    geometrySource: 'near',
    liveryGuess: false,
    geometryMismatch: false,
    approximate: false,
    familyFallback: false,
    noUv: false,
    scale: 1,
    nativeRadiusM: anchors.radiusM ?? 47.4,
    bellyM: anchors.bellyM ?? 4.43,
    trailAnchorNative: trailAnchorForModel(baseUrl),
    /** 渲染层用于失败熔断与自检标记。 */
    tier: 'near',
    nearFamily: family,
  };

  // SF34 家族：官方 SF34 已重烘（机翼/风挡/尾翼几何正常），且 sf34.poses.json
  // 能命中 105/105 个节点，0/100% 有 2 块襟翼矩阵变化。原生动画优先；
  // 2026-12-22 起不再保留 CSL 备用整机副本，官方底模缺失时按通用 near 路径降级。
  if (isSf34Family(family)) {
    const officialSf34 = nearOfficialBaseUrl(family);
    if (officialSf34) {
      return {
        ...common,
        url: officialSf34,
        baseUrl: officialSf34,
        liveryMode: 'baked',
        livery: true,
        selectedBase: false,
        blendAmount: 0,
        nativeRadiusM: 11.2,
        bellyM: 7.4,
        trailAnchorNative:
          trailAnchorForModel(officialSf34) || common.trailAnchorNative,
        visualCenterNative:
          visualCenterForModel(officialSf34) || visualCenterForModel(baseUrl),
      };
    }
  }

  // 已烘整机涂装优先：UV 与贴图同源，避免「底模 UV 猜图集」这一层。
  // 只对清单里真实存在的 <TYPE>_<CODE>.glb 发 URL，未命中的航司继续走
  // 下面的 shader/底漆兜底，不改变覆盖范围。
  //
  // 2026-12-15：baked 包是静态整机，节点名被烘成 nodeNNN，机型级 pose
  // 无法绑定襟翼/缝翼；但官方底模并非全族几何都干净（B77W 实测翼面拉丝、
  // A359 贴图不覆盖），不能在 shader 族里一刀切。保留 baked 优先，只有
  // 自带整机涂装的 textured 族（B789/A388/SU95）改用原生 livery + 姿态表，
  // 以及注册号特殊涂装仍走 baked。
  const specialBaked = nearSpecialBakedLiveryUrl(family, meta?.registration);
  const nativeLivery =
    mode !== 'shader' && nearLiveryReady(family, airline, meta?.registration)
      ? nearLiveryUrl(family, airline, meta?.registration)
      : null;
  const bakedLivery = specialBaked
    ? specialBaked
    : nativeLivery
      ? null
      : nearBakedLiveryUrl(family, airline, meta?.registration);
  if (bakedLivery) {
    return {
      ...common,
      url: bakedLivery,
      baseUrl,
      liveryMode: 'baked',
      livery: true,
      selectedBase: false,
      blendAmount: LIVERY_COLOR_BLEND_AMOUNT,
      visualCenterNative: visualCenterForModel(baseUrl),
    };
  }

  // 整机 FSLTL 涂装（A388/SU95/B789 均带内嵌贴图）自成一体，
  // 不受远景 CSL 涂装影响：这些包保留 300+ 个可驱动节点与襟翼/起落架
  // 姿态通道，是近景唯一能保证「模型完整 + 涂装正确」的版本。远景 CSL
  // 多为单节点静态壳（a380/ANA.glb 仅 1 mesh / 1 node），一旦被它顶掉，
  // 近景就只剩一张贴图，起落架与襟翼全部失效。
  const liveryUrl =
    nativeLivery ||
    (nearLiveryReady(family, airline, meta?.registration)
      ? nearLiveryUrl(family, airline, meta?.registration)
      : null);
  if (liveryUrl) {
    return {
      ...common,
      url: liveryUrl,
      baseUrl,
      liveryMode: 'baked',
      livery: true,
      selectedBase: false,
      // 贴图/顶点色已烘进 GLB，任何整体染色都会污染涂装。
      blendAmount: 0,
      visualCenterNative: visualCenterForModel(baseUrl),
    };
  }

  // 近景底模没有该航司的整机涂装时，继续走同族底模/官方底模：宁可白模，
  // 也不能回退到远景 CSL 单节点壳（MD11F/E75L/CRJX/B77L 会变成别的机型）。
  // 贴图缺失只影响颜色，不影响几何、起落架和襟翼通道。

  // 真涂装路线：官方 FSLTL 底模（UV 未被二次转换破坏）+ 一张 FSLTL-Liveries 贴图。
  // 外部图集在 shader 内按 V=1-v 采样；动画节点名与自定义光环姿态表保持一致。
  if (mode === 'shader') {
    const palette = paletteFor(airline) || DEFAULT_PALETTE;
    const liveryTex = nearLiveryTexUrl(family, airline, meta?.registration);
    // 有外部贴图时必须用 UV 同源的官方底模（wide 底模 + FSLTL 贴图实测全白）；
    // 无贴图时保持原策略（铰链族继续用 wide 保留襟翼驱动）。
    const officialBase =
      (liveryTex ? nearOfficialBaseAnyUrl(family) : null) ||
      nearOfficialBaseUrl(family) ||
      baseUrl;
    return {
      ...common,
      url: officialBase,
      baseUrl: officialBase,
      liveryMode: 'shader',
      /** 渲染层据此在创建 Model 时挂 CustomShader（ready 后再设是静默 no-op）。 */
      palette,
      /** 真涂装贴图；null 时渲染层回退白模，不退回色块。 */
      liveryTex,
      livery: Boolean(liveryTex),
      selectedBase: !liveryTex,
      // 顶点色已剥离，任何染色都会污染贴图，必须原色直出。
      blendAmount: 0,
      visualCenterNative: visualCenterForModel(officialBase),
    };
  }

  const url = baseUrl;
  return {
    ...common,
    url,
    baseUrl,
    liveryMode: 'baked',
    livery: false,
    /** 底漆态：渲染层用白色低染色，避免近景出现浓重色偏。 */
    selectedBase: true,
    blendAmount: MODEL_COLOR_BLEND_AMOUNT,
    visualCenterNative: visualCenterForModel(baseUrl),
  };
}
