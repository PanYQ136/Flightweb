/**
 * 生产层机载灯光：为每个已加载的 FSLTL 机模挂一组光点（Billboard）。
 *
 * 官方依据：
 *  - BillboardCollection / Billboard（image、width/height、按距离缩放）：
 *    https://cesium.com/learn/cesiumjs/ref-doc/Billboard.html
 *  - Model.modelMatrix 是模型局部→ECEF 的矩阵，乘灯位局部坐标即得世界坐标：
 *    https://cesium.com/learn/cesiumjs/ref-doc/Model.html#modelMatrix
 *
 * 用 billboard 而不用 PointPrimitive：PointPrimitiveCollection 在“集合先挂
 * scene、后 add 灯点”的路径下会漏建顶点缓冲，实测灯点 show=true 但整组不绘制；
 * billboard 的逐图元增量更新稳定，尺寸也能直接按像素控制。
 *
 * 灯位表来自 aircraftLightAnchors.js（41 族，GLB 灯节点/包围盒生成）。
 * 这里只做光点，不做屏幕空间光束：全机队共用一套后期处理会互相覆盖 uniform。
 */
import {
  BillboardCollection,
  Cartesian3,
  Cartesian4,
  Color,
  Matrix4,
  NearFarScalar,
} from 'cesium';
import {
  AIRCRAFT_LIGHTS,
  anchorsForFamily,
  genericLightAnchors,
} from './aircraftLightAnchors.js';
import { blinkBrightness, glowDataUrl } from './aircraftLights.js';

const FAMILIES = new Set(Object.keys(AIRCRAFT_LIGHTS));

/** 派生型别 → 实际底模族。灯位/航迹锚点表按底模族登记；不归一会让
 *  A21N_CCA、B77W_CCA 这类烘焙包既收不到灯，也拿不到机尾锚点。 */
const FAMILY_ALIASES = Object.freeze({
  a21n: 'a321',
  a306f: 'a306',
  a30bf: 'a30b',
  a321f: 'a321',
  a332f: 'a332',
  a333f: 'a333',
  at75f: 'at75',
  b733f: 'b733',
  b734f: 'b734',
  b737f: 'b737',
  b738f: 'b738',
  b744f: 'b744',
  b748f: 'b748',
  b763f: 'b763',
  b77l: 'b772',
  b77w: 'b772',
  b77wf: 'b772',
  b77lf: 'b772',
  sf34f: 'sf34',
  // 旧 CSL 库按真实尺寸挑选的最近底模族：这些文件名不带 FSLTL 型别码，
  // 不归一就整族无灯，是“旧模型没有灯光”的主要来源。
  a330: 'a332',
  a340: 'a343',
  a350: 'a359',
  a380: 'a388',
  atr72: 'at76',
  b717: 'b734',
  b767: 'b763',
  b777: 'b772',
  crj: 'crj7',
  dash8: 'dh8d',
  ejet: 'e190',
  erj: 'e190',
});

/** 型别码/URL 主干 → 灯位族（含旧 CSL 别名）；未知返回 null。 */
export function normalizeFamilyKey(value) {
  const key = String(value || '')
    .toLowerCase()
    .trim();
  if (!key) return null;
  if (FAMILIES.has(key)) return key;
  return FAMILY_ALIASES[key] || null;
}

/** 进近灯门禁：接地上灯；空中只信有限高度，缺高度时不上灯（避免新目标
 *  在模型 handoff 的一帧突然闪出着陆灯）。 */
export function landingLightsFor(meta) {
  if (meta?.onGround === true) return true;
  const altitude = Number(meta?.altitude);
  return Number.isFinite(altitude) && altitude < 3000;
}

/** 灯光语义门禁（R19）：落地关频闪，进近开着陆灯。
 *  `landingLights` 由高度/接地状态给出；频闪只在空中亮。 */
export function lightOn(
  pattern,
  { onGround = false, landingLights = false } = {},
) {
  if (pattern === 'landing') return landingLights;
  if (pattern === 'strobe') return !onGround;
  return true;
}

/** [展向(右+), 垂向(上+), 前向(机头+)] → Cesium 模型局部坐标。
 *  FSLTL 近景：x 机头向前、y 右展向、z 向上；旧模型/CSL：x 左展向、
 *  y 机尾向后、z 向上。两套轴不能共用一套映射，否则灯点绕机身转 90°。
 *  用 model 上的 heading offset 判定：近景 270°，远景 180°。 */
