import { t } from '../i18n/index.js';
import { FEED_IDS, feedShortName } from '../state/feedChain.js';
import {
  markOverlayOpened,
  markOverlayClosed,
  isTopmostOverlay,
} from './escapeStack.js';

/** 009：在 Esc 归属表里的 id（与 commandDock 的搜索、设置面板互斥）。 */
const MENU_OVERLAY_ID = 'source-menu';

/**
 * R1：状态栏 chip 的四源菜单（OpenSky / adsb.lol / adsb.fi / 离线演示）。
 * 纯 DOM，无框架；role=menu + 键盘可达；外部点击/Escape 关闭。
 * 不新增定时器；dispose 摘除全部监听。
 */
export function createSourceMenu({
  doc = globalThis.document,
  anchor = null,
  onSelect = () => {},
  current = () => 'opensky',
} = {}) {
  if (!doc?.createElement) return { toggle() {}, close() {}, dispose() {} };
  const node = doc.createElement('div');
  node.id = 'source-menu';
  node.setAttribute('role', 'menu');
  node.hidden = true;
  const items = [...FEED_IDS, 'demo'].map((id) => {
    const button = doc.createElement('button');
    button.type = 'button';
    button.setAttribute('role', 'menuitemradio');
    button.dataset.feed = id;
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      close();
      onSelect(id);
    });
    node.appendChild(button);
    return { id, button };
  });
  doc.body.appendChild(node);
  // R3：涂装应用边界提示（菜单脚注，不占 layout 断言高度）。
  const note = doc.createElement('p');
  note.id = 'source-menu-note';
  node.appendChild(note);

  function paint() {
    const active = current();
    note.textContent = t(
      'Livery boundaries: 9 no-UV families show base paint only; approximate models use neutral paint; textures are Bluebell-licensed, local only.',
    );
    for (const { id, button } of items) {
      button.textContent =
        id === 'demo' ? t('Offline demo') : feedShortName(id);
      button.setAttribute('aria-checked', String(id === active));
      button.classList.toggle('is-active', id === active);
    }
  }

  function place() {
    const rect = anchor?.getBoundingClientRect?.();
    const view = doc.defaultView;
    if (!rect || !view) return;
    const margin = 8;
    const gap = 6;
    const host = anchor?.closest?.('#flight-status');
    const hostRect = host?.getBoundingClientRect?.();
    // R2：先把高度上限写死再量——手机上授权脚注会把菜单顶出视口底部。
    // 上限取「视口 60% 与 320px 的较小值」，超出后菜单内部滚动，不撑破页面。
    const baseMaxH = Math.min(Math.round(view.innerHeight * 0.6), 320);
    node.style.maxHeight = `${baseMaxH}px`;
    const box = node.getBoundingClientRect();
    const width = box.width || 200;
    const height = Math.min(box.height || 0, baseMaxH);
    const clampLeft = (left) =>
      Math.max(margin, Math.min(left, view.innerWidth - width - margin));
    const clampTop = (top) =>
      Math.max(margin, Math.min(top, view.innerHeight - height - margin));
    let left = clampLeft(rect.left);
    let top = rect.bottom + gap;
    let placed = false;
    // 锚点位于状态卡内：状态卡展开后若仍贴按钮下方，菜单会压在自家卡片上
    // （桌面 65×185px、320/390 底边 3px）并伸到演示面板/地图工具列上。
    // 改为相对整张状态卡定位：下方 → 上方 → 右侧（矮横屏）依次尝试。
    if (hostRect) {
      const hostLeft = clampLeft(hostRect.left);
      const below = hostRect.bottom + gap;
      const above = hostRect.top - gap - height;
      const rightLeft = hostRect.right + gap;
      if (below + height <= view.innerHeight - margin) {
        left = hostLeft;
        top = below;
        placed = true;
      } else if (above >= margin) {
        left = hostLeft;
        top = above;
        placed = true;
      } else if (
        rightLeft + width <= view.innerWidth - margin &&
        height <= view.innerHeight - margin * 2
      ) {
        left = rightLeft;
        top = clampTop(hostRect.top);
        placed = true;
      }
    }
    if (!placed) {
      // 默认贴在触发按钮下方；下方放不下就向上翻转；两边都放不下则夹在视口内。
      if (top + height > view.innerHeight - margin) {
        const above = rect.top - height - gap;
        top =
          above >= margin
            ? above
            : Math.max(margin, view.innerHeight - height - margin);
      }
    }
    // 所选位置下方空间不足时收缩高度上限，菜单内部滚动而不是溢出视口。
    const available = Math.max(0, Math.floor(view.innerHeight - margin - top));
    node.style.maxHeight = `${Math.min(baseMaxH, available)}px`;
    node.style.left = `${left}px`;
    node.style.top = `${top}px`;
  }

  function open() {
    paint();
    // 先可见再定位：量一个 hidden 元素只会得到 0×0，翻不翻转全靠猜。
    node.hidden = false;
    place();
    markOverlayOpened(MENU_OVERLAY_ID);
    items[0]?.button.focus?.();
  }
  function close() {
    node.hidden = true;
    markOverlayClosed(MENU_OVERLAY_ID);
  }
  function toggle() {
    if (node.hidden) open();
    else close();
  }

  const onDocClick = (event) => {
    if (node.hidden) return;
    if (node.contains(event.target) || anchor?.contains?.(event.target)) return;
    close();
  };
  const onKey = (event) => {
    if (node.hidden) return;
    // 009：任何浮层都可能压在菜单上（例如设置面板）。不先让位，
    // 一次 Esc 会把两层一起关掉。
    if (!isTopmostOverlay(MENU_OVERLAY_ID)) return;
    const buttons = items.map((item) => item.button);
    const at = buttons.indexOf(doc.activeElement);
    if (event.key === 'Escape') {
      // R1：Esc 只关菜单并把焦点还给触发按钮；消费按键，避免同一击
      // 继续冒泡到全局监听而取消当前跟踪目标。
      event.preventDefault();
      close();
      anchor?.focus?.();
      return;
    }
    // 009：Menu Button 模式的键盘导航——↑↓ 循环，Home/End 到两端。
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const next =
        (((at + step) % buttons.length) + buttons.length) % buttons.length;
      buttons[next]?.focus?.();
      return;
    }
    if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      buttons[event.key === 'Home' ? 0 : buttons.length - 1]?.focus?.();
      return;
    }
    // Tab 离开菜单即收起（与 popover 的 light-dismiss 一致），焦点照常前进。
    if (event.key === 'Tab') close();
  };
  doc.addEventListener('click', onDocClick, true);
  doc.addEventListener('keydown', onKey);

  return {
    toggle,
    close,
    get visible() {
      return !node.hidden;
    },
    dispose() {
      close();
      doc.removeEventListener('click', onDocClick, true);
      doc.removeEventListener('keydown', onKey);
      node.remove();
    },
  };
}
