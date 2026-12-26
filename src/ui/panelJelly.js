/**
 * 展开型界面的果冻动效：迷你卡片、二级面板、详情折叠块共用一套。
 *
 * 触发面不逐个绑按钮：用 MutationObserver 盯住“开合状态”本身，因此点击、
 * 键盘、悬停预览、程序化打开都会走同一条路径。只有 closed→open 才播放，
 * 收起保持原样，避免关闭时拖慢操作。
 *
 * 时长按展开后的面板尺寸计算：以宽高几何平均 sqrt(w*h) 为尺度，
 * 200px 以下 350ms、600px 以上 550ms，中间线性映射。时长会同步写进
 * `--gev-panel-duration`，让宽度 / grid-template-rows / height 的几何过渡
 * 与 scale 弹簧同时开始、同时收尾，避免两套动画互相拖拽。
 *
 * scale 曲线是阻尼弹簧采样，但不是“先缩小再放大”：迷你卡和展开卡共用
 * 同一个标题头，先缩小会让标题在展开瞬间先抖一下。这里改成从 1 起手的
 * 单向过冲——先长到约 1.7%，再轻微回落到 1，只产生一次干净的回弹。
 * 动画只动独立 `scale` 长属性，不覆盖面板已有的 `transform` 定位；
 * transform-origin 取触发点，让 mini 卡从指针/按钮位置长出来。
 */

const MIN_MS = 350;
const MAX_MS = 550;
const SMALL_PX = 200;
const LARGE_PX = 600;
const HOVER_CLOSE_MS = 260;