export function toModelSpace(
  [x, y, z],
  nearModel,
  cslSf34 = false,
  result = [0, 0, 0],
) {
  // CSL SF34 的灯位表已经是 Cesium 模型局部坐标（x 展向、y 垂向、z 前向），
  // 不能再套 FSLTL 源 glTF 的轴交换，否则灯组绕机身转 90°。
  if (cslSf34) {
    result[0] = x;
    result[1] = y;
    result[2] = z;
    return result;
  }
  // 灯位表是源 glTF 坐标：[右展向, 上, 前向]。
  // 旧模型/CSL：Cesium Z-up 后 x=左展向、y=机尾、z=上，需左右+前后翻转。
  // FSLTL 近景：模型局部 x=机头、y=左展向、z=上。
  if (nearModel) {
    result[0] = z;
    result[1] = -x;
    result[2] = y;
  } else {
    result[0] = -x;
    result[1] = -z;
    result[2] = y;
  }
  return result;
}

/** 灯光原点用渲染器写入的机体实际落点 `_gevLightPosition`。
 *  Cesium 会在渲染时按包围球中心再平移模型，`modelMatrix` 的平移既不是
 *  机体中心、也不是落点，直接用会让灯组沉到机身下方；`_gevLightPosition`
 *  就是 modelMatrix 的入参，和机体同源，根节点偏移/缩放都已被渲染器算进去。 */
function modelCenter(model, result = new Cartesian3()) {
  if (model?._gevLightPosition) {
    return Cartesian3.clone(model._gevLightPosition, result);
  }
  return Matrix4.getTranslation(model.modelMatrix, result);
}

/** 从 URL 判断近景 FSLTL 烘焙模型；与 policy.modelHeadingOffsetDeg 同口径。 */
function isCslSf34(model) {
  return /\/sf34\/csl\//i.test(String(model?.url || model?._gevSpecKey || ''));
}

function modelAssetUrl(model) {
  return String(model?.url || model?._gevModelUrl || model?._gevSpecKey || '');
}

export function isNearModel(model) {
  if (!model) return false;
  if (model._gevHeadingOffsetDeg === 270) return true;
  // Cesium.Model 实例的 url 不一定保留：近景烘焙包常只落在 _gevModelUrl /
  // _gevSpecKey。只看 model.url 会把 FSLTL 误判成旧 CSL，整套灯点按错误轴
  // 转换后甩到机身外。
  return /\/models\/fsltl\//i.test(modelAssetUrl(model));
}

/** 从模型 URL 里认出族名（/models/fsltl/baked/A359_CSZ.glb、.../a320/CCA.glb）。
 *  近景资产常用“族名_涂装/后缀”命名，不能只匹配整段目录名；这里按
 *  文件名主干与 `_`/`-` 分隔前缀匹配，确保 A359_CSZ / B789_hinged 也能收灯。 */
