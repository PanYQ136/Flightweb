/**
 * D-5：共享工具条按钮工厂。原先 mapControls / commandDock / mapTools /
 * dockExtras 各自复制 createElement('button') 骨架，现收口于此。
 *
 * 属性写入顺序与四份原实现逐位一致：id → type → className → textContent →
 * title → aria-label。差异（类名、显示字形 vs 文案、aria 文案）全部参数化。
 */
export function createToolbarButton({
  doc = globalThis.document,
  id,
  className,
  text,
  label,
}) {
  const b = doc.createElement('button');
  b.id = id;
  b.type = 'button';
  b.className = className;
  b.textContent = text;
  b.title = label;
  b.setAttribute('aria-label', label);
  return b;
}