const PANEL_RULES = [
  {
    selector: '#flight-status',
    state: (el) =>
      el.hidden ? 'hidden' : el.dataset.collapsed === 'true' ? 'mini' : 'open',
    transitions: ['mini>open'],
    measure: (el) => {
      const head = el.querySelector('.status-head');
      const inner = el.querySelector('.status-fold-inner');
      return {
        width: (inner?.scrollWidth || 256) + 24,
        height: (head?.offsetHeight || 0) + (inner?.scrollHeight || 0) + 24,
      };
    },
  },
  {
    selector: '#gpu-badge',
    state: (el) => (el.dataset.expanded === 'true' ? 'open' : 'mini'),
    transitions: ['mini>open'],
    measure: (el) => {
      const head = el.querySelector('.gpu-head');
      const inner = el.querySelector('.gpu-fold-inner');
      return {
        width: Math.max(el.getBoundingClientRect?.().width || 0, 380),
        height: (head?.offsetHeight || 0) + (inner?.scrollHeight || 0) + 24,
      };
    },
  },
  {
    selector: '#flight-detail',
    state: (el) =>
      el.hidden
        ? 'hidden'
        : el.classList.contains('is-folded')
          ? 'mini'
          : 'open',
    // 首次出现只淡入；这里只补“小条 ↔ 完整详情”。
    transitions: ['mini>open'],
    measure: (el) => {
      if (el.hidden) return { width: 360, height: 480 };
      const head = el.querySelector('.fd-head');
      const inner = el.querySelector('.fd-fold-inner');
      return {
        width: Math.max(el.getBoundingClientRect().width, 360),
        height: (head?.offsetHeight || 0) + (inner?.scrollHeight || 0) + 24,
      };
    },
  },
  {
    selector: '#airport-detail',
    state: (el) =>
      el.hidden
        ? 'hidden'
        : el.classList.contains('is-mini')
          ? 'mini'
          : el.classList.contains('is-expanded')
            ? 'expanded'
            : 'open',
    transitions: ['mini>open', 'mini>expanded', 'open>expanded'],
    measure: (el) => {
      if (el.hidden) return { width: 380, height: 560 };
      if (el.classList.contains('is-expanded')) {
        return {
          width: (globalThis.innerWidth || 1280) * 0.96,
          height: (globalThis.innerHeight || 900) * 0.9,
        };
      }
      const head = el.querySelector('.ad-head');
      const body = el.querySelector('.ad-body');
      const headH = head?.offsetHeight || 0;
      const panelTop = 76;
      const panelMax = Math.min(
        560,
        (globalThis.innerHeight || 900) - panelTop - 16,
      );
      return {
        width: Math.min(380, Math.max(320, el.getBoundingClientRect().width)),
        height:
          headH + Math.min(body?.scrollHeight || 0, panelMax - headH - 12) + 12,
      };
    },
  },
  {
    selector: '#command-dock .dock-tab, #dock-extras .dock-tab',
    state: (el) => (el.dataset.dockOpen === 'true' ? 'open' : 'mini'),
    transitions: ['mini>open'],
    // 小尺寸按钮沿用同一弹簧曲线，但按完整态宽度计尺寸并放大振幅，
    // 让迷你态→完整态的回弹在视觉上与实时航班卡同量级；回弹锚定
    // 底边中心，按钮只向上放大，底边始终贴住命令坞基线。
    origin: 'bottom-center',
    amplitudeScale: 2,
    measure: (el) => {
      const rect = el.getBoundingClientRect?.() || { width: 0, height: 0 };
      const full = Number.parseFloat(
        el.style?.getPropertyValue?.('--dock-full-w') || '',
      );
      return {
        width: Number.isFinite(full) && full > 0 ? full : rect.width || 36,
        height: rect.height || 36,
      };
    },
  },
  {
    selector: '#command-dock .cd-search',
    state: (el) => (el.classList.contains('is-open') ? 'open' : 'closed'),
    transitions: ['closed>open'],
    measure: () => ({ width: 560, height: 420 }),
  },
  {
    selector: '#command-dock .cd-overlay',
    state: (el) => (el.hidden ? 'closed' : 'open'),
    transitions: ['closed>open'],
    measure: () => ({ width: 480, height: 520 }),
  },
  {
    selector: '#settings-panel',
    state: (el) => (el.hidden ? 'closed' : 'open'),
    transitions: ['closed>open'],
    measure: () => ({ width: 360, height: 520 }),
  },
  {
    selector: '#weather-suite',
    state: (el) => (el.hidden ? 'closed' : 'open'),
    transitions: ['closed>open'],
    measure: () => ({ width: 420, height: 620 }),
  },
  {
    selector: '#airport-search',
    state: (el) => (el.hidden ? 'closed' : 'open'),
    transitions: ['closed>open'],
    measure: () => ({ width: 320, height: 520 }),
  },
  {
    selector: '#source-menu',
    state: (el) => (el.hidden ? 'closed' : 'open'),
    transitions: ['closed>open'],
    measure: () => ({ width: 240, height: 280 }),
  },
  {
    selector: '#demo-scenario-panel .dsp-body',
    state: (el) => (el.hidden ? 'closed' : 'open'),
    transitions: ['closed>open'],
    measure: () => ({ width: 320, height: 360 }),
  },
  {
    selector: '#fd-lightbox',
    state: (el) => (el.hidden ? 'closed' : 'open'),
    transitions: ['closed>open'],
    origin: 'center',
    measure: () => ({ width: 760, height: 560 }),
  },
  {
    selector: '#settings-panel .sp-main-page',
    state: (el) => (el.hidden ? 'closed' : 'open'),
    transitions: ['closed>open'],
    measure: () => ({ width: 360, height: 460 }),
  },
  {
    selector: '#settings-panel .sp-quality-page',
    state: (el) => (el.hidden ? 'closed' : 'open'),
    transitions: ['closed>open'],
    measure: () => ({ width: 360, height: 460 }),
  },
  {
    selector: '#settings-panel .sp-terrain-page',
    state: (el) => (el.hidden ? 'closed' : 'open'),
    transitions: ['closed>open'],
    measure: () => ({ width: 360, height: 460 }),
  },
  {
    selector: 'details',
    state: (el) => (el.open ? 'open' : 'closed'),
    transitions: ['closed>open'],
    measure: (el) => {
      const first = el.firstElementChild;
      const bodySize = [...el.children]
        .filter((child) => child !== first)
        .reduce((sum, child) => sum + (child.scrollHeight || 0), 0);
      return {
        width: Math.max(el.clientWidth, 280),
        height: Math.max((first?.offsetHeight || 0) + bodySize + 8, 320),
      };
    },
  },
];

const ALL_SELECTOR = PANEL_RULES.map((rule) => rule.selector).join(',');

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/** 面板宽高几何平均 200→600px，线性映射 350→550ms。 */
export function panelJellyDuration(width, height) {
  const size = Math.sqrt(Math.max(0, width) * Math.max(0, height));
  const progress = clamp((size - SMALL_PX) / (LARGE_PX - SMALL_PX), 0, 1);
  return Math.round((MIN_MS + progress * (MAX_MS - MIN_MS)) / 5) * 5;
}

function ruleFor(el) {
  for (const rule of PANEL_RULES) {
    if (el.matches?.(rule.selector)) return rule;
  }
  return null;
}

