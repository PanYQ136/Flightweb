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

  const isMobile = () =>
    Boolean(doc.defaultView?.matchMedia?.('(max-width: 720px)').matches);

  const readSaved = () => {
    try {
      const raw = getStorage()?.getItem(storageKey);
      const n = Number(raw);
      return Number.isFinite(n) ? n : null;
    } catch {
      return null;
    }
  };

  const maxBottom = () => {
    const vh = doc.defaultView?.innerHeight || 800;
    const h = root.getBoundingClientRect().height || 0;
    return Math.max(minBottom, vh - h - 8);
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
        Math.max(minBottom, saved),
      )}px`;
    } else if (!dragState) {
      root.style.bottom = '';
    }
  };

  const onDragStart = (event) => {
    if (!isMobile() || event.button !== 0) return;
    if (event.target?.closest?.('button, a')) return;
    const rect = root.getBoundingClientRect();
    const vh = doc.defaultView?.innerHeight || 800;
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
        minBottom,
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
    applyPosition();
    if (isMobile() && root.style.bottom && root.style.bottom !== 'auto') {
      root.style.bottom = `${Math.min(
        maxBottom(),
        Math.max(minBottom, parseFloat(root.style.bottom) || minBottom),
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
