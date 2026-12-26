/**
 * 底部命令坞按钮：默认迷你（仅图标），鼠标悬停 / 键盘聚焦时单个按钮
 * 从迷你态向上展开为“图标 + 文字”的完整态，移开或失焦后收回。
 *
 * 约定：
 *  - 任意时刻最多一个按钮带 data-dock-open="true"，相邻按钮由 flex 布局
 *    随宽度过渡平滑让位；
 *  - 展开的只是按钮本身，不新建浮层；按钮底边锚定在坞内基线上，像
 *    macOS Dock 悬停图标一样只向上长高、横向变宽，坞条本身不增高；
 *    搜索 / 工作台 / 回放 / 设置 / 天气原有二级面板的开合与互斥逻辑不变；
 *  - 整颗按钮从迷你尺寸直接过渡到实测完整宽度（与实时航班卡、GPU 徽标的
 *    宽度过渡同思路），高度与图标缩放同步展开，文字始终在完整布局位、
 *    由按钮外框逐帧揭开；
 *  - 时长取自 panelJelly 写入的 --gev-panel-duration，果冻回弹复用
 *    panelJelly.js 的 scale 弹簧，锚定底边中心向上回弹；
 *  - 触屏不触发悬停展开，鼠标点按后即使按钮保留焦点也不因 focus 卡住。
 */

export const DOCK_TAB_OPEN_ATTR = 'data-dock-open';
export const DOCK_TAB_MEASURE_ATTR = 'data-dock-measure';
export const DOCK_TAB_HOVER_CLOSE_MS = 260;

/** 取按钮文字自然宽度并写入 --dock-label-w；同时实测完整态宽度写入 --dock-full-w。 */
export function measureDockTabLabel(btn, host = null) {
  const label = btn?.querySelector?.('.dock-tab-label');
  if (!label) return 0;
  let width = Math.ceil(label.scrollWidth || 0);
  if (!width && label.style) {
    const prev = label.style.width;
    label.style.width = 'auto';
    width = Math.ceil(label.getBoundingClientRect?.().width || 0);
    label.style.width = prev;
  }
  btn.style?.setProperty?.('--dock-label-w', `${width}px`);
  const fullWidth = measureDockTabFullWidth(btn, host);
  if (fullWidth > 0) {
    btn.style?.setProperty?.('--dock-full-w', `${fullWidth.toFixed(2)}px`);
  }
  return width;
}

/**
 * 用离屏克隆量按钮完整态外框宽度，避免动原按钮导致样式已提前落到完整态、
 * 真正展开时 width 过渡没有起点。克隆挂在坞根（不进 #dock-tabs，避免触发
 * 本模块的 childList 观察循环），fixed 离屏、不参与布局，读完立即移除。
 */
function measureDockTabFullWidth(btn, host) {
  const parent =
    host ?? btn?.closest?.('#command-dock') ?? btn?.parentNode ?? null;
  if (!btn?.cloneNode || !parent?.appendChild) return 0;
  const clone = btn.cloneNode(true);
  clone.removeAttribute?.(DOCK_TAB_OPEN_ATTR);
  clone.setAttribute?.(DOCK_TAB_MEASURE_ATTR, 'true');
  clone.setAttribute?.('aria-hidden', 'true');
  clone.style.position = 'fixed';
  clone.style.left = '-9999px';
  clone.style.top = '0';
  clone.style.visibility = 'hidden';
  clone.style.pointerEvents = 'none';
  parent.appendChild(clone);
  const width = clone.getBoundingClientRect?.().width || 0;
  clone.remove?.();
  return width;
}

