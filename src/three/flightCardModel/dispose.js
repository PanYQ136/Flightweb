/**
 * 详情卡 3D 机模 —— 资源释放（鸭子类型，不 import three，便于单测）。
 *
 * three 的对象在这里只按约定字段访问：geometry / material / children /
 * isTexture / dispose / forceContextLoss。模块级 WeakSet 保证同一对象重复
 * dispose 不会重复计数（也顺带避免二次 dispose 已释放贴图的告警）。
 */

const disposed = new WeakSet();

function disposeOnce(object) {
  if (!object || typeof object !== 'object') return false;
  if (disposed.has(object)) return false;
  disposed.add(object);
  if (typeof object.dispose === 'function') object.dispose();
  return true;
}

function isTextureLike(value) {
  return Boolean(
    value && typeof value === 'object' && value.isTexture === true,
  );
}

/**
 * 释放一个材质及其引用的全部贴图（map / normalMap / roughnessMap / …）。
 *
 * @param {object|null|undefined} material
 * @param {{geometries: number, materials: number, textures: number}} summary
 * @returns {{geometries: number, materials: number, textures: number}}
 */
export function disposeMaterial(material, summary) {
  const acc = summary || { geometries: 0, materials: 0, textures: 0 };
  if (!material || typeof material !== 'object' || disposed.has(material)) {
    return acc;
  }
  disposed.add(material);
  for (const value of Object.values(material)) {
    if (!isTextureLike(value)) continue;
    if (disposeOnce(value)) acc.textures += 1;
  }
  if (typeof material.dispose === 'function') material.dispose();
  acc.materials += 1;
  return acc;
}

/**
 * 遍历并释放一棵 Object3D 树（几何 / 材质 / 贴图）。幂等。
 *
 * @param {object|null|undefined} root
 * @returns {{geometries: number, materials: number, textures: number}}
 */
export function disposeObject3D(root) {
  const summary = { geometries: 0, materials: 0, textures: 0 };
  if (!root || typeof root !== 'object') return summary;

  const geometries = new Set();
  const materials = new Set();
  const visit = (object) => {
    if (!object || typeof object !== 'object') return;
    if (object.geometry && typeof object.geometry === 'object') {
      geometries.add(object.geometry);
    }
    if (Array.isArray(object.material)) {
      for (const material of object.material) {
        if (material && typeof material === 'object') materials.add(material);
      }
    } else if (object.material && typeof object.material === 'object') {
      materials.add(object.material);
    }
    if (Array.isArray(object.children)) {
      for (const child of object.children) visit(child);
    }
  };
  visit(root);

  for (const geometry of geometries) {
    if (disposeOnce(geometry)) summary.geometries += 1;
  }
  for (const material of materials) disposeMaterial(material, summary);
  return summary;
}

/**
 * 释放渲染器并主动归还 WebGL 上下文（防多卡片把上下文配额吃光）。
 *
 * @param {object|null|undefined} renderer
 * @returns {{disposed: boolean, contextReleased: boolean}}
 */
export function disposeRenderer(renderer) {
  const result = { disposed: false, contextReleased: false };
  if (!renderer || typeof renderer !== 'object') return result;
  try {
    if (typeof renderer.dispose === 'function') {
      renderer.dispose();
      result.disposed = true;
    }
  } catch {
    // 渲染器已被外部释放时忽略重复 dispose
  }
  try {
    if (typeof renderer.forceContextLoss === 'function') {
      renderer.forceContextLoss();
      result.contextReleased = true;
    }
  } catch {
    // 上下文已丢失时忽略
  }
  return result;
}

/**
 * 释放环境光照的一整套临时对象（PMREM 生成器 / 渲染目标 / RoomEnvironment）。
 *
 * @param {{pmremGenerator?: object|null, renderTarget?: object|null, roomEnvironment?: object|null}} [env]
 * @returns {{renderTarget: boolean, roomEnvironment: boolean, pmremGenerator: boolean}}
 */
export function disposeEnvironment(env = {}) {
  return {
    renderTarget: disposeOnce(env.renderTarget || null),
    roomEnvironment: disposeOnce(env.roomEnvironment || null),
    pmremGenerator: disposeOnce(env.pmremGenerator || null),
  };
}
