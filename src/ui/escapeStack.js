/**
 * 009：浮层的 Esc 归属表。
 *
 * 目的只有一个：同一次 Esc 只允许「最上层且真的开着」的那个浮层响应。
 * 各浮层仍保留自己的关闭逻辑（各自最懂怎么关、焦点还给谁），但必须先问
 * 这里自己是不是最上层——否则设置面板开着时按 Esc，底下的搜索也一起关，
 * 或者反过来最上层关不掉。
 *
 * 顺序按「打开的先后」排，不看注册顺序：后打开的盖在上面。
 * 不用 DOM 层级算，是因为这里的浮层分属不同模块、没有共同父容器。
 */

/** @type {string[]} 当前打开的浮层 id，末尾即最上层。 */
const openOrder = [];

/** 浮层打开时登记（重复调用等于提到最上层）。 */
export function markOverlayOpened(id) {
  const at = openOrder.indexOf(id);
  if (at >= 0) openOrder.splice(at, 1);
  openOrder.push(id);
}

/** 浮层关闭时注销。 */
export function markOverlayClosed(id) {
  const at = openOrder.indexOf(id);
  if (at >= 0) openOrder.splice(at, 1);
}

/** 该浮层现在是不是最上层（决定它有没有资格处理这次 Esc）。 */
export function isTopmostOverlay(id) {
  return openOrder.length > 0 && openOrder[openOrder.length - 1] === id;
}