export function familyFromModelUrl(url) {
  if (!url) return null;
  const parts = String(url)
    .toLowerCase()
    .split(/[/\\?#]/);
  for (const part of parts) {
    const stem = part.replace(/\.(glb|gltf)$/i, '');
    if (!stem) continue;
    if (FAMILIES.has(stem)) return stem;
    // R18：旧 CSL 文件名常带 csl 后缀（a320csl/b737csl/c172csl），
    // 去掉后再查表，避免这些模型退回包围球通用灯位。
    const noSuffix = stem.replace(/csl$/, '');
    if (noSuffix !== stem && FAMILIES.has(noSuffix)) return noSuffix;
    const base = stem.split(/[_-]/)[0];
    if (FAMILY_ALIASES[base]) return FAMILY_ALIASES[base];
    for (const family of FAMILIES) {
      if (stem.startsWith(`${family}_`) || stem.startsWith(`${family}-`))
        return family;
    }
  }
  return null;
}

/** B77W/B77L 与 B772 共用灯位族，但机身长度不同；尾点按各自 GLB 的
 *  尾锥重新落位，避免航迹头停在 B772 的尾点、离 B77W 机尾还差 5 m。 */
const TRAIL_TAIL_OVERRIDES = Object.freeze({
  b77w: Object.freeze([0, 3.95, -37.05]),
  b77l: Object.freeze([0, 3.95, -32.05]),
  b77lf: Object.freeze([0, 3.95, -32.05]),
});

/** 取模型文件名里的原始型别码（baked/A21N_CCA、official/B77W、b77w-wide）。 */
function modelTypeCodeFromUrl(url) {
  if (!url) return null;
  for (const part of String(url)
    .split('@')[0]
    .toLowerCase()
    .split(/[/\\?#]/)) {
    const stem = part.replace(/\.(glb|gltf)$/i, '');
    if (!stem) continue;
    const base = stem.split(/[_-]/)[0];
    if (FAMILIES.has(base) || FAMILY_ALIASES[base]) return base;
  }
  return null;
}

/**
 * FSLTL 机尾挂点（世界坐标），供航迹头直接复用灯位表的 nav-tail。
 *
 * 航迹表原先只登记旧 GLB/CSL 的 raw-glTF 尾腹点，FSLTL 近景 URL 全部
 * 落到 visualCentre 的 `[0,0,0]`：终点因此停在模型根节点（A20N 实测
 * 落在右翼根），不是机尾。这里不再猜 raw 轴，而是走和尾灯完全相同的
 * 链路：族名 → nav-tail 灯位 → toModelSpace → 模型旋转 × computedScale。
 * 灯已经在机尾，航迹头就没有第二个坐标系可以漂。
 *
 * @param {object} model Cesium.Model
 * @param {import('cesium').Cartesian3} [result]
 * @param {string} [modelUrl] 加载时使用的 spec.url（Cesium Model.url 可能为空）
 * @returns {import('cesium').Cartesian3|null}
 */
export function trailAnchorWorldForModel(
  model,
  result = new Cartesian3(),
  modelUrl = model?.url || model?._gevModelUrl,
) {
  if (!model || !model.modelMatrix) return null;
  // 只处理 FSLTL 近景；旧 A320/CSL 的 URL 也可能命中族名，但灯位表是
  // FSLTL 源 glTF 坐标，混用会把航迹头甩到机身外。
  if (!isNearModel(model)) return null;
  const urlFamily = familyFromModelUrl(modelUrl);
  const modelFamily = model._gevFamily;
  // 以渲染器落盘的族为准；只有它把 B789/B77W 这类共用 b772 灯位的宽体
  // 误标成 b772 时，才用实际加载 URL 的族纠正，避免 A321 被旧 URL 降成 A20N。
  const family =
    modelFamily === 'b772' &&
    urlFamily &&
    urlFamily !== 'b772' &&
    urlFamily !== 'b77w' &&
    urlFamily !== 'b77l'
      ? urlFamily
      : modelFamily || urlFamily;
  const anchors = family ? anchorsForFamily(family) : null;
  // 覆盖码优先用加载时的 specKey（B77W/B77L 烘焙包文件名可能是 B772）；
  // URL 只作兜底，避免模型 URL 与 specKey 不一致时把 B77W 尾点套到 B789 上。
  const code =
    modelTypeCodeFromUrl(model._gevSpecKey) || modelTypeCodeFromUrl(modelUrl);
  const override = family === 'b772' && code && TRAIL_TAIL_OVERRIDES[code];
  const tail = override
    ? { p: override }
    : anchors && anchors.find((def) => def.id === 'nav-tail');
  if (!tail) {
    // 少数近景族（DHC6/P28A/LJ25）还没有灯位表；至少按包围球把终点
    // 推到机尾方向，不能退回模型原点停在机身中间。
    const sphere = model.boundingSphere;
    if (!sphere) return null;
    const axis = Matrix4.getColumn(model.modelMatrix, 0, new Cartesian4());
    const back = new Cartesian3(-axis.x, -axis.y, -axis.z);
    if (Cartesian3.magnitudeSquared(back) < 1e-12) return null;
    Cartesian3.normalize(back, back);
    Cartesian3.multiplyByScalar(back, sphere.radius * 0.72, back);
    return Cartesian3.add(sphere.center, back, result);
  }
  const nearModel = isNearModel(model);
  const local = Cartesian3.fromArray(
    toModelSpace(tail.p, nearModel, isCslSf34(model)),
    0,
    new Cartesian3(),
  );
  const computed = Number(model.computedScale);
  const base = Number(model.scale);
  const scale = computed > 0 ? computed : base > 0 ? base : 1;
  Cartesian3.multiplyByScalar(local, scale, local);
  const offset = Matrix4.multiplyByPointAsVector(
    model.modelMatrix,
    local,
    new Cartesian3(),
  );
  return Cartesian3.add(modelCenter(model, result), offset, result);
}

export function createAircraftLightSystem(scene, { pixelSize = 6 } = {}) {
  const sprite = glowDataUrl();
  const rigs = new Map();
  const _scratchLocal = new Cartesian3();
  const _scratchModel = [0, 0, 0];
  const _scratchLightOffset = new Cartesian3();
  const _scratchLightWorld = new Cartesian3();
  const _scratchCenter = new Cartesian3();

  // 全机队共用一个集合，并在建系统时就挂进 scene 预热。
  // 之前每架飞机动态 new BillboardCollection：追踪切近景时集合在渲染帧里
  // 才创建，Cesium 的首次 update 被跳过，`ready` 长期为 false，灯点有坐标
  // 但没有 GPU 纹理/顶点缓冲，整组不绘制。全局集只会创建一次，下一帧就能
  // 完成首更并长期保持 ready。
  const lights = new BillboardCollection({ scene });
  // 先放一个不可见占位灯，保证集合在挂载时非空，Cesium 才会建图片纹理。
  lights.add({
    image: sprite,
    position: Cartesian3.ZERO,
    width: 1,
    height: 1,
    show: false,
  });
  scene.primitives.add(lights);

  function buildPoints(model, anchors, nearModel, modelScale) {
    const center = modelCenter(model);
    const m = model.modelMatrix;
    const points = [];
    for (const def of anchors) {
      const local = Cartesian3.fromArray(
        toModelSpace(def.p, nearModel, isCslSf34(model)),
        0,
        _scratchLocal,
      );
      Cartesian3.multiplyByScalar(local, modelScale, local);
      const offset = Matrix4.multiplyByPointAsVector(
        m,
        local,
        new Cartesian3(),
      );
      const point = lights.add({
        image: sprite,
        position: Cartesian3.add(center, offset, new Cartesian3()),
        color: new Color(def.color[0], def.color[1], def.color[2], 1),
        width: pixelSize,
        height: pixelSize,
        show: true,
        // 自发光灯点允许穿透机体，避免贴在蒙皮内部时被深度测试吞掉。
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      });
      if (pixelSize > 0) {
        // 远景机队：固定像素点，近处略放大，避免在数公里外不足一像素。
        point.scaleByDistance = new NearFarScalar(300, 1.8, 12000, 0.9);
      }
      points.push(point);
    }
    return { points, center };
  }

  function ensure(key, family, model, nearModel, modelScale, anchors) {
    let rig = rigs.get(key);
    if (rig && rig.family === family && rig.nearModel === nearModel) return rig;
    if (rig) {
      // 同一架飞机换了机型/轴系：旧灯点作废，按新族重建。
      for (const point of rig.points) lights.remove(point);
      rigs.delete(key);
    }
    if (!anchors) return null;
    const built = buildPoints(model, anchors, nearModel, modelScale);
    rig = {
      family,
      nearModel,
      anchors,
      points: built.points,
      center: built.center,
    };
    rigs.set(key, rig);
    return rig;
  }

  /** @param {string} key icao24 或 __tracked__ @param {object} model Cesium.Model */
  function update(
    key,
    model,
    {
      onGround = false,
      timeSeconds = 0,
      familyHint = null,
      landingLights = false,
    } = {},
  ) {
    if (!model) return;
    const family =
      model._gevFamily ||
      familyFromModelUrl(model.url) ||
      normalizeFamilyKey(familyHint);
    const nearModel = isNearModel(model);
    // Model.computedScale 才是 Cesium 实际画出来的比例：minimumPixelSize 会在
    // 远景把模型额外放大（实测 5 km 时 model.scale=1、computedScale≈4.8）。
    // 只乘 model.scale 的话，灯点仍按原尺寸偏移，看起来缩在机身中心/离开机翼。
    const computed = Number(model.computedScale);
    const baseScale = Number(model.scale);
    const modelScale = computed > 0 ? computed : baseScale > 0 ? baseScale : 1;
    // 未登记族也要有灯：按模型包围球生成一组保守灯位，避免 DHC6/P28A/LJ25
    // 这类没有 register 的机模整架全黑。半径在 ready 之后才有值，因此这里
    // 每帧取一次；拿到之前的帧不建灯，下一帧再试，不会留下空 rig。
    const anchors =
      (family && anchorsForFamily(family)) ||
      genericLightAnchors(model.boundingSphere?.radius);
    const rigKey = family || '__generic__';
    const rig = anchors
      ? ensure(key, rigKey, model, nearModel, modelScale, anchors)
      : null;
    if (!rig) return;
    rig.modelScale = modelScale;
    rig.computedScale = computed;
    rig.baseScale = baseScale;
    if (model._gevFamily !== family && family) model._gevFamily = family;
    const visible = model.show !== false && model.ready !== false;
    if (!visible) {
      for (const point of rig.points) point.show = false;
      return;
    }
    const center = modelCenter(model, _scratchCenter);
    if (!rig.center) rig.center = new Cartesian3();
    Cartesian3.clone(center, rig.center);
    const m = model.modelMatrix;
    for (let i = 0; i < rig.anchors.length; i += 1) {
      const def = rig.anchors[i];
      const point = rig.points[i];
      // Model.scale 由 Cesium 在 modelMatrix 之后单独施加；灯点必须一起缩放，
      // 否则近景跟随时模型被缩到 0.3–0.4 倍，灯光仍按原尺寸偏移，看起来在漂。
      const local = Cartesian3.fromArray(
        toModelSpace(def.p, nearModel, isCslSf34(model), _scratchModel),
        0,
        _scratchLocal,
      );
      Cartesian3.multiplyByScalar(local, modelScale, local);
      const offset = Matrix4.multiplyByPointAsVector(
        m,
        local,
        _scratchLightOffset,
      );
      // Billboard.position 是 setter；直接改读出的 Cartesian3 不会写回
      // Cesium 内部的 _position，灯点会停在创建时的世界坐标，飞机一动就“飘”。
      point.position = Cartesian3.add(center, offset, _scratchLightWorld);
      const visible = lightOn(def.pattern, { onGround, landingLights });
      if (def.pattern === 'landing') {
        point.show = visible;
      } else {
        point.show = visible && blinkBrightness(def.pattern, timeSeconds) > 0;
      }
    }
  }

  /** 隐藏并删除不在 keep 集合里的灯光组（飞机已释放）。 */
  function retain(keep) {
    for (const [key, rig] of rigs) {
      if (keep.has(key)) continue;
      for (const point of rig.points) lights.remove(point);
      rigs.delete(key);
    }
  }

  function destroy() {
    // scene/viewer 先销毁时，PrimitiveCollection 可能已连带销毁 lights；
    // 此时不能再触碰 lights.remove()/destroy()，否则触发 Cesium 双销毁。
    if (scene.isDestroyed() || lights.isDestroyed()) {
      rigs.clear();
      return;
    }
    for (const rig of rigs.values()) {
      for (const point of rig.points) lights.remove(point);
    }
    rigs.clear();
    // PrimitiveCollection.remove() 默认 destroyPrimitives=true，会顺带
    // 销毁 lights；再显式 destroy 会触发 Cesium throwOnDestroyed。
    if (scene.primitives.contains(lights)) scene.primitives.remove(lights);
    else lights.destroy();
  }

  /** 只读诊断：某一架飞机当前灯组的世界坐标，用于核对灯点是否贴合机体。 */
  function inspect(key) {
    const rig = rigs.get(key);
    if (!rig) return null;
    return {
      family: rig.family,
      nearModel: rig.nearModel,
      modelScale: rig.modelScale,
      computedScale: rig.computedScale,
      baseScale: rig.baseScale,
      origin: rig.center
        ? { x: rig.center.x, y: rig.center.y, z: rig.center.z }
        : null,
      points: rig.points.map((point, index) => ({
        id: rig.anchors[index]?.id || null,
        position: {
          x: point.position.x,
          y: point.position.y,
          z: point.position.z,
        },
        show: point.show,
      })),
    };
  }

  return {
    update,
    retain,
    destroy,
    inspect,
    get count() {
      return rigs.size;
    },
  };
}