function panelSize(el, rule) {
  const rect = el.getBoundingClientRect?.() || { width: 0, height: 0 };
  const measured = rule.measure?.(el) || {};
  const width = Math.max(
    rect.width || 0,
    el.scrollWidth || 0,
    measured.width || 0,
  );
  const height = Math.max(
    rect.height || 0,
    el.scrollHeight || 0,
    measured.height || 0,
  );
  return { width, height };
}

/**
 * @param {Document} [doc]
 * @returns {() => void} 解绑函数；同时取消未完成的缩放。
 */
export function installPanelJelly(doc = globalThis.document) {
  if (!doc?.addEventListener || !doc?.querySelectorAll) return () => {};

  const win = doc.defaultView ?? globalThis;
  const reduced = win.matchMedia?.('(prefers-reduced-motion: reduce)');
  const records = new WeakMap();
  const recordEls = new Set();
  const animations = new Set();
  let lastTrigger = null;
  let lastPointer = null;
  let lastPointerAt = 0;
  let hintRaf = 0;

  const rememberTrigger = (event) => {
    const target = event.target;
    if (!(target instanceof win.Element)) return;
    const trigger = target.closest?.(
      'button, summary, .status-toggle, .ad-title-wrap, .fd-head, .dock-tab, #gpu-badge',
    );
    lastTrigger = trigger || null;
    if (event.clientX || event.clientY) {
      lastPointer = { x: event.clientX, y: event.clientY };
      lastPointerAt = performance.now();
    }
  };

  doc.addEventListener('pointerdown', rememberTrigger, true);
  doc.addEventListener('pointerover', rememberTrigger, true);
  doc.addEventListener('keydown', rememberTrigger, true);

  function originFor(target, rule) {
    if (rule.origin === 'bottom-center') return '50% 100%';
    if (rule.origin === 'center' || !target.getBoundingClientRect) {
      return 'center';
    }
    const rect = target.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return 'center';

    let point = null;
    const triggerRect = lastTrigger?.isConnected
      ? lastTrigger.getBoundingClientRect?.()
      : null;
    if (triggerRect) {
      point = {
        x: triggerRect.left + triggerRect.width / 2,
        y: triggerRect.top + triggerRect.height / 2,
      };
    }
    // 悬停/键盘打开时按钮未必是最后 trigger，指针位置更可靠。
    if (
      lastPointer &&
      performance.now() - lastPointerAt < 1200 &&
      (!point || !rectContains(rect, point))
    ) {
      point = lastPointer;
    }
    if (!point) return 'center';

    const x = clamp(point.x - rect.left, 8, Math.max(8, rect.width - 8));
    const y = clamp(point.y - rect.top, 8, Math.max(8, rect.height - 8));
    return `${Math.round(x)}px ${Math.round(y)}px`;
  }

  function motionHint(el, rule) {
    const { width, height } = panelSize(el, rule);
    return panelJellyDuration(width, height);
  }

  function writeHint(el, rule) {
    if (!el?.style) return;
    const duration = motionHint(el, rule);
    el.style.setProperty('--gev-panel-duration', `${duration}ms`);
  }

  function queueHints() {
    if (hintRaf) return;
    hintRaf = win.requestAnimationFrame(() => {
      hintRaf = 0;
      for (const el of recordEls) {
        if (!el.isConnected) {
          recordEls.delete(el);
          continue;
        }
        const record = records.get(el);
        if (record) writeHint(el, record.rule);
      }
      for (const el of hoverTargets) {
        if (el.isConnected) continue;
        el.removeEventListener('pointerleave', queueHints);
        hoverTargets.delete(el);
      }
    });
  }

  /**
   * 阻尼弹簧采样：s(t) = 1 + A·e^(-k t)·sin(ω t)。
   * t 用真实秒数而不是 0–1 的归一化进度，否则频率会随时长变化。
   * 起点严格为 1，第一个峰值约 +1.7%，第二个谷约 -0.4%，末尾线性校正
   * 到 1，避免收尾时 0.3% 的阶跃；不再从 0.958 起手，防止标题先缩一下。
   */
  function springFrames(progress, count, durationMs, amplitudeScale = 1) {
    const amplitude = (0.038 - progress * 0.008) * amplitudeScale;
    const damping = 4.8;
    const omega = Math.PI * 2 * 1.9;
    const seconds = durationMs / 1000;
    const endRaw = Math.exp(-damping * seconds) * Math.sin(omega * seconds);
    const frames = [];
    for (let i = 0; i <= count; i += 1) {
      const t = i / count;
      const raw =
        Math.exp(-damping * seconds * t) * Math.sin(omega * seconds * t);
      const scale = 1 + amplitude * (raw - t * endRaw);
      const squash = 1 - (scale - 1) * 0.14;
      frames.push({
        offset: t,
        scale: `${scale.toFixed(4)} ${squash.toFixed(4)}`,
      });
    }
    return frames;
  }

  function play(target, rule) {
    if (!target?.animate || reduced?.matches) return;
    if (!target.isConnected) return;
    const rect = target.getBoundingClientRect();
    if (rect.width < 24 || rect.height < 24) return;

    const size = panelSize(target, rule);
    const duration = panelJellyDuration(size.width, size.height);
    const progress = clamp(
      (Math.sqrt(size.width * size.height) - SMALL_PX) / (LARGE_PX - SMALL_PX),
      0,
      1,
    );
    const frameCount = clamp(Math.round(duration / 16), 20, 36);

    target.style.setProperty('--gev-panel-duration', `${duration}ms`);
    target.style.transformOrigin = originFor(target, rule);
    target.__gevPanelJelly?.cancel?.();
    const animation = target.animate(
      springFrames(progress, frameCount, duration, rule.amplitudeScale ?? 1),
      {
        duration,
        easing: 'linear',
      },
    );
    target.__gevPanelJelly = animation;
    animations.add(animation);
    const cleanup = () => {
      animations.delete(animation);
      if (target.__gevPanelJelly === animation) {
        target.__gevPanelJelly = null;
        target.style.transformOrigin = '';
      }
    };
    animation.addEventListener('finish', cleanup, { once: true });
    animation.addEventListener('cancel', cleanup, { once: true });
  }

  const hoverTargets = new Set();
  function attachHover(el) {
    if (!el?.matches) return;
    if (
      !el.matches('#flight-status, #flight-detail, #airport-detail, #gpu-badge')
    ) {
      return;
    }
    if (hoverTargets.has(el)) return;
    el.addEventListener('pointerleave', queueHints);
    hoverTargets.add(el);
  }

  function bind(el) {
    if (!el?.matches || records.has(el)) return;
    const rule = ruleFor(el);
    if (!rule) return;
    const record = { el, rule, state: rule.state(el) };
    records.set(el, record);
    recordEls.add(el);
    writeHint(el, rule);
    attachHover(el);
  }

  function bindTree(root) {
    if (!root) return;
    if (root.nodeType === 1) bind(root);
    if (!root.querySelectorAll) return;
    for (const el of root.querySelectorAll(ALL_SELECTOR)) bind(el);
  }

  const observer = win.MutationObserver
    ? new win.MutationObserver((mutations) => {
        let contentChanged = false;
        for (const mutation of mutations) {
          if (mutation.type === 'attributes') {
            const record = records.get(mutation.target);
            if (!record) continue;
            const next = record.rule.state(record.el);
            const transition = `${record.state}>${next}`;
            record.state = next;
            if (record.rule.transitions.includes(transition)) {
              play(record.el, record.rule);
            }
            writeHint(record.el, record.rule);
            continue;
          }
          for (const node of mutation.addedNodes) {
            if (node.nodeType === 1) bindTree(node);
          }
          if (mutation.addedNodes.length || mutation.removedNodes.length) {
            contentChanged = true;
          }
        }
        if (contentChanged) queueHints();
      })
    : null;
  if (!observer) return () => {};

  observer.observe(doc, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: [
      'hidden',
      'class',
      'open',
      'data-collapsed',
      'data-expanded',
      'data-dock-open',
    ],
  });
  bindTree(doc);

  // 悬停收起没有开合属性可盯；监听可见的顶层迷你面板，避免全局噪声。
  // 已存在的面板在 bindTree 内绑定；之后动态挂载的 #gpu-badge 由 bind 补绑。
  for (const el of doc.querySelectorAll(
    '#flight-status, #flight-detail, #airport-detail, #gpu-badge',
  )) {
    attachHover(el);
  }

  return () => {
    observer.disconnect();
    if (hintRaf) win.cancelAnimationFrame(hintRaf);
    hintRaf = 0;
    doc.removeEventListener('pointerdown', rememberTrigger, true);
    doc.removeEventListener('pointerover', rememberTrigger, true);
    doc.removeEventListener('keydown', rememberTrigger, true);
    for (const el of hoverTargets)
      el.removeEventListener('pointerleave', queueHints);
    hoverTargets.clear();
    recordEls.clear();
    for (const animation of animations) animation.cancel();
    animations.clear();
  };
}

function rectContains(rect, point) {
  return (
    point.x >= rect.left &&
    point.x <= rect.right &&
    point.y >= rect.top &&
    point.y <= rect.bottom
  );
}

export { HOVER_CLOSE_MS };
