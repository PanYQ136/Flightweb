/**
 * 独立 GPU 徽标实机验收（ego 通道）。
 * 断言：迷你态显示完整 GPU 名（无省略）、不在 #map-controls 内、3D 徽标已移除；
 * 桌面端迷你态停在「指南针/定位/视角」三件套正上方（右缘对齐、不重叠、不碰工具列）；
 * 真实鼠标悬停后宽度/高度丝滑展开成完整卡片，展示 4 条实时曲线与参数；
 * 展开时与卡片相交的其他 HUD 功能组件（桌面端的三件套等）必须被临时隐藏，
 * 鼠标移出后卡片收回迷你态且隐藏组件全部恢复；
 * 桌面/手机竖屏/窄屏/矮横屏均不溢出、不碰工具列与底部坞。
 *
 * 走 `node scripts/run-ego.mjs scripts/verify-gpu-badge-ego.mjs [url]`。
 */
const ROOT =
  (globalThis.__EGO_PROJECT_ROOT || process.cwd()).replaceAll('\\', '/') + '/';
const BASE = (
  globalThis.__EGO_PARAMS?.[0] ||
  process.argv?.[2] ||
  process.env.EGO_VERIFY_BASE ||
  'http://127.0.0.1:4325/'
).replace(/\/$/, '');
const fs = await import('node:fs');
const OUT = `${ROOT}_logs/`;
fs.mkdirSync(OUT, { recursive: true });