export function installDockTabMotion(doc = globalThis.document) {
  const root = doc?.querySelector?.('#command-dock');
  const win = doc?.defaultView ?? globalThis;
  if (!root || !doc?.addEventListener) {
    return { refresh() {}, dispose() {} };
  }

  const tabsHost = root.querySelector?.('#dock-tabs') ?? root;
  const bound = root; // 统一在坞上做事件委托，按钮动态追加也无需重绑。
  let openEl = null;
  let hoverEl = null;
  let focusEl = null;
  let closeTimer = 0;
  let measureRaf = 0;
  let focusRaf = 0;
  let disposed = false;

  const tabOf = (target) => {
    const el = target?.closest?.('.dock-tab');
    return el && bound.contains(el) ? el : null;
  };
  const connected = (el) => Boolean(el?.isConnected && bound.contains(el));

  const measureAll = () => {
    for (const btn of bound.querySelectorAll('.dock-tab')) {
      measureDockTabLabel(btn, bound);
    }
  };
  const scheduleMeasure = () => {
    if (disposed || measureRaf) return;
    if (typeof win.requestAnimationFrame !== 'function') {
      measureAll();
      return;
    }
    measureRaf = win.requestAnimationFrame(() => {
      measureRaf = 0;
      measureAll();
    });
  };

  const clearCloseTimer = () => {
    if (closeTimer) {
      win.clearTimeout(closeTimer);
      closeTimer = 0;
    }
  };

  const desired = () => {
    if (connected(hoverEl)) return hoverEl;
    if (connected(focusEl)) return focusEl;
    // 面板打开期间（含反向缩回形变）对应按钮保持完整胶囊，根部始终连着坞；
    // 面板完全收回后 dockPanelMorph 才摘掉 data-dock-panel-open，再缩回迷你态。
    const pinned = bound.querySelector?.(
      '.dock-tab[data-dock-panel-open="true"]',
    );
    if (connected(pinned)) return pinned;
    return null;
  };

  /** 同步唯一展开态；旧按钮立刻收起属性，新按钮立刻展开。 */
  const sync = () => {
    clearCloseTimer();
    const next = desired();
    if (next === openEl) {
      if (next) measureDockTabLabel(next, bound);
      return;
    }
    if (openEl) openEl.removeAttribute(DOCK_TAB_OPEN_ATTR);
    openEl = next;
    if (next) {
      measureDockTabLabel(next, bound);
      next.setAttribute(DOCK_TAB_OPEN_ATTR, 'true');
    }
  };

  const scheduleClose = () => {
    clearCloseTimer();
    if (hoverEl || focusEl) {
      sync();
      return;
    }
    closeTimer = win.setTimeout(() => {
      closeTimer = 0;
      if (!hoverEl && !focusEl) sync();
    }, DOCK_TAB_HOVER_CLOSE_MS);
  };

  const onPointerOver = (event) => {
    if (event.pointerType && event.pointerType !== 'mouse') return;
    const btn = tabOf(event.target);
    if (!btn) return;
    if (hoverEl === btn) {
      if (closeTimer) sync();
      return;
    }
    hoverEl = btn;
    sync();
  };

  const onPointerOut = (event) => {
    if (event.pointerType && event.pointerType !== 'mouse') return;
    const btn = tabOf(event.target);
    if (!btn || hoverEl !== btn) return;
    const related = event.relatedTarget;
    if (related && btn.contains?.(related)) return;
    // 指针进入该按钮打开的二级面板（搜索/工作台/回放/设置/天气）时保持按钮
    // 展开：面板底边正锚在按钮顶边，移上去不能让胶囊先塌掉。
    if (
      related &&
      related.closest?.(
        '.cd-search, .cd-overlay, #settings-panel, #weather-suite',
      )
    ) {
      return;
    }
    hoverEl = null;
    scheduleClose();
  };

  const onPointerLeave = (event) => {
    if (event.pointerType && event.pointerType !== 'mouse') return;
    if (!hoverEl) return;
    hoverEl = null;
    scheduleClose();
  };

  const focusVisible = (btn) => {
    try {
      return Boolean(btn.matches?.(':focus-visible'));
    } catch {
      return false;
    }
  };
  const checkFocus = (btn) => {
    if (doc.activeElement !== btn) return;
    if (!focusVisible(btn)) return;
    if (focusEl === btn) return;
    focusEl = btn;
    sync();
  };
  const onFocusIn = (event) => {
    const btn = tabOf(event.target);
    if (!btn) return;
    if (focusVisible(btn)) {
      checkFocus(btn);
      return;
    }
    // 部分引擎在 focusin 当帧尚未算好 :focus-visible，下一帧复核一次。
    if (typeof win.requestAnimationFrame !== 'function') return;
    if (focusRaf) win.cancelAnimationFrame?.(focusRaf);
    focusRaf = win.requestAnimationFrame(() => {
      focusRaf = 0;
      checkFocus(btn);
    });
  };
  const onFocusOut = (event) => {
    const btn = tabOf(event.target);
    if (!btn) return;
    const related = event.relatedTarget;
    if (related && btn.contains?.(related)) return;
    if (focusEl === btn) focusEl = null;
    scheduleClose();
  };

  bound.addEventListener('pointerover', onPointerOver);
  bound.addEventListener('pointerout', onPointerOut);
  bound.addEventListener('pointerleave', onPointerLeave);
  bound.addEventListener('focusin', onFocusIn);
  bound.addEventListener('focusout', onFocusOut);
  win.addEventListener?.('resize', scheduleMeasure);

  const onTabsMutation = () => {
    scheduleMeasure();
    // aria-expanded / data-dock-panel-open 变化会改变“应保持展开”的按钮。
    sync();
  };
  const observer = win.MutationObserver
    ? new win.MutationObserver(onTabsMutation)
    : null;
  observer?.observe(tabsHost, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['aria-expanded', 'data-dock-panel-open'],
  });
  doc.fonts?.ready?.then?.(scheduleMeasure).catch?.(() => {});

  measureAll();

  return {
    refresh: measureAll,
    dispose() {
      disposed = true;
      clearCloseTimer();
      if (measureRaf) win.cancelAnimationFrame?.(measureRaf);
      if (focusRaf) win.cancelAnimationFrame?.(focusRaf);
      measureRaf = 0;
      focusRaf = 0;
      observer?.disconnect();
      bound.removeEventListener('pointerover', onPointerOver);
      bound.removeEventListener('pointerout', onPointerOut);
      bound.removeEventListener('pointerleave', onPointerLeave);
      bound.removeEventListener('focusin', onFocusIn);
      bound.removeEventListener('focusout', onFocusOut);
      win.removeEventListener?.('resize', scheduleMeasure);
      if (openEl) openEl.removeAttribute(DOCK_TAB_OPEN_ATTR);
      openEl = null;
      hoverEl = null;
      focusEl = null;
    },
  };
}
