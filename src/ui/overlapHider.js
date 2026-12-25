/**
 * HUD 功能组件重叠避让：当一个展开态浮层（如 #gpu-badge 悬停监控卡）暂时
 * 覆盖到其他功能组件时，给被覆盖组件加 `data-overlap-hidden`，由 CSS 暂时
 * visibility:hidden + pointer-events:none；浮层收起或不再相交后自动恢复。
 *
 * 只改属性、不移动/缩放布局，也不触碰组件自身的 hidden / aria / 状态；
 * 组件因业务状态隐藏（hidden / display:none / visibility:hidden）时不重复标记。
 */

export const OVERLAP_HIDDEN_ATTR = 'data-overlap-hidden';

/** 会被瞬态展开浮层临时避让的 HUD 功能组件（不含纯展示署名与全屏灯箱）。 */
export const HUD_OVERLAP_SELECTOR = [
  '#flight-status',
  '#map-controls',
  '#map-tools',
  '#weather-suite',
  '#airport-detail',
  '#flight-detail',
  '#demo-scenario-panel',
  '#command-dock',
  '#command-dock .cd-search',
  '#command-dock .cd-overlay',
  '#dock-extras',
  '#camera-altitude',
  '#settings-panel',
].join(', ');

export function rectsIntersect(a, b) {
  if (!a || !b) return false;
  const eps = 0.5;
  return (
    a.left < b.right - eps &&
    a.right > b.left + eps &&
    a.top < b.bottom - eps &&
    a.bottom > b.top + eps
  );
}

function computedStyleOf(doc, el) {
  try {
    const win = doc?.defaultView;
    if (win?.getComputedStyle) return win.getComputedStyle(el);
    if (globalThis.getComputedStyle) return globalThis.getComputedStyle(el);
  } catch {
    /* 跨文档或 fake DOM 取不到样式时按可见处理 */
  }
  return null;
}

export function createOverlapHider({
  doc = globalThis.document,
  exclude = null,
  selector = HUD_OVERLAP_SELECTOR,
} = {}) {
  const hidden = new Set();

  function restore() {
    for (const el of hidden) {
      el.removeAttribute?.(OVERLAP_HIDDEN_ATTR);
    }
    hidden.clear();
  }

  /**
   * 按给定矩形重新计算需要临时隐藏的组件；返回当前被隐藏的节点数组。
   * rect 为空 / 不存在时恢复全部。
   */
  function update(rect) {
    if (!rect || !doc?.querySelectorAll) {
      restore();
      return [];
    }
    const candidates = doc.querySelectorAll(selector);
    const next = new Set();
    for (const el of candidates) {
      if (!el || el === exclude) continue;
      if (exclude?.contains?.(el)) continue;
      if (el.hidden) continue;
      const box = el.getBoundingClientRect?.();
      if (!box || box.width <= 0 || box.height <= 0) continue;
      if (!rectsIntersect(rect, box)) continue;
      // 业务态已隐藏的组件无需重复接管；已经由本守卫隐藏的继续保留。
      if (!hidden.has(el)) {
        const cs = computedStyleOf(doc, el);
        if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) {
          continue;
        }
      }
      next.add(el);
    }

    for (const el of [...hidden]) {
      if (!next.has(el)) {
        el.removeAttribute?.(OVERLAP_HIDDEN_ATTR);
        hidden.delete(el);
      }
    }
    for (const el of next) {
      if (hidden.has(el)) continue;
      el.setAttribute?.(OVERLAP_HIDDEN_ATTR, 'true');
      hidden.add(el);
    }
    return [...hidden];
  }

  return {
    update,
    restore,
    get hidden() {
      return [...hidden];
    },
  };
}
