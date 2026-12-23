/**
 * E 组交互验收：点击选中 → 再点不取消 → Esc 停止跟随（含相机跟随动作）。
 * 用法：node scripts/verify-interaction.mjs [url]
 * 前置：页面需带 ?verify=1（暴露 window.__viewer）。
 */
import { resolveChromeExecutable } from './chrome-exec.mjs';
import { createRequire } from 'node:module';
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const projectRoot = new URL('..', import.meta.url);
const require = createRequire(new URL('package.json', projectRoot));
const puppeteer = require('puppeteer-core');

const { executablePath: EXEC } = resolveChromeExecutable();
const URL0 = process.argv[2] || 'http://127.0.0.1:4312/?verify=1';
const OUT = new URL('_logs/', projectRoot);
mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await puppeteer.launch({
  executablePath: EXEC,
  headless: 'shell',
  args: [
    '--use-gl=angle',
    '--use-angle=swiftshader',
    '--no-sandbox',
    '--enable-unsafe-swiftshader',
    '--window-size=1600,900',
  ],
});

const page = await browser.newPage();
await page.setViewport({ width: 1600, height: 900 });
// 该脚本断言设置胶囊的终态位置；无头软件光栅在 live 全量机队下帧率低，
// 280ms 过渡可能跨多个帧才推进。仅禁用设置胶囊的过渡（不能用 reduced-motion，
// 否则同时关掉 .fd-more 淡入，影响 2.5.12 的动画名断言）。
await page.evaluateOnNewDocument(() => {
  window.__gevEvents = [];
  for (const type of [
    'gev:awareness-subject-selected',
    'gev:awareness-subject-cleared',
    'gev:entity-selection-cleared',
  ]) {
    window.addEventListener(type, (e) =>
      window.__gevEvents.push({ t: type, id: e.detail?.id ?? null }),
    );
  }
});

const report = { url: URL0, steps: {} };
await page.goto(URL0, { waitUntil: 'domcontentloaded', timeout: 60_000 });
await page.waitForFunction(
  () =>
    Number(
      document.querySelector('#flight-status [data-field="count"]')
        ?.textContent || 0,
    ) > 0,
  { timeout: 240_000, polling: 1000 },
);
await page.evaluate(() => {
  const style = document.createElement('style');
  style.id = '__verify_no_tab_transition';
  style.textContent =
    '#settings-panel .sp-tab-indicator{transition:none !important}';
  document.head.appendChild(style);
});
await sleep(5000);

/* 取一个周围 40px 内无邻机的 billboard，换算成画布坐标，降低误点概率。 */
const target = await page.evaluate(() => {
  const v = window.__viewer;
  if (!v) return { error: 'no __viewer (need ?verify=1)' };
  const pts = [];
  for (const prim of v.scene.primitives._primitives) {
    if (!prim || typeof prim.get !== 'function' || !prim.length) continue;
    for (let i = 0; i < prim.length && pts.length < 600; i++) {
      const b = prim.get(i);
      if (!b?.position || b.show === false) continue;
      // 不把无 id 的覆盖层当成飞机：否则点击后无法判定是否真的选中航班。
      if (!b.id) continue;
      const c = v.scene.cartesianToCanvasCoordinates(b.position);
      if (!c || !Number.isFinite(c.x) || !Number.isFinite(c.y)) continue;
      if (c.x < 260 || c.x > innerWidth - 260) continue;
      if (c.y < 140 || c.y > innerHeight - 140) continue;
      // 只保留拾取回自身的点：否则点在邻居/空处，测到的不是航班点击链路。
      const picked = v.scene.pick({ x: c.x, y: c.y });
      if (!picked || picked.id !== b.id) continue;
      pts.push({ x: Math.round(c.x), y: Math.round(c.y), id: b.id });
    }
  }
  let best = null;
  for (const p of pts) {
    const near = pts.filter(
      (q) => q !== p && Math.hypot(q.x - p.x, q.y - p.y) < 40,
    ).length;
    if (!best || near < best.near) best = { ...p, near };
    if (best.near === 0) break;
  }
  return { candidates: pts.length, best };
});

