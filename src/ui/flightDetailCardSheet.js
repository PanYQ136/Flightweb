/**
 * 手机底部抽屉：拖动改 bottom，松手记忆位置；桌面完全不接管。
 * 只依赖根节点、存储读取器和窗口尺寸，不触碰详情卡其它状态。
 */
export function createFlightDetailCardSheet({
  doc,
  root,
  getStorage,
  storageKey,
  minBottom = 88,
}) {
  let dragState = null;
  let safeInsets = null;
  const baseMinBottom = minBottom;

  const isMobile = () =>
    Boolean(doc.defaultView?.matchMedia?.('(max-width: 720px)').matches);

  /** 读取 env(safe-area-inset-top/bottom)：iPhone 17 Pro 等刘海/灵动岛机型的
   *  安全区是 CSS 媒体查询查不到的，只能靠探针元素的 padding 让浏览器解析。
   *  只在打开/尺寸变化后读一次并缓存，拖动 pointermove 不反复触发布局。 */
  const readSafeInsets = () => {
    const win = doc.defaultView;
    const host = doc.body || doc.documentElement;
    const read = (side) => {
      if (!win || !host) return 0;
      const probe = doc.createElement('div');
      probe.style.cssText = `position:fixed;visibility:hidden;pointer-events:none;padding-${side}:env(safe-area-inset-${side}, 0px);`;
      host.appendChild(probe);
      const prop = `padding${side[0].toUpperCase()}${side.slice(1)}`;
      const value = Number.parseFloat(win.getComputedStyle(probe)[prop]) || 0;
      probe.remove();
      return Math.max(0, value);
    };
    return { top: read('top'), bottom: read('bottom') };
  };
  const insets = () => {
    if (!safeInsets) safeInsets = readSafeInsets();
    return safeInsets;
  };
  /** 底部安全区（Home Indicator）上的最小留白：卡片不再沉进手势条。 */
  const minBottomPx = () => baseMinBottom + insets().bottom;

  const readSaved = () => {
    try {
      const raw = getStorage()?.getItem(storageKey);
      // getItem 未命中返回 null；旧实现 Number(null)=0 会被当成合法坐标，
      // 导致首次打开就被钉在 minBottom，CSS 的 148px+safe 定位永远不生效。
      if (raw == null || raw === '') return null;
      const n = Number(raw);
      return Number.isFinite(n) ? n : null;
    } catch {
      return null;
    }
  };

  const maxBottom = () => {
    const vh = doc.defaultView?.innerHeight || 800;
    const h = root.getBoundingClientRect().height || 0;
    // 顶端同样避开状态栏/灵动岛，拖到最上也不被安全区裁切。
    const minB = minBottomPx();
    return Math.max(minB, vh - h - 8 - insets().top);
  };

  const applyPosition = () => {
    if (!isMobile()) {
      root.style.bottom = '';
      return;
    }
    const saved = readSaved();
    if (saved != null) {
      root.style.bottom = `${Math.min(
        maxBottom(),
        Math.max(minBottomPx(), saved),
      )}px`;
    } else if (!dragState) {
      // 默认停在状态摘要同高（88px + safe-bottom），对应 minBottomPx()。
      root.style.bottom = `${minBottomPx()}px`;
    }
  };

  const onDragStart = (event) => {
    if (!isMobile() || event.button !== 0) return;
    if (event.target?.closest?.('button, a')) return;
    const rect = root.getBoundingClientRect();
    const vh = doc.defaultView?.innerHeight || 800;
    safeInsets = null;
    dragState = {
      pointerId: event.pointerId,
      startY: event.clientY,
      startBottom: vh - rect.bottom,
    };
    root.classList.add('is-dragging');
    try {
      root.setPointerCapture?.(event.pointerId);
    } catch {
      /* 不支持 pointer capture 时 document 监听仍可拖动。 */
    }
    event.preventDefault();
  };

  const onDragMove = (event) => {
    if (!dragState || event.pointerId !== dragState.pointerId) return;
    const next = Math.min(
      maxBottom(),
      Math.max(
        minBottomPx(),
        dragState.startBottom - (event.clientY - dragState.startY),
      ),
    );
    root.style.bottom = `${next}px`;
  };

  const onDragEnd = (event) => {
    if (!dragState || event.pointerId !== dragState.pointerId) return;
    const bottom = parseFloat(root.style.bottom || '');
    if (Number.isFinite(bottom)) {
      try {
        getStorage()?.setItem(storageKey, String(Math.round(bottom)));
      } catch {
        /* 无存储时仍保留本次位置。 */
      }
    }
    dragState = null;
    root.classList.remove('is-dragging');
  };

  const onResize = () => {
    if (dragState) return;
    safeInsets = null;
    applyPosition();
    if (isMobile() && root.style.bottom && root.style.bottom !== 'auto') {
      root.style.bottom = `${Math.min(
        maxBottom(),
        Math.max(minBottomPx(), parseFloat(root.style.bottom) || minBottomPx()),
      )}px`;
    }
  };

  root.querySelector('.fd-head')?.addEventListener('pointerdown', onDragStart);
  doc.addEventListener('pointermove', onDragMove);
  doc.addEventListener('pointerup', onDragEnd);
  doc.addEventListener('pointercancel', onDragEnd);
  doc.defaultView?.addEventListener('resize', onResize);

  return {
    applyPosition,
    dispose() {
      doc.removeEventListener('pointermove', onDragMove);
      doc.removeEventListener('pointerup', onDragEnd);
      doc.removeEventListener('pointercancel', onDragEnd);
      doc.defaultView?.removeEventListener('resize', onResize);
    },
  };
}