const READ_PAGE = () => {
  const badge = document.querySelector('#gpu-badge');
  if (!badge) return { exists: false };
  const r = badge.getBoundingClientRect();
  const rect = (sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const b = el.getBoundingClientRect();
    return {
      left: Math.round(b.left),
      top: Math.round(b.top),
      right: Math.round(b.right),
      bottom: Math.round(b.bottom),
      width: Math.round(b.width),
      height: Math.round(b.height),
    };
  };
  const name = badge.querySelector('#gpu-label');
  const foldInner = badge.querySelector('.gpu-fold-inner');
  const text = (sel) => badge.querySelector(sel)?.textContent?.trim() ?? null;
  const OVERLAP_SELECTOR =
    '#flight-status, #map-controls, #map-tools, #weather-suite, #airport-detail, #flight-detail, #demo-scenario-panel, #command-dock, #command-dock .cd-search, #command-dock .cd-overlay, #dock-extras, #camera-altitude, #settings-panel';
  const overlapHidden = [
    ...document.querySelectorAll('[data-overlap-hidden="true"]'),
  ].map((el) => el.id || el.className || el.tagName.toLowerCase());
  const hiddenNotOverlapping = [
    ...document.querySelectorAll('[data-overlap-hidden="true"]'),
  ]
    .filter((el) => {
      const b = el.getBoundingClientRect();
      return !(
        b.width > 0 &&
        b.height > 0 &&
        b.left < r.right - 0.5 &&
        b.right > r.left + 0.5 &&
        b.top < r.bottom - 0.5 &&
        b.bottom > r.top + 0.5
      );
    })
    .map((el) => el.id || el.className || el.tagName.toLowerCase());
  const visibleOverlaps = [...document.querySelectorAll(OVERLAP_SELECTOR)]
    .filter((el) => {
      if (el.hidden) return false;
      const cs = getComputedStyle(el);
      if (
        cs.display === 'none' ||
        cs.visibility === 'hidden' ||
        Number(cs.opacity) === 0
      )
        return false;
      const b = el.getBoundingClientRect();
      return (
        b.width > 0 &&
        b.height > 0 &&
        b.left < r.right - 0.5 &&
        b.right > r.left + 0.5 &&
        b.top < r.bottom - 0.5 &&
        b.bottom > r.top + 0.5
      );
    })
    .map((el) => el.id || el.className || el.tagName.toLowerCase());
  return {
    exists: true,
    expanded: badge.dataset.expanded,
    state: badge.dataset.state,
    ariaExpanded: badge.getAttribute('aria-expanded'),
    rect: {
      left: Math.round(r.left),
      top: Math.round(r.top),
      right: Math.round(r.right),
      bottom: Math.round(r.bottom),
      width: Math.round(r.width),
      height: Math.round(r.height),
    },
    innerHeight: innerHeight,
    innerWidth: innerWidth,
    labelText: name?.textContent ?? null,
    labelFits: name ? name.scrollWidth <= name.clientWidth + 1 : false,
    renderLabel: window.__renderGpuLabel ?? null,
    badgeInControls: Boolean(
      document.querySelector('#map-controls')?.contains(badge),
    ),
    badgeInContainer: Boolean(
      document.querySelector('#cesiumContainer')?.contains(badge),
    ),
    view3dBadgeExists: Boolean(document.querySelector('#view3d-badge')),
    foldHeight: Math.round(
      badge.querySelector('.gpu-fold')?.getBoundingClientRect().height || 0,
    ),
    foldScrollable: foldInner
      ? foldInner.scrollHeight > foldInner.clientHeight + 1
      : false,
    rootScrolls: badge.scrollHeight > badge.clientHeight + 1,
    docOverflow: document.documentElement.scrollWidth > innerWidth + 1,
    overlapHidden,
    hiddenNotOverlapping,
    visibleOverlaps,
    mapControlsHidden: Boolean(
      document
        .querySelector('#map-controls')
        ?.hasAttribute('data-overlap-hidden'),
    ),
    mapToolsHidden: Boolean(
      document.querySelector('#map-tools')?.hasAttribute('data-overlap-hidden'),
    ),
    commandDockHidden: Boolean(
      document
        .querySelector('#command-dock')
        ?.hasAttribute('data-overlap-hidden'),
    ),
    mapControls: rect('#map-controls'),
    mapTools: rect('#map-tools'),
    flightStatus: rect('#flight-status'),
    commandDock: rect('#command-dock'),
    statusText: text('.gpu-status-text'),
    updatedText: text('.gpu-updated'),
    metricValues: [...badge.querySelectorAll('.gpu-metric-value')].map(
      (n) => n.textContent?.trim() ?? '',
    ),
    sparkCount: badge.querySelectorAll('.gpu-spark').length,
    sparkLines: [...badge.querySelectorAll('.gpu-spark-line')].map(
      (n) => n.getAttribute('d') || '',
    ),
    sparkDotsVisible: [...badge.querySelectorAll('.gpu-spark-dot')].every(
      (n) => getComputedStyle(n).visibility !== 'hidden',
    ),
    specCount: badge.querySelectorAll('.gpu-spec').length,
    specs: [...badge.querySelectorAll('.gpu-spec')].map((row) => [
      row.querySelector('.gpu-spec-label')?.textContent?.trim() ?? '',
      row.querySelector('.gpu-spec-value')?.textContent?.trim() ?? '',
    ]),
    liveHidden: Boolean(badge.querySelector('.gpu-live')?.hidden),
    fallbackHidden: Boolean(badge.querySelector('.gpu-fallback')?.hidden),
    jellyRunning: Boolean(badge.__gevPanelJelly),
    transitionWidth: getComputedStyle(badge).transitionProperty,
    transitionDuration: getComputedStyle(badge).transitionDuration,
    uncaught: (window.__uncaught || []).slice(),
  };
};

const intersects = (a, b) => {
  if (!a || !b) return false;
  return (
    a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
  );
};

// 与 03-lightbox-tools.css / 08-gpu-badge.css 的断点一致：桌面端 GPU 徽标
// 堆在三件套正上方；手机竖屏与矮横屏保留原有左右分列布局。
const isDesktopStack = (width, height) =>
  width > 720 && !(height <= 420 && width > height);

const task = await taskSpace('flight-web gpu badge verify');
const page = await task.newPage();
const report = {
  generatedAt: new Date().toISOString(),
  base: BASE,
  cases: [],
  errors: [],
  screenshots: {},
  ok: false,
};

async function waitLive(width, height) {
  await page.waitForFunction(
    () => document.querySelector('#gpu-badge')?.dataset.state === 'live',
    undefined,
    { timeout: 30_000, polling: 200 },
  );
  await page.waitForFunction(
    () =>
      document.querySelector('#gpu-badge')?.dataset.expanded === 'false' &&
      !document.querySelector('#gpu-badge')?.__gevPanelJelly,
    undefined,
    { timeout: 10_000, polling: 100 },
  );
  const state = await page.evaluate(READ_PAGE);
  return state;
}