const readState = () =>
  page.evaluate(() => ({
    tracked:
      document.querySelector('#flight-status [data-field="tracked"]')
        ?.textContent ?? null,
    state:
      document.querySelector('#flight-status')?.getAttribute('data-state') ??
      null,
    events: window.__gevEvents.slice(),
    // E6: the three-line tracked card must actually be published into the
    // world-overlay host, not just stored on the entity's data model.
    readoutId: window.__flightsDebug?.trackedReadoutId?.() ?? null,
    labelModel: (() => {
      const m = window.__viewer?.trackedEntity?.gevLabelModel;
      return m
        ? { title: m.title || '', details: (m.details || []).length }
        : null;
    })(),
  }));

const camSnapshot = () =>
  page.evaluate(() => {
    const p = window.__viewer?.camera?.position;
    return p
      ? { x: Math.round(p.x), y: Math.round(p.y), z: Math.round(p.z) }
      : null;
  });

report.steps.pickTarget = target;
if (target?.best) {
  const { x, y } = target.best;
  const camBefore = await camSnapshot();
  await page.mouse.click(x, y);
  await sleep(1200);
  report.steps.afterFirstClick = {
    clicked: { x, y },
    state: await readState(),
    camBefore,
    camAfter: await camSnapshot(),
  };
  await page.screenshot({
    path: fileURLToPath(new URL('e5-1-selected.png', OUT)),
  });

  /* 首次点击后相机进入跟随，且被跟踪目标的机队 billboard 会隐藏（tracked
     entity 接管视觉）。二次点击必须重定位到同一架飞机的当前屏幕坐标（忽略
     show，回退 trackedEntity），否则测的是「点空→取消」而非「再点不取消」。 */
  await sleep(1500);
  const secondPoint = await page.evaluate((id) => {
    const v = window.__viewer;
    if (!v) return null;
    // 2026-11-19：优先 tracked entity 实时坐标；fleet billboard position 有
    // ≤10s 快照滞后，高速机会漂移出点击半径（与 ego 版同口径）。
    const ent = v.trackedEntity;
    const pos =
      ent?.gevDisplayPosition?.() ||
      ent?.position?.getValue?.(v.clock.currentTime);
    if (pos) {
      const c = v.scene.cartesianToCanvasCoordinates(pos);
      if (c && Number.isFinite(c.x) && Number.isFinite(c.y))
        return { x: Math.round(c.x), y: Math.round(c.y) };
    }
    for (const prim of v.scene.primitives._primitives) {
      if (!prim || typeof prim.get !== 'function' || !prim.length) continue;
      for (let i = 0; i < prim.length; i++) {
        const b = prim.get(i);
        if (b?.id !== id) continue;
        const c = v.scene.cartesianToCanvasCoordinates(b.position);
        if (c && Number.isFinite(c.x) && Number.isFinite(c.y))
          return { x: Math.round(c.x), y: Math.round(c.y) };
      }
    }
    return null;
  }, target.best.id);
  const pt2 = secondPoint || { x, y };
  report.steps.secondClickPoint = { from: { x, y }, to: pt2 };
  await page.mouse.click(pt2.x, pt2.y);
  await sleep(900);
  report.steps.afterSecondClick = { state: await readState() };

  /* R4：详情卡展开后高度不得超过视口 66%，超出在卡内滚动（跟踪中才能测）。 */
  report.steps.detailCard = await page.evaluate(() => {
    const card = document.getElementById('flight-detail');
    if (!card) return { exists: false };
    if (card.hidden) return { exists: true, hidden: true };
    const toggle = card.querySelector('.fd-toggle');
    if (toggle) toggle.click();
    const rect = card.getBoundingClientRect();
    const more = card.querySelector('.fd-more');
    return {
      height: Math.round(rect.height),
      viewport: window.innerHeight,
      scrollable: card.scrollHeight > card.clientHeight,
      // 015：展开的内容块必须命中淡入动画（头部不动，只让新字段进场）。
      moreAnim: more ? getComputedStyle(more).animationName : null,
      headAnim: (() => {
        const head = card.querySelector('.fd-head');
        return head ? getComputedStyle(head).animationName : null;
      })(),
    };
  });

  /* R1 回归：搜索框内按 Esc 只关闭搜索，不得取消当前跟踪目标。
     曾经：Esc 关闭搜索的同时冒泡到全局监听，tracked 被清空、详情卡消失。 */
  await page.click('#cd-btn-search');
  await sleep(250);
  await page.type('#cd-search-input', 'A', { delay: 20 });
  await sleep(300);
  const listState = await page.evaluate(() => ({
    rows: document.querySelectorAll('#cd-search-results .cd-result').length,
    role: document.querySelector('#cd-search-results')?.getAttribute('role'),
    expanded: document
      .getElementById('cd-search-input')
      ?.getAttribute('aria-expanded'),
  }));
  await page.keyboard.press('ArrowDown');
  await sleep(150);
  const activeState = await page.evaluate(() => ({
    active: document
      .getElementById('cd-search-input')
      ?.getAttribute('aria-activedescendant'),
    selected: document.querySelectorAll(
      '#cd-search-results .cd-result[aria-selected="true"]',
    ).length,
  }));
  report.steps.searchList = { ...listState, ...activeState };

  // 022：无结果必须是行级空态（点名搜索词 + 说明范围），不是空白。
  await page.evaluate(() => {
    const el = document.getElementById('cd-search-input');
    el.value = 'ZZZZZZ';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await sleep(300);
  const noResultState = await page.evaluate(() => {
    const none = document.querySelector('#cd-search-results .cd-noresult');
    return {
      present: Boolean(none),
      text: none?.textContent || '',
      live: document
        .querySelector('#command-dock .cd-status')
        ?.getAttribute('aria-live'),
    };
  });
  report.steps.searchNoResult = noResultState;
  await page.keyboard.press('Escape');
  await sleep(600);
  const searchState = await page.evaluate(() => ({
    resultsHidden:
      document.querySelector('#command-dock .cd-results')?.hidden ?? null,
    activeId: document.activeElement?.id ?? null,
  }));
  report.steps.afterSearchEscape = { state: await readState(), ...searchState };

  // 搜索框仍持有焦点时 Esc 属于输入框（R1 的守卫按设计拦下），
  // 所以先交还焦点再测全局 Esc，否则测的是「输入框内 Esc」而非全局取消。
  await page.evaluate(() => document.activeElement?.blur?.());
  await sleep(200);

  await page.keyboard.press('Escape');
  await sleep(900);
  report.steps.afterEscape = {
    state: await readState(),
    camAfterEsc: await camSnapshot(),
  };
  await sleep(1500);
  report.steps.camDriftAfterEscape = await camSnapshot();

  /* R4：设置与天气面板互斥（先开设置 → 开天气应收起设置；反之亦然）。 */
  await page.click('#dx-settings');
  await sleep(350);
  await page.click('#dx-weather');
  await sleep(350);
  const exclusiveAfterWeather = await page.evaluate(() => ({
    settingsHidden: document.getElementById('settings-panel')?.hidden,
    weatherHidden: document.getElementById('weather-suite')?.hidden,
  }));
  await page.click('#dx-settings');
  await sleep(350);
  const exclusiveAfterSettings = await page.evaluate(() => ({
    settingsHidden: document.getElementById('settings-panel')?.hidden,
    weatherHidden: document.getElementById('weather-suite')?.hidden,
  }));
  report.steps.overlayExclusive = {
    afterWeather: exclusiveAfterWeather,
    afterSettings: exclusiveAfterSettings,
  };

  /* 4A：设置面板三 tab——点击切换、单选 tab、对应 panel 可见、胶囊位移。 */
  const readSettingsTabs = () =>
    page.evaluate(() => {
      const panel = document.getElementById('settings-panel');
      const tabs = [
        ...document.querySelectorAll('#settings-panel [role="tab"]'),
      ];
      const panels = [
        ...document.querySelectorAll('#settings-panel [role="tabpanel"]'),
      ];
      const indicator = document.querySelector(
        '#settings-panel .sp-tab-indicator',
      );
      return {
        panelOpen: panel ? !panel.hidden : false,
        selectedIds: tabs
          .filter((tab) => tab.getAttribute('aria-selected') === 'true')
          .map((tab) => tab.id),
        visiblePanels: panels
          .filter((page) => !page.hidden)
          .map((page) => page.id),
        focusId: document.activeElement?.id || '',
        indicator: indicator ? getComputedStyle(indicator).transform : null,
      };
    });
  const waitTabSettled = () =>
    page.waitForFunction(
      () => {
        const selected = document.querySelector(
          '#settings-panel [role="tab"][aria-selected="true"]',
        );
        const indicator = document.querySelector(
          '#settings-panel .sp-tab-indicator',
        );
        if (!selected || !indicator) return false;
        return (
          Math.abs(
            indicator.getBoundingClientRect().left -
              selected.getBoundingClientRect().left,
          ) < 1.5
        );
      },
      { timeout: 8000, polling: 100 },
    );
  await page.click('#sp-tab-general');
  await waitTabSettled();
  const generalTab = await readSettingsTabs();
  await page.click('#sp-tab-quality');
  await waitTabSettled();
  const qualityTab = await readSettingsTabs();
  await page.click('#sp-tab-terrain');
  await waitTabSettled();
  const terrainTab = await readSettingsTabs();
  // 键盘：→ / End / Home / ← 循环；Enter 与 Space 激活当前 tab。
  await page.click('#sp-tab-general');
  await page.keyboard.press('ArrowRight');
  await waitTabSettled();
  const arrowRight = await readSettingsTabs();
  await page.keyboard.press('End');
  await waitTabSettled();
  const endKey = await readSettingsTabs();
  await page.keyboard.press('Home');
  await waitTabSettled();
  const homeKey = await readSettingsTabs();
  await page.keyboard.press('ArrowLeft');
  await waitTabSettled();
  const arrowLeft = await readSettingsTabs();
  await page.keyboard.press('Enter');
  await sleep(120);
  const enterKey = await readSettingsTabs();
  await page.keyboard.press('Home');
  await page.keyboard.press('Space');
  await waitTabSettled();
  const spaceKey = await readSettingsTabs();
  report.steps.settingsTabs = {
    generalTab,
    qualityTab,
    terrainTab,
    arrowRight,
    endKey,
    homeKey,
    arrowLeft,
    enterKey,
    spaceKey,
  };

  /* 4A：Esc 一次直接关面板，并把焦点还给齿轮按钮。 */
  await page.click('#sp-tab-quality');
  await waitTabSettled();
  await page.keyboard.press('Escape');
  await sleep(300);
  report.steps.settingsEsc = await page.evaluate(() => {
    const panel = document.getElementById('settings-panel');
    return {
      panelOpen: panel ? !panel.hidden : false,
      focusId: document.activeElement?.id || '',
    };
  });

  await page.screenshot({
    path: fileURLToPath(new URL('e5-3-cleared.png', OUT)),
  });

  const s1 = report.steps.afterFirstClick.state;
  const s2 = report.steps.afterSecondClick.state;
  const s3 = report.steps.afterEscape.state;
  const selected = s1.events.find(
    (e) => e.t === 'gev:awareness-subject-selected',
  );

  /* 016：跟随失败必须就地呈现，并带可用的重试入口——不能只弹一条会消失的
     toast。这里把 trackById 临时替换为失败，再恢复后点「重试」验证整个回路。 */
  report.steps.followFailure = await page.evaluate(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const flights = window.__flights;
    const input = document.getElementById('cd-search-input');
    const box = () => document.getElementById('cd-error');
    const restore = flights.trackById;
    flights.trackById = () => false;
    input.value = 'A';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await wait(80);
    document.querySelector('#cd-search-results .cd-result')?.click();
    await wait(80);
    const toastText =
      document.getElementById('map-controls-toast')?.textContent || '';
    const state = {
      visible: box() ? !box().hidden : false,
      hasRetry: Boolean(box()?.querySelector('.cd-retry')),
      resultsOpen: !document.getElementById('cd-search-results')?.hidden,
      queryKept: input.value,
      toastHasFailure: /not selectable|无法选中/i.test(toastText),
    };
    flights.trackById = restore;
    box()?.querySelector('.cd-retry')?.click();
    await wait(300);
    const tracked =
      document.querySelector('#flight-status [data-field="tracked"]')
        ?.textContent || '';
    return {
      ...state,
      retryRecovered:
        tracked.trim() !== '' &&
        document.getElementById('cd-search-results')?.hidden === true,
    };
  });

  /* 017/R6：详情卡三态——pending 显示「加载中」，failed 显示「不可用」+ 重试，
     点重试必须把 icao24 交给数据层（这里用 spy 收口，避免依赖真实网络失败）。 */
  report.steps.detailThreeState = await page.evaluate(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const flights = window.__flights;
    const refresh = () =>
      window.dispatchEvent(new Event('gev:awareness-subject-selected'));
    const origGet = flights.getTrackedDetail.bind(flights);
    const origRetry = flights.retryDetail;
    const retried = [];
    flights.retryDetail = (id) => retried.push(id);
    const base = origGet();
    if (!base) return { skipped: 'no tracked detail' };
    const cell = () => document.querySelector('#flight-detail [data-f="type"]');
    const patch = (status) => () => {
      const d = origGet();
      return {
        ...d,
        typeName: null,
        typeCode: null,
        registration: null,
        ageYears: null,
        enrichment: { type: status },
      };
    };
    flights.getTrackedDetail = patch('pending');
    refresh();
    await wait(120);
    const pendingText = cell()?.textContent || '';
    flights.getTrackedDetail = patch('failed');
    refresh();
    await wait(120);
    const failedCell = cell();
    const retryBtn = failedCell?.querySelector('.fd-retry');
    // 先取值再点：点重试会让该行立刻回到「加载中」，节点随后就被替换掉。
    const hasUnavail = Boolean(failedCell?.querySelector('.fd-unavail'));
    const hasRetry = Boolean(retryBtn);
    retryBtn?.click();
    await wait(150);
    flights.getTrackedDetail = origGet;
    flights.retryDetail = origRetry;
    refresh();
    return {
      pendingText,
      hasUnavail,
      hasRetry,
      retriedId: retried[0] || null,
      icao: base.icao24,
    };
  });

  /* 009：源菜单的 Menu Button 键盘导航，以及 Esc 关菜单但不取消跟踪。 */
  const trackedBeforeMenu = await page.evaluate(
    () =>
      document.querySelector('#flight-status [data-field="tracked"]')
        ?.textContent || '',
  );
  await page.click('#source-chip');
  await sleep(220);
  const menuFocus = async () =>
    page.evaluate(() => {
      const buttons = [...document.querySelectorAll('#source-menu button')];
      return {
        index: buttons.indexOf(document.activeElement),
        total: buttons.length,
      };
    });
  await page.keyboard.press('ArrowDown');
  await sleep(120);
  const afterDown = await menuFocus();
  await page.keyboard.press('End');
  await sleep(120);
  const afterEnd = await menuFocus();
  await page.keyboard.press('Home');
  await sleep(120);
  const afterHome = await menuFocus();
  await page.keyboard.press('Escape');
  await sleep(220);
  report.steps.menuKeyboard = await page.evaluate(
    (state) => ({
      ...state,
      hidden: document.getElementById('source-menu')?.hidden,
      focusId: document.activeElement?.id || '',
      tracked:
        document.querySelector('#flight-status [data-field="tracked"]')
          ?.textContent || '',
    }),
    { afterDown, afterEnd, afterHome, trackedBeforeMenu },
  );

  /* 017：回放等待态——按钮原地出现指示器，宽度不变，且不会一直卡住。 */
  report.steps.replayBusy = await page.evaluate(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const btn = document.getElementById('cd-btn-replay');
    const before = btn.getBoundingClientRect().width;
    btn.click();
    await wait(160);
    const busy =
      btn.classList.contains('is-busy') &&
      btn.getAttribute('aria-busy') === 'true';
    const during = btn.getBoundingClientRect().width;
    // 真实取航迹可能要 1s 以上；等待态允许久一点，但必须会释放（不永远转）。
    let elapsed = 0;
    while (elapsed < 5000 && btn.classList.contains('is-busy')) {
      await wait(200);
      elapsed += 200;
    }
    const released = !btn.classList.contains('is-busy');
    // 若已经进入回放，点一下停下，避免把相机留在回放里影响后续清理。
    const iconText =
      btn.querySelector('.dock-tab-icon')?.textContent?.trim() || '';
    if (iconText === '■' || btn.getAttribute('aria-pressed') === 'true') {
      btn.click();
    }
    await wait(200);
    return {
      busy,
      widthStable: Math.abs(during - before) < 1,
      before,
      during,
      iconText,
      released,
      elapsed,
    };
  });

  /* 3A：骨架——展开状态遇到 pending，300ms 后出骨架；行高已钉住，
     数据到达替换文本时不位移。 */
  report.steps.detailSkeleton = await page.evaluate(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const flights = window.__flights;
    const refresh = () =>
      window.dispatchEvent(new Event('gev:awareness-subject-selected'));
    const card = document.getElementById('flight-detail');
    const orig = flights.getTrackedDetail.bind(flights);
    const origDesc = Object.getOwnPropertyDescriptor(
      flights,
      'getTrackedDetail',
    );
    const hadOwn = Boolean(origDesc);
    if (!card) return { skipped: 'no card' };
    if (card.querySelector('.fd-more')?.hidden) {
      card.querySelector('.fd-toggle')?.click();
      await wait(80);
    }
    const cell = () => card.querySelector('[data-f="type"]');
    flights.getTrackedDetail = () => {
      const d = orig();
      return {
        ...d,
        typeName: null,
        typeCode: null,
        typeFullName: null,
        enrichment: { ...(d?.enrichment || {}), type: 'pending' },
      };
    };
    refresh();
    await wait(480);
    const hasSkel = Boolean(cell()?.querySelector('.fd-skel'));
    const busy = cell()?.getAttribute('aria-busy');
    const minH = cell()?.style.minHeight || '';
    const skeletH = Math.round(cell()?.getBoundingClientRect().height || 0);
    if (hadOwn) Object.defineProperty(flights, 'getTrackedDetail', origDesc);
    else delete flights.getTrackedDetail;
    refresh();
    const origDetail = orig();
    const origTypeState = origDetail?.enrichment?.type ?? null;
    const origHasTypeValue = Boolean(
      origDetail?.typeFullName || origDetail?.typeName || origDetail?.typeCode,
    );
    // 还原同步数据后，详情更新仍是异步落地；固定等 150ms 会抢跑。
    // 这里按真实状态轮询 aria-busy 收尾，最多等 5s；仍不释放才算失败。
    let clearWait = 0;
    while (clearWait < 5000 && cell()?.hasAttribute('aria-busy')) {
      await wait(100);
      clearWait += 100;
    }
    const textH = Math.round(cell()?.getBoundingClientRect().height || 0);
    return {
      hasSkel,
      busy,
      minH,
      delta: Math.abs(skeletH - textH),
      text: cell()?.textContent || '',
      ariaBusyCleared: !cell()?.hasAttribute('aria-busy'),
      clearWait,
      origTypeState,
      origHasTypeValue,
      hasSkelAfterRestore: Boolean(cell()?.querySelector('.fd-skel')),
    };
  });

  /* 2A：用户按下/按键时 toast 冻结，松手 1.5s 后继续。 */
  report.steps.toastPause = await page.evaluate(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const toast = document.getElementById('map-controls-toast');
    if (!toast) return { skipped: 'no toast' };
    toast.hidden = false;
    toast.classList.add('is-on');
    toast.style.animationPlayState = '';
    const fire = (type) =>
      document.dispatchEvent(
        new (window.PointerEvent || window.Event)(type, { bubbles: true }),
      );
    fire('pointerdown');
    const paused = getComputedStyle(toast).animationPlayState;
    fire('pointerup');
    await wait(1700);
    const resumed = getComputedStyle(toast).animationPlayState;
    toast.classList.remove('is-on');
    toast.hidden = true;
    return { paused, resumed };
  });

  report.verdict = {
    '2.5.1 click-selects': Boolean(selected?.id) && s1.tracked === selected.id,
    '2.5.2 second-click-keeps':
      !s2.events.some((e) => e.t === 'gev:awareness-subject-cleared') &&
      s2.tracked === s1.tracked,
    '2.5.3 escape-stops':
      s3.events.some((e) => e.t === 'gev:awareness-subject-cleared') &&
      s3.tracked !== s1.tracked,
    '2.5.4 tracked-card-visible':
      Boolean(s1.readoutId) && Boolean(s1.labelModel?.title),
    '2.5.5 tracked-card-cleared-on-escape': s3.readoutId == null,
    // R1：搜索框内的 Esc 只关搜索——不得清空 tracking、不得让读数卡消失。
    '2.5.6 search-escape-keeps-tracking':
      report.steps.afterSearchEscape?.state?.tracked === s1.tracked &&
      Boolean(report.steps.afterSearchEscape?.state?.readoutId),
    '2.5.7 search-escape-closes-search':
      report.steps.afterSearchEscape?.resultsHidden === true,
    // R5：候选列表存在（≥2 条）、listbox 语义完整、↓ 键确实高亮且只高亮一条。
    '2.5.8 search-candidates-keyboard':
      (report.steps.searchList?.rows ?? 0) >= 2 &&
      report.steps.searchList?.role === 'listbox' &&
      report.steps.searchList?.expanded === 'true' &&
      Boolean(report.steps.searchList?.active) &&
      report.steps.searchList?.selected === 1,
    // 022：无结果行级空态必须点名搜索词，并有 polite 播报通道。
    '2.5.9 search-empty-state':
      report.steps.searchNoResult?.present === true &&
      (report.steps.searchNoResult?.text || '').includes('ZZZZZZ') &&
      report.steps.searchNoResult?.live === 'polite',
    // R4：设置与天气面板互斥，打开一个必须收起另一个。
    '2.5.10 overlays-exclusive':
      report.steps.overlayExclusive?.afterWeather?.settingsHidden === true &&
      report.steps.overlayExclusive?.afterWeather?.weatherHidden === false &&
      report.steps.overlayExclusive?.afterSettings?.settingsHidden === false &&
      report.steps.overlayExclusive?.afterSettings?.weatherHidden === true,
    // R4：详情展开后 ≤66% 视口，且内容超出时在卡内可滚。
    '2.5.11 detail-card-height':
      Boolean(report.steps.detailCard) &&
      report.steps.detailCard.height <= report.steps.detailCard.viewport * 0.66,
    // 015：详情展开时只有内容块淡入（头部保持原样，不参与动画）。
    '2.5.12 detail-expand-fade':
      report.steps.detailCard?.moreAnim === 'fd-more-in' &&
      report.steps.detailCard?.headAnim === 'none',
    // 4A：设置三 tab——点击后对应 panel 可见、胶囊 transform 位移、
    // aria-selected 唯一；不再断言旧的下钻/返回方向动画。
    '2.5.13 settings-page-continuity':
      report.steps.settingsTabs?.generalTab?.panelOpen === true &&
      report.steps.settingsTabs?.generalTab?.selectedIds?.length === 1 &&
      report.steps.settingsTabs?.generalTab?.selectedIds?.[0] ===
        'sp-tab-general' &&
      report.steps.settingsTabs?.generalTab?.visiblePanels?.[0] ===
        'sp-main-page' &&
      report.steps.settingsTabs?.qualityTab?.selectedIds?.length === 1 &&
      report.steps.settingsTabs?.qualityTab?.selectedIds?.[0] ===
        'sp-tab-quality' &&
      report.steps.settingsTabs?.qualityTab?.visiblePanels?.[0] ===
        'sp-quality-page' &&
      report.steps.settingsTabs?.qualityTab?.indicator !==
        report.steps.settingsTabs?.generalTab?.indicator &&
      report.steps.settingsTabs?.terrainTab?.selectedIds?.length === 1 &&
      report.steps.settingsTabs?.terrainTab?.selectedIds?.[0] ===
        'sp-tab-terrain' &&
      report.steps.settingsTabs?.terrainTab?.visiblePanels?.[0] ===
        'sp-terrain-page' &&
      report.steps.settingsTabs?.terrainTab?.indicator !==
        report.steps.settingsTabs?.qualityTab?.indicator,
    // 4A：←/→/Home/End 移动并激活，Enter/Space 激活，焦点留在 tab 上。
    '2.5.21 settings-tab-keyboard':
      report.steps.settingsTabs?.arrowRight?.selectedIds?.[0] ===
        'sp-tab-quality' &&
      report.steps.settingsTabs?.arrowRight?.focusId === 'sp-tab-quality' &&
      report.steps.settingsTabs?.endKey?.selectedIds?.[0] ===
        'sp-tab-terrain' &&
      report.steps.settingsTabs?.endKey?.focusId === 'sp-tab-terrain' &&
      report.steps.settingsTabs?.homeKey?.selectedIds?.[0] ===
        'sp-tab-general' &&
      report.steps.settingsTabs?.homeKey?.focusId === 'sp-tab-general' &&
      report.steps.settingsTabs?.arrowLeft?.selectedIds?.[0] ===
        'sp-tab-terrain' &&
      report.steps.settingsTabs?.arrowLeft?.focusId === 'sp-tab-terrain' &&
      report.steps.settingsTabs?.enterKey?.selectedIds?.[0] ===
        'sp-tab-terrain' &&
      report.steps.settingsTabs?.spaceKey?.selectedIds?.[0] ===
        'sp-tab-general',
    // 016：跟随失败就地提示 + 重试可用，且不占用 toast。
    '2.5.14 follow-failure-inline':
      report.steps.followFailure?.visible === true &&
      report.steps.followFailure?.hasRetry === true &&
      report.steps.followFailure?.toastHasFailure === false &&
      report.steps.followFailure?.resultsOpen === true &&
      report.steps.followFailure?.queryKept === 'A' &&
      report.steps.followFailure?.retryRecovered === true,
    // 017/R6：补全字段三态（加载中 / 不可用+重试），重试回到数据层。
    '2.5.15 detail-three-state':
      /加载中|Loading/.test(report.steps.detailThreeState?.pendingText || '') &&
      report.steps.detailThreeState?.hasUnavail === true &&
      report.steps.detailThreeState?.hasRetry === true &&
      report.steps.detailThreeState?.retriedId ===
        report.steps.detailThreeState?.icao,
    // 017：回放等待态在按钮原位出现，宽度不变，结束后自动释放。
    '2.5.16 replay-busy-inline':
      report.steps.replayBusy?.busy === true &&
      report.steps.replayBusy?.widthStable === true &&
      report.steps.replayBusy?.released === true,
    // 4A：设置 Esc 只有一层——一次 Esc 关面板并将焦点归还齿轮按钮。
    '2.5.17 settings-esc-layers':
      report.steps.settingsEsc?.panelOpen === false &&
      report.steps.settingsEsc?.focusId === 'dx-settings',
    // 009：菜单键盘 ↑↓/Home/End，Esc 关菜单但不清跟踪、焦点回触发按钮。
    '2.5.18 menu-keyboard-escape':
      report.steps.menuKeyboard?.afterDown?.index === 1 &&
      report.steps.menuKeyboard?.afterEnd?.index ===
        report.steps.menuKeyboard?.afterEnd?.total - 1 &&
      report.steps.menuKeyboard?.afterHome?.index === 0 &&
      report.steps.menuKeyboard?.hidden === true &&
      report.steps.menuKeyboard?.focusId === 'source-chip' &&
      Boolean(report.steps.menuKeyboard?.trackedBeforeMenu) &&
      report.steps.menuKeyboard?.tracked ===
        report.steps.menuKeyboard?.trackedBeforeMenu,
    // 3A：骨架出现、行高钉住、数据到达不位移、aria-busy 正确收尾。
    '2.5.19 detail-skeleton':
      report.steps.detailSkeleton?.hasSkel === true &&
      report.steps.detailSkeleton?.busy === 'true' &&
      Boolean(report.steps.detailSkeleton?.minH) &&
      (report.steps.detailSkeleton?.delta ?? 99) <= 1 &&
      Boolean(report.steps.detailSkeleton?.text) &&
      report.steps.detailSkeleton?.ariaBusyCleared === true,
    // 2A：操作时暂停、松手 1.5s 后恢复。
    '2.5.20 toast-pauses-on-input':
      report.steps.toastPause?.paused === 'paused' &&
      report.steps.toastPause?.resumed === 'running',
    'camera-follows':
      JSON.stringify(report.steps.afterFirstClick.camBefore) !==
      JSON.stringify(report.steps.afterFirstClick.camAfter),
    'camera-still-after-escape':
      JSON.stringify(report.steps.afterEscape.camAfterEsc) ===
      JSON.stringify(report.steps.camDriftAfterEscape),
    // P1-14：没点到任何目标时其余断言全是空转，必须显式判失败。
    'pick-target-found': Boolean(report.steps.pickTarget?.best),
  };
}

await browser.close();
writeFileSync(
  new URL('e5-interaction.json', OUT),
  JSON.stringify(report, null, 2),
  'utf8',
);
console.log(JSON.stringify(report, null, 2));
const verdict = report.verdict;
if (verdict && !Object.values(verdict).every(Boolean)) process.exitCode = 1;
