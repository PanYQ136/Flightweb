/**
 * 底栏二级面板「从按钮里长出来」的连续形变。
 *
 * 五个功能面板（搜索 / 工作台 / 回放 / 设置 / 天气）不再各自定位、淡入或
 * 弹簧缩放，而是统一遵守一条几何契约：
 *  - 面板底边永远贴在对应底栏按钮的顶边上（重叠 1px 让两颗表面接缝消失）；
 *  - 横向以对应按钮中线为锚点，超出视口安全边距时才向回夹；
 *  - 展开时先把按钮保持为完整胶囊，再从按钮顶边以同样的圆角、同样的
 *    蓝色表面长出一条窄条，向上、向两侧连续展开成完整面板，最后内容渐显；
 *  - 收起时内容先退场，整张面板沿同一条路径缩回按钮顶边，再交还按钮胶囊
 *    让它缩回迷你态。
 *
 * 定位用 offsetParent 局部坐标写入（搜索/工作台/回放挂在 #command-dock 内，
 * 设置/天气挂在宿主容器内）；命令坞在按钮展开时自身宽度会变化，因此对坞内
 * 面板取「按钮完全展开后的坞几何」作为坐标系，避免面板跟着坞左右漂移。
 */

import { measureDockTabLabel } from './dockTabMotion.js';
import { createOverlapHider } from './overlapHider.js';

const PANEL_OPEN_ATTR = 'data-dock-panel-open';
const CONTENT_HIDDEN_ATTR = 'data-dock-panel-content';
const CLOSING_ATTR = 'data-dock-closing';
const MORPH_ATTR = 'data-dock-morph';
const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

/** 面板展开时会被它临时避让的 HUD 组件：命中即打 data-overlap-hidden 隐藏，
 *  不再被面板盖住一半（窄屏/矮横屏会压到 GPU 徽标、指南针三件套等）。 */
const PANEL_OVERLAP_SELECTOR = [
  '#flight-status',
  '#map-controls',
  '#map-tools',
  '#gpu-badge',
  '#airport-detail',
  '#flight-detail',
  '#demo-scenario-panel',
  '#dock-extras',
  '#camera-altitude',
].join(', ');

const SPECS = [
  {
    key: 'search',
    panel: '#command-dock .cd-search',
    trigger: '#cd-btn-search',
    isOpen: (el) => el.classList.contains('is-open'),
    width: () => 400,
    maxHeight: 520,
  },
  {
    key: 'workbench',
    panel: '#cd-workbench',
    trigger: '#cd-btn-panels',
    isOpen: (el) => !el.hidden,
    width: () => 420,
    maxHeight: 580,
  },
  {
    key: 'replay',
    panel: '#cd-replay-panel',
    trigger: '#cd-btn-replay',
    isOpen: (el) => !el.hidden,
    width: () => 420,
    maxHeight: 580,
  },
  {
    key: 'settings',
    panel: '#settings-panel',
    trigger: '#dx-settings',
    isOpen: (el) => !el.hidden,
    width: (el) => (el.classList.contains('is-quality-page') ? 430 : 360),
    maxHeight: 760,
  },
  {
    key: 'weather',
    panel: '#weather-suite',
    trigger: '#dx-weather',
    isOpen: (el) => !el.hidden,
    width: () => 384,
    maxHeight: 620,
  },
];

const DEFAULT_ACTIVE_BG = 'rgba(44, 102, 168, 0.92)';
const DEFAULT_ACTIVE_BORDER = 'rgba(88, 166, 255, 0.58)';

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function lerp(from, to, t) {
  return from + (to - from) * t;
}