function failuresFor(state, label, viewport) {
  const bad = [];
  const { width, height } = viewport;
  if (!state.exists) return ['#gpu-badge missing'];
  if (state.state !== 'live') bad.push(`state=${state.state}`);
  if (state.expanded !== 'false') bad.push(`expanded=${state.expanded}`);
  if (state.ariaExpanded !== 'false')
    bad.push(`aria-expanded=${state.ariaExpanded}`);
  if (state.labelText !== label)
    bad.push(
      `label=${JSON.stringify(state.labelText)} != ${JSON.stringify(label)}`,
    );
  if (!state.labelFits) bad.push('GPU 全名被裁切（labelFits=false）');
  if (state.badgeInControls) bad.push('#gpu-badge 仍在 #map-controls 内');
  if (!state.badgeInContainer) bad.push('#gpu-badge 不在 #cesiumContainer 内');
  if (state.view3dBadgeExists) bad.push('#view3d-badge 仍然存在');
  if (state.foldHeight > 1) bad.push(`折叠高度未归零: ${state.foldHeight}`);
  if (state.rect.left < 0 || state.rect.right > width + 1)
    bad.push(`水平溢出: ${JSON.stringify(state.rect)} vs ${width}`);
  if (state.rect.top < 0 || state.rect.bottom > height + 1)
    bad.push(`垂直溢出: ${JSON.stringify(state.rect)} vs ${height}`);
  if (state.docOverflow) bad.push('页面出现横向滚动');
  if (state.overlapHidden.length)
    bad.push(`迷你态仍有被避让隐藏的组件: ${state.overlapHidden.join(',')}`);
  if (state.visibleOverlaps.length)
    bad.push(`迷你态与功能组件相交: ${state.visibleOverlaps.join(',')}`);
  if (intersects(state.rect, state.mapControls))
    bad.push('迷你态与 #map-controls 相交');
  if (intersects(state.rect, state.mapTools))
    bad.push('迷你态与 #map-tools 相交');
  if (isDesktopStack(width, height) && state.mapControls) {
    if (state.rect.bottom > state.mapControls.top + 1)
      bad.push('桌面端 GPU 徽标未停在 #map-controls 正上方');
    if (Math.abs(state.rect.right - state.mapControls.right) > 1)
      bad.push('桌面端 GPU 徽标未与 #map-controls 右缘对齐');
  }
  return bad;
}

function expandedFailures(state, viewport) {
  const bad = [];
  const { width, height } = viewport;
  if (state.expanded !== 'true') bad.push(`expanded=${state.expanded}`);
  if (state.ariaExpanded !== 'true')
    bad.push(`aria-expanded=${state.ariaExpanded}`);
  if (state.foldHeight < 120) bad.push(`foldHeight=${state.foldHeight}`);
  if (state.sparkCount !== 4) bad.push(`sparkCount=${state.sparkCount}`);
  if (!state.sparkLines.every((d) => d.length > 12 && d.includes('Q')))
    bad.push('曲线未形成平滑多段路径');
  if (!state.sparkDotsVisible) bad.push('曲线右端点不可见');
  if (
    state.metricValues.length !== 4 ||
    state.metricValues.some((v) => !v || v === '—')
  )
    bad.push(`metricValues=${JSON.stringify(state.metricValues)}`);
  if (state.specCount !== 8) bad.push(`specCount=${state.specCount}`);
  const filledSpecs = state.specs.filter(([, v]) => v && v !== '—');
  if (filledSpecs.length < 5)
    bad.push(`实时参数不足: ${JSON.stringify(state.specs)}`);
  if (state.liveHidden) bad.push('gpu-live hidden while expanded');
  if (!state.fallbackHidden) bad.push('fallback visible while live');
  if (state.statusText !== '实时遥测') bad.push(`status=${state.statusText}`);
  if (!String(state.transitionWidth || '').includes('width'))
    bad.push(`transition-property=${state.transitionWidth}`);
  if (!state.updatedText || !state.updatedText.startsWith('更新时间 '))
    bad.push(`updated=${state.updatedText}`);
  if (state.rect.left < 0 || state.rect.right > width + 1)
    bad.push(`水平溢出: ${JSON.stringify(state.rect)} vs ${width}`);
  if (state.rect.top < 0 || state.rect.bottom > height + 1)
    bad.push(`垂直溢出: ${JSON.stringify(state.rect)} vs ${height}`);
  if (state.docOverflow) bad.push('展开后页面出现横向滚动');
  if (state.visibleOverlaps.length)
    bad.push(`展开态仍与功能组件重叠: ${state.visibleOverlaps.join(',')}`);
  if (isDesktopStack(width, height)) {
    if (!state.mapControlsHidden)
      bad.push('桌面端展开时 #map-controls 未被临时隐藏');
    if (state.mapToolsHidden)
      bad.push('桌面端展开时误隐藏了未重叠的 #map-tools');
    if (state.commandDockHidden)
      bad.push('桌面端展开时误隐藏了未重叠的 #command-dock');
  }
  if (state.hiddenNotOverlapping?.length) {
    bad.push(
      `误隐藏了与展开卡片不相交的组件: ${state.hiddenNotOverlapping.join(',')}`,
    );
  }
  return bad;
}

