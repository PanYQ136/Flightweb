/**
 * “实时航班”状态卡折叠控制器。
 *
 * 单一状态源是 `#flight-status[data-collapsed]`，动画全部交给 CSS
 * （面板时长 + --ease-out-strong，scale 弹簧由 panelJelly.js 负责），
 * 本模块只切属性、不管高度测量。
 *
 * 触发面只有它自己：折叠态整块迷你面板都是热区（标题 button 铺满）。
 * 底部坞与详情卡各管各的二级面板，不再借它们展开本卡。
 *
 * 交互约定：
 *   - 默认收起为迷你卡（120×44）；点击标题展开并钉住。
 *   - 指针移入迷你卡 → 临时展开但不钉住，移开 260ms 后收起。
 *   - 悬停刚展开还没钉住时，第一次点击只钉住（避免“移过去展开、点一下又收起”）；
 *     已钉住再点才收起。
 *
 * 只用浏览器原生 API（pointerenter/pointerleave / CustomEvent），不新增请求或轮询。
 */
const HOVER_CLOSE_MS = 260;

export function createStatusFold({ doc = globalThis.document } = {}) {
  const panel = doc?.querySelector?.('#flight-status') ?? null;
  const toggle = panel?.querySelector?.('.status-toggle') ?? null;
  const fold = panel?.querySelector?.('#status-fold') ?? null;
  if (!panel || !toggle) {
    return {
      expand() {},
      collapse() {},
      toggle() {},
      dispose() {},
      get collapsed() {
        return false;
      },
    };
  }

  let expanded = panel.dataset.collapsed !== 'true';
  // 默认迷你，只有点击才钉住；悬停只是临时预览。
  let pinned = false;
  let closeTimer = 0;

  function apply(next) {
    if (expanded === next) return;
    expanded = next;
    panel.dataset.collapsed = String(!next);
    toggle.setAttribute('aria-expanded', String(next));
    // 折叠后内容不可见也不可聚焦；inert 是原生 HTML 属性，Chrome 102+。
    if (fold) fold.inert = !next;
    panel.dispatchEvent(
      new CustomEvent('flight-status-toggle', {
        detail: { expanded: next },
        bubbles: true,
      }),
    );
  }

  const clearCloseTimer = () => {
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = 0;
    }
  };

  function expand({ pin = false } = {}) {
    clearCloseTimer();
    if (pin) pinned = true;
    if (!expanded) apply(true);
  }

  function collapse() {
    clearCloseTimer();
    pinned = false;
    if (!expanded) return;
    apply(false);
  }

  function onToggleClick() {
    if (!expanded) {
      expand({ pin: true });
      return;
    }
    // 悬停刚展开还没钉住时，第一次点击先钉住；已钉住再点才收起。
    if (!pinned) {
      pinned = true;
      return;
    }
    collapse();
  }

  function onPointerEnter(event) {
    // 触屏没有 hover 语义，避免点按后被 pointerenter 当成悬停。
    if (event.pointerType && event.pointerType !== 'mouse') return;
    clearCloseTimer();
    if (!expanded) expand();
  }

  function onPointerLeave(event) {
    if (event.pointerType && event.pointerType !== 'mouse') return;
    if (!expanded || pinned) return;
    clearCloseTimer();
    closeTimer = setTimeout(() => {
      closeTimer = 0;
      if (!pinned && expanded) collapse();
    }, HOVER_CLOSE_MS);
  }

  toggle.addEventListener('click', onToggleClick);
  panel.addEventListener('pointerenter', onPointerEnter);
  panel.addEventListener('pointerleave', onPointerLeave);

  // 同步初始态（HTML 默认 data-collapsed="true"）。
  toggle.setAttribute('aria-expanded', String(expanded));
  if (fold) fold.inert = !expanded;

  return {
    expand,
    collapse,
    toggle: onToggleClick,
    get collapsed() {
      return !expanded;
    },
    dispose() {
      clearCloseTimer();
      toggle.removeEventListener('click', onToggleClick);
      panel.removeEventListener('pointerenter', onPointerEnter);
      panel.removeEventListener('pointerleave', onPointerLeave);
    },
  };
}
