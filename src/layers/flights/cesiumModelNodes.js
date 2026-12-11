/**
 * Cesium Model 节点兼容层（P2-2）。
 *
 * Cesium 公开 API 只有 `Model.getNode(name)`，没有枚举全部节点的接口。
 * `Model.sceneGraph` / `components` / `_runtimeNodes` 以及运行时节点的
 * `_name` / `_transformToRoot` 都是私有实现。业务代码不应散落读取这些字段，
 * 统一收口到这里；Cesium 升级时只需改这一个文件。
 *
 * 读取顺序：
 * 1. `sceneGraph._runtimeNodes`：与旧逻辑完全一致，保留未命名节点与实例顺序。
 * 2. `sceneGraph.components.nodes`：运行时数组缺失时的兼容回退。
 * 3. 两者都不可用时返回空数组，调用方按“无节点”处理。
 */
const nameCache = new WeakMap();

function runtimeNodesOf(model) {
  const nodes = model?.sceneGraph?._runtimeNodes;
  return Array.isArray(nodes) ? nodes : null;
}

function componentNodesOf(model) {
  const nodes = model?.sceneGraph?.components?.nodes;
  return Array.isArray(nodes) ? nodes : null;
}

/**
 * 列出模型节点名。未命名节点会被跳过，顺序保持 Cesium 运行时顺序。
 * @param {object} model Cesium Model
 * @returns {string[]}
 */
export function listModelNodeNames(model) {
  if (!model || typeof model !== 'object') return [];
  const cached = nameCache.get(model);
  if (cached) return cached;

  const names = [];
  const runtimeNodes = runtimeNodesOf(model);
  if (runtimeNodes) {
    for (const node of runtimeNodes) {
      const name = node?._name;
      if (typeof name === 'string' && name) names.push(name);
    }
  } else {
    const componentNodes = componentNodesOf(model);
    if (componentNodes) {
      for (const node of componentNodes) {
        const name = node?.name;
        if (typeof name === 'string' && name) names.push(name);
      }
    }
  }

  nameCache.set(model, names);
  return names;
}

/**
 * 读取节点名。优先公开 `ModelNode.name`，兼容旧运行时节点的 `_name`。
 * @param {object} node Cesium ModelNode
 * @returns {string}
 */
export function modelNodeName(node) {
  if (typeof node?.name === 'string') return node.name;
  return typeof node?._name === 'string' ? node._name : '';
}

/**
 * 统计运行时节点总数（含未命名节点），用于诊断面板。
 * @param {object} model Cesium Model
 * @returns {number}
 */
export function countModelNodes(model) {
  const runtimeNodes = runtimeNodesOf(model);
  if (runtimeNodes) return runtimeNodes.length;
  const componentNodes = componentNodesOf(model);
  return componentNodes ? componentNodes.length : 0;
}

/**
 * 取节点到模型根的变换矩阵（模型空间，不是世界坐标）。
 * 公开 `ModelNode.matrix` 只有局部矩阵，没有父链，无法在公开 API 内累乘；
 * 这里集中读取运行时节点的 `_transformToRoot`，取不到返回 null。
 * @param {object} node Cesium ModelNode
 * @returns {import('cesium').Matrix4|null}
 */
export function modelNodeTransformToRoot(node) {
  const runtimeNode = node?._runtimeNode || node;
  const matrix = runtimeNode?._transformToRoot;
  return matrix || null;
}