const CASES = [
  { name: 'desktop-1440x900', width: 1440, height: 900 },
  { name: 'mobile-390x844', width: 390, height: 844 },
  { name: 'narrow-320x568', width: 320, height: 568 },
  { name: 'landscape-812x375', width: 812, height: 375 },
];

try {
  for (const item of CASES) {
    const viewport = { width: item.width, height: item.height };
    await page.cdp('Emulation.setDeviceMetricsOverride', {
      width: item.width,
      height: item.height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await page.mouse.move(item.width / 2, item.height / 2);
    await page.goto(`${BASE}/?demo=1&verify=1`, {
      waitUntil: 'domcontentloaded',
      timeout: 60_000,
    });
    await page.waitForFunction(
      () =>
        Boolean(
          window.__renderGpuLabel !== undefined &&
          document.querySelector('#gpu-badge'),
        ),
      undefined,
      { timeout: 60_000, polling: 200 },
    );
    await page.evaluate(`(() => {
      window.__uncaught = [];
      window.addEventListener('error', (e) => window.__uncaught.push(String(e.message)));
      window.addEventListener('unhandledrejection', (e) => window.__uncaught.push(String(e.reason)));
      return true;
    })()`);
    const label = await page.evaluate(
      `(window.__renderGpuLabel || 'GPU 型号不可读')`,
    );
    const mini = await waitLive(item.width, item.height);
    const caseReport = {
      name: item.name,
      viewport,
      label,
      mini,
      miniFailures: failuresFor(mini, label, viewport),
    };

    // 真实鼠标悬停到徽标中心 → 等宽度/果冻动画结束。
    await page.mouse.move(
      mini.rect.left + mini.rect.width / 2,
      mini.rect.top + mini.rect.height / 2,
    );
    await page.waitForFunction(
      () => document.querySelector('#gpu-badge')?.dataset.expanded === 'true',
      undefined,
      { timeout: 5_000, polling: 50 },
    );
    // 用短间隔 page.evaluate 轮询而不是长时间 waitForFunction：本机 ego 配置里
    // 页面空闲时会被浏览器翻译扩展弹出 Worker 错误遮罩，其全屏层会把真实鼠标
    // 从徽标上挤走导致卡片提前收回；持续 evaluate 轮询不会触发该扩展空闲弹窗。
    const sparkDeadline = Date.now() + 12_000;
    let expandedSettled = false;
    while (Date.now() < sparkDeadline) {
      expandedSettled = await page.evaluate(() => {
        const b = document.querySelector('#gpu-badge');
        if (!b || b.dataset.expanded !== 'true' || b.__gevPanelJelly)
          return false;
        const r = b.getBoundingClientRect();
        const target =
          innerWidth <= 720 && innerHeight > innerWidth
            ? Math.min(380, innerWidth - 76)
            : 380;
        const lines = [...b.querySelectorAll('.gpu-spark-line')];
        return (
          Math.abs(r.width - target) <= 1 &&
          lines.length === 4 &&
          lines.every((n) => {
            const d = n.getAttribute('d') || '';
            return d.length > 12 && d.includes('Q');
          })
        );
      });
      if (expandedSettled) break;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    if (!expandedSettled) {
      throw new Error('GPU 卡片展开宽度或四路曲线在 12s 内未稳定');
    }
    const expanded = await page.evaluate(READ_PAGE);
    caseReport.expanded = expanded;
    caseReport.expandedFailures = expandedFailures(expanded, viewport);
    caseReport.uncaught = expanded.uncaught || [];

    if (item.name === 'desktop-1440x900' || item.name === 'mobile-390x844') {
      const shot = `${OUT}gpu-badge-${item.name}.png`;
      await page.screenshot({ path: shot });
      report.screenshots[item.name] = shot;
    }

    // 鼠标移出 → 260ms 宽限后收回迷你态，宽度/折叠高度回到初始值。
    // 鼠标移到右缘（保证落在展开卡片之外，手机竖屏卡片较宽时也不会停在卡内）。
    await page.mouse.move(item.width - 6, Math.round(item.height / 2));
    await page.waitForFunction(
      () => document.querySelector('#gpu-badge')?.dataset.expanded === 'false',
      undefined,
      { timeout: 5_000, polling: 80 },
    );
    await page.waitForFunction(
      () => {
        const b = document.querySelector('#gpu-badge');
        return Boolean(b) && !b.__gevPanelJelly;
      },
      undefined,
      { timeout: 5_000, polling: 80 },
    );
    // 对比折叠后宽度与折叠高度是否都回到悬停前（手机竖屏宽度被媒体查询锁定，必须同时等 grid-rows 过渡收完）。
    await page.waitForFunction(
      (expected) => {
        const b = document.querySelector('#gpu-badge');
        if (!b) return false;
        const fold = b.querySelector('.gpu-fold');
        const foldH = fold ? fold.getBoundingClientRect().height : 0;
        return (
          !b.__gevPanelJelly &&
          Math.abs(b.getBoundingClientRect().width - expected) <= 1.5 &&
          foldH <= 1
        );
      },
      mini.rect.width,
      { timeout: 5_000, polling: 80 },
    );
    await page.waitForFunction(
      () => !document.querySelector('[data-overlap-hidden="true"]'),
      undefined,
      { timeout: 5_000, polling: 80 },
    );
    const collapsed = await page.evaluate(READ_PAGE);
    caseReport.collapsed = {
      expanded: collapsed.expanded,
      width: collapsed.rect.width,
      foldHeight: collapsed.foldHeight,
      ariaExpanded: collapsed.ariaExpanded,
      overlapHidden: collapsed.overlapHidden,
    };
    caseReport.collapseFailures = [];
    if (collapsed.expanded !== 'false')
      caseReport.collapseFailures.push(`expanded=${collapsed.expanded}`);
    if (Math.abs(collapsed.rect.width - mini.rect.width) > 1.5)
      caseReport.collapseFailures.push(
        `width=${collapsed.rect.width} != ${mini.rect.width}`,
      );
    if (collapsed.foldHeight > 1)
      caseReport.collapseFailures.push(`foldHeight=${collapsed.foldHeight}`);
    if (collapsed.overlapHidden.length)
      caseReport.collapseFailures.push(
        `收起后未恢复: ${collapsed.overlapHidden.join(',')}`,
      );

    caseReport.ok =
      caseReport.miniFailures.length === 0 &&
      caseReport.expandedFailures.length === 0 &&
      caseReport.collapseFailures.length === 0 &&
      caseReport.uncaught.length === 0;
    report.cases.push(caseReport);
  }
} catch (error) {
  report.errors.push(String(error?.stack || error));
  try {
    await page.screenshot({ path: `${OUT}gpu-badge-fail.png` });
    report.screenshots.failure = `${OUT}gpu-badge-fail.png`;
  } catch {}
} finally {
  report.ok =
    report.errors.length === 0 &&
    report.cases.length === CASES.length &&
    report.cases.every((c) => c.ok);
  fs.writeFileSync(`${OUT}gpu-badge-ego.json`, JSON.stringify(report, null, 2));
  await task.finish({ keep: [] }).catch(() => {});
}

console.log(JSON.stringify(report, null, 2));
process.exitCode = report.ok ? 0 : 1;