function px(value) {
  return Number.parseFloat(value) || 0;
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

/** 与底栏按钮同向的起步曲线：前段就明显位移，后段平缓收束。 */
function easeGrow(t) {
  return 1 - Math.pow(1 - clamp(t, 0, 1), 2.4);
}

/** 收起用对称缓入缓出，像被按钮重新吸回去。 */
function easeRetract(t) {
  const x = clamp(t, 0, 1);
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}

/** 形状越大展开时间略长，但始终短于左侧实时航班卡的 550ms。 */
export function dockPanelMorphDuration(width, height) {
  const size = Math.sqrt(Math.max(0, width) * Math.max(0, height));
  return Math.round(clamp(320 + size * 0.24, 340, 430) / 10) * 10;
}

/** 面板相对最终自身盒子的起始裁剪（收起终点）：贴在按钮顶边的一条同宽圆角窄条。 */
function startClip(panelRect, anchorRect, buttonRadius) {
  const width = Math.max(1, panelRect.width);
  const visLeft = clamp(anchorRect.left - panelRect.left, 0, width - 8);
  const visRight = clamp(
    anchorRect.right - panelRect.left,
    visLeft + Math.min(8, width - visLeft),
    width,
  );
  return {
    top: Math.max(0, panelRect.height - 2),
    right: width - visRight,
    bottom: 0,
    left: visLeft,
    radius: buttonRadius,
  };
}

/** 展开起点：迷你按钮宽度、以最终按钮中线为轴的 2px 窄条，长在面板最终盒内。 */
function startClipOpen(layout, buttonRadius) {
  const width = Math.max(1, layout.width);
  const cxRel = layout.anchor.cx - layout.left;
  const half = Math.max(12, layout.miniW) / 2;
  const visLeft = clamp(cxRel - half, 0, width - 8);
  const visRight = clamp(
    cxRel + half,
    visLeft + Math.min(8, width - visLeft),
    width,
  );
  return {
    top: Math.max(0, layout.panelRect.height - 2),
    right: width - visRight,
    bottom: 0,
    left: visLeft,
    radius: buttonRadius,
  };
}

function clipString(top, right, bottom, left, radius) {
  return `inset(${round2(top)}px ${round2(right)}px ${round2(bottom)}px ${round2(left)}px round ${round2(radius)}px)`;
}

/** 动画结束后的落点（完整面板），裁剪全开、圆角取面板自身圆角。 */
function endClip(panel, panelRect) {
  const cs = getComputedStyle(panel);
  const radius = px(cs.borderTopLeftRadius) || 24;
  return { top: 0, left: 0, right: 0, bottom: 0, radius };
}

function buildClipFrames(start, end, duration, mode) {
  const count = 18;
  const frames = [];
  for (let i = 0; i <= count; i += 1) {
    const t = i / count;
    const p = mode === 'close' ? easeRetract(t) : easeGrow(t);
    frames.push({
      offset: t,
      clipPath: clipString(
        lerp(start.top, end.top, p),
        lerp(start.right, end.right, p),
        lerp(start.bottom, end.bottom, p),
        lerp(start.left, end.left, p),
        lerp(start.radius, end.radius, p),
      ),
    });
  }
  // 合成器对字符串首尾帧敏感：显式钉死 0/1，避免取整误差留下半像素缝。
  frames[0].clipPath = clipString(
    start.top,
    start.right,
    start.bottom,
    start.left,
    start.radius,
  );
  frames[frames.length - 1].clipPath = clipString(
    end.top,
    end.right,
    end.bottom,
    end.left,
    end.radius,
  );
  return frames;
}

function readColor(style, prop, fallback) {
  const value = style?.[prop] || '';
  if (!value || value === 'transparent' || value === 'rgba(0, 0, 0, 0)') {
    return fallback;
  }
  return value;
}

/**
 * 计算按钮完全展开后的锚点，以及面板最终应落的视口矩形。
 * 触发按钮展开时，自身中心 x 在视口里保持不变（坞整体居中、宽度同步增加），
 * 所以即使悬停预览在按钮长到一半时开始，也能按最终几何一次算准。
 */
function measureLayout(panel, trigger) {
  const win = panel.ownerDocument?.defaultView || globalThis;
  const doc = panel.ownerDocument;
  const vw = win.innerWidth || doc.documentElement?.clientWidth || 1280;
  const vh = win.innerHeight || doc.documentElement?.clientHeight || 800;
  const dock = trigger.closest?.('#command-dock') || null;
  const tabs = trigger.parentElement;
  const tabEls = tabs
    ? [...tabs.children].filter((el) => el.classList?.contains('dock-tab'))
    : [trigger];

  let fullW = px(trigger.style.getPropertyValue('--dock-full-w'));
  if (!(fullW > 0)) {
    try {
      measureDockTabLabel(trigger, dock || undefined);
    } catch {
      /* 离屏/测试 DOM 无布局时退回当前宽度 */
    }
    fullW = px(trigger.style.getPropertyValue('--dock-full-w'));
  }
  const curBtn = trigger.getBoundingClientRect();
  if (!(fullW > 0)) fullW = Math.max(curBtn.width || 36, 36);

  const tcs = getComputedStyle(trigger);
  const openH = px(tcs.getPropertyValue('--dock-open-h')) || 48;

  // 触发按钮加宽时其中心在坞里守恒（坞整体居中、宽度同步增加）；真正会
  // 改变它中心的是其他按钮还在过渡中的宽度：前置按钮每多 1px 把中心推右
  // 0.5px，后置按钮每多 1px 把中心拉左 0.5px。按迷你态目标宽度抵掉这部分
  // 位移，就能在任意动画中间时刻一次算准最终中心，且不依赖 padding/gap 细节。
  const triggerIndex = tabEls.indexOf(trigger);
  let beforeDelta = 0;
  let afterDelta = 0;
  tabEls.forEach((el, index) => {
    if (el === trigger) return;
    const miniW = Math.max(
      24,
      px(getComputedStyle(el).getPropertyValue('--dock-mini-w')) || 36,
    );
    const curW = el.getBoundingClientRect?.().width || miniW;
    const delta = miniW - curW;
    if (index < triggerIndex) beforeDelta += delta;
    else if (index > triggerIndex) afterDelta += delta;
  });
  const curCx = curBtn.left + curBtn.width / 2;
  const cx = dock ? curCx + beforeDelta / 2 - afterDelta / 2 : curCx;

  // 底边锚点：按钮底边固定，完整态向上长高 openH。
  const buttonBottom = curBtn.bottom;
  const finalTop = buttonBottom - openH;
  const anchor = {
    cx,
    left: cx - fullW / 2,
    right: cx + fullW / 2,
    top: finalTop,
    bottom: buttonBottom,
    width: fullW,
    height: openH,
  };

  const mobile = vw <= 720;
  const spec = SPECS.find((s) => panel.matches?.(s.panel));
  const prefW = Math.max(220, Number(spec?.width?.(panel) || 360));
  const width = mobile
    ? Math.min(prefW, Math.max(220, vw - 72))
    : Math.min(prefW, Math.max(240, vw - 24));
  const edge = mobile ? 11 : 10;
  const maxLeft = mobile
    ? Math.max(edge, vw - 61 - width)
    : Math.max(edge, vw - edge - width);
  const left = clamp(anchor.cx - width / 2, edge, maxLeft);
  // 面板底边压在按钮顶边上 1px：同色/同边框接合处不留亮缝。
  const bottomY = anchor.top + 1;
  const topMargin = vh <= 420 ? 6 : 10;
  const available = Math.max(96, Math.floor(bottomY - topMargin));
  const maxHeight = Math.max(96, Math.min(spec?.maxHeight || 580, available));

  const dockRect = dock?.getBoundingClientRect?.() || curBtn;
  const dockCs = dock ? getComputedStyle(dock) : null;
  const borderL = dockCs ? px(dockCs.borderLeftWidth) : 0;
  const borderT = dockCs ? px(dockCs.borderTopWidth) : 0;
  const finalDockWidth =
    dockRect.width + (fullW - curBtn.width) + beforeDelta + afterDelta;
  const finalDockLeft = dockRect.left + dockRect.width / 2 - finalDockWidth / 2;

  // 坐标换算到 offsetParent 的 padding box 原点。
  const op = panel.offsetParent || panel.parentElement || doc.body;
  const insideDock = Boolean(
    dock && op && dock.contains?.(panel) && op === dock,
  );
  let originLeft;
  let originBottom;
  if (insideDock) {
    originLeft = finalDockLeft + borderL;
    originBottom = dockRect.top + borderT + dock.clientHeight;
  } else {
    const opRect = op.getBoundingClientRect();
    originLeft = opRect.left + (op.clientLeft || 0);
    originBottom =
      opRect.top + (op.clientTop || 0) + (op.clientHeight || opRect.height);
  }
  const localLeft = left - originLeft;
  const localBottom = originBottom - bottomY;

  const style = panel.style;
  style.position = 'absolute';
  style.left = `${round2(localLeft)}px`;
  style.bottom = `${round2(localBottom)}px`;
  style.top = 'auto';
  style.right = 'auto';
  style.marginLeft = '0px';
  style.marginRight = '0px';
  style.marginTop = '0px';
  style.marginBottom = '0px';
  style.width = `${round2(width)}px`;
  style.maxWidth = 'none';
  style.maxHeight = `${maxHeight}px`;
  style.transform = 'none';
  style.translate = 'none';

  const panelRect = panel.getBoundingClientRect();
  return {
    trigger,
    dock,
    anchor,
    curBtn,
    width,
    maxHeight,
    miniW: Math.max(
      24,
      px(getComputedStyle(trigger).getPropertyValue('--dock-mini-w')) || 36,
    ),
    edge,
    maxLeft,
    left,
    bottomY,
    localLeft,
    localBottom,
    panelRect,
    vw,
    vh,
  };
}

/** 打开形变期间每一帧按「触发按钮此刻的真实矩形」重新锚定面板：
 *  按钮长高时底边跟着上移、坞向两侧变宽时水平中线始终贴着按钮，
 *  避免面板被坞平移带偏而看起来不是从按钮里长出来的。 */
function syncOpenAnchor(panel, layout) {
  const trigger = layout.trigger;
  if (!trigger?.isConnected) return;
  const br = trigger.getBoundingClientRect();
  const left = clamp(
    br.left + br.width / 2 - layout.width / 2,
    layout.edge,
    layout.maxLeft,
  );
  const bottomY = br.top + 1;
  const doc = panel.ownerDocument;
  const op = panel.offsetParent || panel.parentElement || doc.body;
  const opRect = op.getBoundingClientRect();
  const originLeft = opRect.left + (op.clientLeft || 0);
  const originBottom =
    opRect.top + (op.clientTop || 0) + (op.clientHeight || opRect.height);
  panel.style.left = `${round2(left - originLeft)}px`;
  panel.style.bottom = `${round2(originBottom - bottomY)}px`;
}

function applyLayout(panel, layout) {
  const style = panel.style;
  style.left = `${round2(layout.localLeft)}px`;
  style.bottom = `${round2(layout.localBottom)}px`;
  style.top = 'auto';
  style.right = 'auto';
  style.width = `${round2(layout.width)}px`;
  style.maxHeight = `${layout.maxHeight}px`;
}

export function installDockPanelMorph(doc = globalThis.document) {
  const win = doc?.defaultView ?? globalThis;
  if (!doc?.querySelector || !win?.MutationObserver) {
    return { refresh() {}, dispose() {} };
  }

  const reduced = win.matchMedia?.(REDUCED_MOTION_QUERY);
  const states = new Map();
  const overlapHider = createOverlapHider({
    doc,
    selector: PANEL_OVERLAP_SELECTOR,
  });

  const layoutFootprint = (layout) => ({
    left: layout.left,
    right: layout.left + layout.width,
    top: layout.bottomY - layout.panelRect.height,
    bottom: layout.bottomY,
  });

  const syncOverlap = (layout) => {
    if (layout) overlapHider.update(layoutFootprint(layout));
    else overlapHider.restore();
  };

  const refreshOverlap = () => {
    for (const state of states.values()) {
      if (state.open && state.lastLayout) {
        syncOverlap(state.lastLayout);
        return;
      }
    }
    overlapHider.restore();
  };

  const panelFor = (spec) => doc.querySelector(spec.panel);
  const triggerFor = (spec) => doc.querySelector(spec.trigger);

  const specForPanel = (panel) =>
    SPECS.find((spec) => panel.matches?.(spec.panel));

  const stopAnchorTracking = (state) => {
    if (state.anchorRaf) {
      win.cancelAnimationFrame?.(state.anchorRaf);
      state.anchorRaf = 0;
    }
  };

  const startAnchorTracking = (panel, state, layout, token) => {
    stopAnchorTracking(state);
    syncOpenAnchor(panel, layout);
    const step = () => {
      state.anchorRaf = 0;
      if (state.token !== token || !state.open || state.closing) return;
      if (!state.morphing) return;
      syncOpenAnchor(panel, layout);
      state.anchorRaf = win.requestAnimationFrame(step);
    };
    state.anchorRaf = win.requestAnimationFrame(step);
  };

  const cancelAnims = (state) => {
    stopAnchorTracking(state);
    for (const anim of state.anims) {
      try {
        anim.cancel();
      } catch {
        /* 已结束的动画忽略 */
      }
    }
    state.anims = [];
    for (const anim of state.revealAnims) {
      try {
        anim.cancel();
      } catch {
        /* 已结束的动画忽略 */
      }
    }
    state.revealAnims = [];
  };

  const clearMorphAttrs = (panel) => {
    panel.removeAttribute(CONTENT_HIDDEN_ATTR);
    panel.removeAttribute(MORPH_ATTR);
  };

  const releaseTrigger = (panel, trigger) => {
    if (trigger?.getAttribute?.(PANEL_OPEN_ATTR) === 'true') {
      trigger.removeAttribute(PANEL_OPEN_ATTR);
    }
  };

  const finishCloseNow = (panel, state) => {
    cancelAnims(state);
    panel.removeAttribute(CLOSING_ATTR);
    clearMorphAttrs(panel);
    panel.style.height = '';
    panel.style.clipPath = '';
    panel.style.backgroundColor = '';
    panel.style.borderColor = '';
    releaseTrigger(panel, state.trigger);
    state.trigger = null;
    state.lastLayout = null;
    state.lastPaint = null;
    state.open = false;
    refreshOverlap();
  };

  const finalizeOpen = (panel, state) => {
    cancelAnims(state);
    clearMorphAttrs(panel);
    panel.style.clipPath = '';
    panel.style.backgroundColor = '';
    panel.style.borderColor = '';
    state.lastPaint = null;
    state.morphing = false;
    // 动画期间触发按钮/坞可能还有亚像素过渡，收尾时按稳定后的真实几何再
    // 校一次，保证成品面板底边与按钮中线完全对齐，同时刷新收起用的快照。
    const trigger = state.trigger;
    if (state.open && trigger?.isConnected) {
      const layout = measureLayout(panel, trigger);
      if (layout) {
        state.lastLayout = layout;
        state.lastPaint = paintFor(panel, layout);
      }
    }
    if (state.open && state.lastLayout) syncOverlap(state.lastLayout);
  };

  const paintFor = (panel, layout) => {
    const tcs = getComputedStyle(layout.trigger);
    const pcs = getComputedStyle(panel);
    return {
      startBg: readColor(tcs, 'backgroundColor', DEFAULT_ACTIVE_BG),
      startBorder: readColor(tcs, 'borderTopColor', DEFAULT_ACTIVE_BORDER),
      endBg: readColor(pcs, 'backgroundColor', 'rgba(16, 20, 26, 0.94)'),
      endBorder: readColor(pcs, 'borderTopColor', 'rgba(255, 255, 255, 0.14)'),
    };
  };

  /** 内容在形变过半后从透明渐显；用 WAAPI delay+backwards 代替 setTimeout，
   *  后台标签页定时器被节流时也不会出现「卡片长完内容还藏着」。 */
  const queueReveal = (panel, duration) => {
    const kids = [...(panel.children || [])].filter(
      (child) => child.nodeType === 1,
    );
    if (!kids.length) return [];
    return kids.map((child) =>
      child.animate([{ opacity: 0 }, { opacity: 1 }], {
        duration: 170,
        delay: Math.round(duration * 0.46),
        easing: 'ease-out',
        fill: 'backwards',
      }),
    );
  };

  const runOpen = (spec, panel, state) => {
    const trigger = triggerFor(spec);
    if (!trigger) return;
    // 先拿完整宽度（离屏克隆测量），再交给 dockTabMotion 同步展开属性。
    try {
      measureDockTabLabel(trigger, trigger.closest?.('#command-dock'));
    } catch {
      /* noop */
    }
    // 先把需要保留的收起幽灵收干净，避免两张表面同时形变。
    for (const other of states.values()) {
      if (other === state) continue;
      if (other.closing && other.el) finishCloseNow(other.el, other);
    }

    state.trigger = trigger;
    state.open = true;
    state.token += 1;
    const token = state.token;

    if (state.closing) {
      cancelAnims(state);
      panel.removeAttribute(CLOSING_ATTR);
      state.closing = false;
    }

    // 无论是否悬停预览，面板打开期间对应按钮保持完整胶囊，作为形变根部。
    // 只摘/挂 data-dock-panel-open，由 dockTabMotion 的观察器统一同步
    // data-dock-open，保证它收尾时能正确把胶囊缩回迷你态。
    trigger.setAttribute(PANEL_OPEN_ATTR, 'true');
    try {
      measureDockTabLabel(trigger, trigger.closest?.('#command-dock'));
    } catch {
      /* noop */
    }

    panel.style.height = '';
    panel.removeAttribute(CLOSING_ATTR);
    const layout = measureLayout(panel, trigger);
    if (!layout || layout.panelRect.width < 1) {
      state.morphing = false;
      state.lastLayout = layout;
      releaseTrigger(panel, trigger);
      return;
    }
    state.lastLayout = layout;
    // 展开第一帧前先按最终占位隐藏会被压住的 HUD 组件，避免半遮半露。
    syncOverlap(layout);

    if (reduced?.matches || !panel.animate) {
      panel.removeAttribute(CONTENT_HIDDEN_ATTR);
      panel.removeAttribute(MORPH_ATTR);
      state.morphing = false;
      return;
    }

    const paint = paintFor(panel, layout);
    state.lastPaint = paint;
    const duration = dockPanelMorphDuration(
      layout.panelRect.width,
      layout.panelRect.height,
    );
    const radiusStart = px(getComputedStyle(trigger).borderTopLeftRadius) || 12;
    const from = startClipOpen(layout, radiusStart);
    const to = endClip(panel, layout.panelRect);

    cancelAnims(state);
    panel.setAttribute(MORPH_ATTR, 'open');
    panel.style.clipPath = '';
    panel.removeAttribute(CONTENT_HIDDEN_ATTR);

    const clipAnim = panel.animate(
      buildClipFrames(from, to, duration, 'open'),
      { duration, easing: 'linear', fill: 'both' },
    );
    const paintAnim = panel.animate(
      [
        {
          backgroundColor: paint.startBg,
          borderColor: paint.startBorder,
          offset: 0,
        },
        {
          backgroundColor: paint.endBg,
          borderColor: paint.endBorder,
          offset: 0.72,
        },
        {
          backgroundColor: paint.endBg,
          borderColor: paint.endBorder,
          offset: 1,
        },
      ],
      { duration: Math.round(duration * 0.82), easing: 'linear', fill: 'both' },
    );
    state.anims = [clipAnim, paintAnim];
    state.morphing = true;
    startAnchorTracking(panel, state, layout, token);
    // 内容延后渐显：动画自带 delay/fill=backwards，不依赖后台页会被节流的 setTimeout。
    state.revealAnims = queueReveal(panel, duration);

    clipAnim.finished
      .then(() => {
        if (state.token !== token || !state.open || state.closing) return;
        finalizeOpen(panel, state);
      })
      .catch(() => {
        /* 被新的开合取消：由新动画接管 */
      });
  };

  const runClose = (spec, panel, state, { immediate = false } = {}) => {
    if (state.closing) return;
    const trigger = state.trigger || triggerFor(spec);
    const last = state.lastLayout;
    state.open = false;
    state.token += 1;
    const token = state.token;
    cancelAnims(state);
    const canAnimate =
      !immediate &&
      !reduced?.matches &&
      panel.animate &&
      last &&
      last.panelRect.width > 0 &&
      last.panelRect.height > 0 &&
      trigger;
    if (!canAnimate) {
      finishCloseNow(panel, state);
      return;
    }

    // 冻结收起前最后一帧的完整盒：内部可能已因关闭而隐藏部分内容，幽灵不能塌。
    panel.removeAttribute(CONTENT_HIDDEN_ATTR);
    panel.removeAttribute(MORPH_ATTR);
    panel.style.clipPath = '';
    applyLayout(panel, last);
    panel.style.height = `${round2(last.panelRect.height)}px`;
    panel.setAttribute(CLOSING_ATTR, 'true');
    state.closing = true;

    const closeRect = panel.getBoundingClientRect();
    const from = {
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      radius: px(getComputedStyle(panel).borderTopLeftRadius) || 24,
    };
    const radiusEnd = px(getComputedStyle(trigger).borderTopLeftRadius) || 12;
    // 收起的终点直接对准按钮完整胶囊的顶边占位（宽 = 胶囊宽）。
    const anchorRect = {
      left: last.anchor.left,
      right: last.anchor.right,
      top: last.anchor.top,
      bottom: last.anchor.bottom,
    };
    const to = startClip(closeRect, anchorRect, radiusEnd);
    const duration = 200;
    const paint = state.lastPaint || paintFor(panel, last);

    panel.setAttribute(CONTENT_HIDDEN_ATTR, 'true');
    const clipAnim = panel.animate(
      buildClipFrames(from, to, duration, 'close'),
      { duration, easing: 'linear', fill: 'both' },
    );
    const paintAnim = panel.animate(
      [
        {
          backgroundColor: paint.endBg,
          borderColor: paint.endBorder,
          offset: 0,
        },
        {
          backgroundColor: paint.startBg,
          borderColor: paint.startBorder,
          offset: 1,
        },
      ],
      { duration: Math.round(duration * 0.85), easing: 'linear', fill: 'both' },
    );
    state.anims = [clipAnim, paintAnim];
    clipAnim.finished
      .then(() => {
        if (state.token !== token || state.open || !state.closing) return;
        finishCloseNow(panel, state);
      })
      .catch(() => {
        /* 被重开或切到别面板取消 */
      });
  };

  const relayoutOpen = (spec, panel, state) => {
    if (!state.open || state.morphing || state.closing) return;
    const trigger = state.trigger || triggerFor(spec);
    if (!trigger) return;
    const layout = measureLayout(panel, trigger);
    state.lastLayout = layout;
    state.lastPaint = paintFor(panel, layout);
    syncOverlap(layout);
    if (panel.style.height) panel.style.height = '';
    clearMorphAttrs(panel);
  };

  for (const spec of SPECS) {
    const panel = panelFor(spec);
    if (!panel) continue;
    const state = {
      spec,
      el: panel,
      open: spec.isOpen(panel),
      closing: false,
      morphing: false,
      anims: [],
      revealAnims: [],
      anchorRaf: 0,
      token: 0,
      trigger: null,
      lastLayout: null,
      lastPaint: null,
    };
    states.set(spec.key, state);
  }

  const processPanel = (spec) => {
    const state = states.get(spec.key);
    const panel = panelFor(spec) || state?.el;
    if (!state || !panel) return;
    state.el = panel;
    const isOpen = spec.isOpen(panel);
    if (isOpen && !state.open) {
      runOpen(spec, panel, state);
    } else if (!isOpen && state.open) {
      runClose(spec, panel, state);
    } else if (isOpen && state.open) {
      // 设置面板切到画质页会改宽度（360→430），打开期间只重排不重播动画。
      relayoutOpen(spec, panel, state);
    }
  };

  const processAll = () => {
    const openStates = [];
    for (const spec of SPECS) {
      const state = states.get(spec.key);
      const panel = panelFor(spec) || state?.el;
      if (!state || !panel) continue;
      if (spec.isOpen(panel)) openStates.push(spec);
    }
    // 互斥：同一时间只应该有一个坞面板处于打开态，开新面板前先把旧幽灵收掉。
    if (openStates.length === 1) {
      const keep = openStates[0];
      for (const [key, other] of states) {
        if (keep.key === key) continue;
        if (other.closing && other.el) finishCloseNow(other.el, other);
        if (other.open)
          runClose(states.get(key).spec, other.el, other, { immediate: true });
      }
    }
    for (const spec of SPECS) processPanel(spec);
  };

  let scheduled = 0;
  const schedule = () => {
    if (scheduled) return;
    scheduled = win.requestAnimationFrame(() => {
      scheduled = 0;
      processAll();
    });
  };

  const observer = new win.MutationObserver((mutations) => {
    let relevant = false;
    for (const mutation of mutations) {
      if (mutation.type !== 'attributes') continue;
      const target = mutation.target;
      const spec = specForPanel(target);
      if (!spec) continue;
      const state = states.get(spec.key);
      if (!state) continue;
      const isOpen = spec.isOpen(target);
      if (isOpen !== state.open) {
        // 同步处理开合，保证动画在下一帧绘制前就建立，避免完整面板闪一帧。
        processAll();
        return;
      }
      if (isOpen && target.id === 'settings-panel') {
        relayoutOpen(spec, target, state);
      }
    }
    if (relevant) schedule();
  });
  observer.observe(doc, {
    subtree: true,
    attributes: true,
    attributeFilter: ['hidden', 'class'],
  });

  let resizeRaf = 0;
  const onResize = () => {
    if (resizeRaf) return;
    resizeRaf = win.requestAnimationFrame(() => {
      resizeRaf = 0;
      for (const [key, state] of states) {
        if (!state.open || state.morphing || state.closing) continue;
        const spec = states.get(key)?.spec;
        if (!spec) continue;
        relayoutOpen(spec, state.el, state);
      }
    });
  };
  win.addEventListener?.('resize', onResize);

  // 面板内容高度变化（搜索结果、天气台展开项）时同步重排并刷新避让范围。
  let resizeObserver = null;
  if (win.ResizeObserver) {
    resizeObserver = new win.ResizeObserver((entries) => {
      for (const entry of entries) {
        const el = entry.target;
        const spec = specForPanel(el);
        const state = spec ? states.get(spec.key) : null;
        if (!state || !state.open || state.closing || state.morphing) continue;
        const trigger = state.trigger || triggerFor(spec);
        if (!trigger) continue;
        const layout = measureLayout(el, trigger);
        if (!layout || layout.panelRect.width < 1) continue;
        state.lastLayout = layout;
        state.lastPaint = paintFor(el, layout);
        syncOverlap(layout);
      }
    });
    for (const state of states.values()) {
      if (state.el) resizeObserver.observe(state.el);
    }
  }

  const refresh = () => {
    processAll();
  };

  return {
    refresh,
    dispose() {
      observer.disconnect();
      resizeObserver?.disconnect?.();
      win.removeEventListener?.('resize', onResize);
      if (scheduled) win.cancelAnimationFrame?.(scheduled);
      if (resizeRaf) win.cancelAnimationFrame?.(resizeRaf);
      for (const state of states.values()) {
        cancelAnims(state);
        if (state.el) {
          state.el.removeAttribute(CLOSING_ATTR);
          clearMorphAttrs(state.el);
          state.el.style.height = '';
          state.el.style.clipPath = '';
          state.el.style.backgroundColor = '';
          state.el.style.borderColor = '';
        }
        releaseTrigger(state.el, state.trigger);
      }
      overlapHider.restore();
      states.clear();
    },
  };
}
