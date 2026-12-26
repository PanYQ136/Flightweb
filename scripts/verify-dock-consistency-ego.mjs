/**
 * 底部统一坞交互一致性验收（ego 通道）。
 *
 * 覆盖：
 *  - 5 个 Tab 顺序仍为 搜索 / 面板 / 回放 / 设置 / 天气；
 *  - 搜索、设置、天气同 Tab 关闭，Esc 关闭，点击外部关闭；
 *  - Esc 关闭后焦点回到触发按钮；外部点击不抢回焦点；
 *  - 同一时间只允许一个坞内浮层展开，设置/天气互斥；
 *  - 打开搜索会收起设置/天气，打开设置/天气会收起搜索；
 *  - 搜索空查询收起并把焦点交还搜索 Tab；
 *  - 搜索错误态的重试按钮持有焦点时，Esc 仍能关闭搜索并回焦。
 *
 * 用法：
 *   node scripts/run-ego.mjs scripts/verify-dock-consistency-ego.mjs http://127.0.0.1:4301/
 */
const ROOT =
  (globalThis.__EGO_PROJECT_ROOT || process.cwd()).replaceAll('\\', '/') + '/';
const BASE = (
  globalThis.__EGO_PARAMS?.[0] ||
  process.env.EGO_VERIFY_BASE ||
  'http://127.0.0.1:4320/'
).replace(/\/$/, '');
const OUT = ROOT + '_logs/dock-consistency/';
const fs = await import('node:fs/promises');
await fs.mkdir(OUT, { recursive: true });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const task = await taskSpace('flight-web dock consistency 20261127');
const page = await task.newPage();
await page.cdp('Emulation.setDeviceMetricsOverride', {
  width: 1280,
  height: 800,
  deviceScaleFactor: 1,
  mobile: false,
});

const readState = () =>
  page.evaluate(() => {
    const $ = (id) => document.getElementById(id);
    const open = (id) => {
      const el = $(id);
      return el ? !el.hidden : false;
    };
    const expanded = (id) => $(id)?.getAttribute('aria-expanded') ?? null;
    const activeEl = document.activeElement;
    const activeId = activeEl?.id || '';
    const activeClass =
      typeof activeEl?.className === 'string' ? activeEl.className : '';
    return {
      dockTabs: [...document.querySelectorAll('#dock-tabs .dock-tab')].map(
        (el) => el.id,
      ),
      dockTabCount: document.querySelectorAll('#dock-tabs .dock-tab').length,
      dockWrap: getComputedStyle($('dock-tabs')).flexWrap,
      searchOpen: open('cd-search-results'),
      searchExpanded: expanded('cd-btn-search'),
      searchActive: $('cd-btn-search')?.classList.contains('is-active'),
      searchFocus: $('cd-search-input') === activeEl,
      settingsOpen: open('settings-panel'),
      settingsExpanded: expanded('dx-settings'),
      settingsActive: $('dx-settings')?.classList.contains('is-active'),
      settingsFocus: Boolean($('settings-panel')?.contains(activeEl)),
      weatherOpen: open('weather-suite'),
      weatherExpanded: expanded('dx-weather'),
      weatherActive: $('dx-weather')?.classList.contains('is-active'),
      weatherFocus: Boolean($('weather-suite')?.contains(activeEl)),
      weatherFirstFocus: /^ws-/.test(activeId),
      activeId,
      activeClass,
      errorOpen: Boolean($('cd-error') && !$('cd-error').hidden),
      toast: $('map-controls-toast')?.textContent || '',
      weatherTab: $('dx-weather')?.getBoundingClientRect?.() ?? null,
    };
  });

const openOnly = (s) =>
  Number(s.searchOpen) + Number(s.settingsOpen) + Number(s.weatherOpen);
const flagsSynced = (s) =>
  s.searchExpanded === String(s.searchOpen) &&
  s.searchActive === s.searchOpen &&
  s.settingsExpanded === String(s.settingsOpen) &&
  s.settingsActive === s.settingsOpen &&
  s.weatherExpanded === String(s.weatherOpen) &&
  s.weatherActive === s.weatherOpen;

const steps = {};
const failures = [];
const check = (name, ok, detail) => {
  steps[name] = { ok: Boolean(ok), ...detail };
  if (!ok) failures.push(name);
};

await page.goto(`${BASE}/?demo=1&verify=1`, {
  waitUntil: 'load',
  timeout: 60_000,
});
await page.waitForSelector('#command-dock', {
  state: 'visible',
  timeout: 60_000,
});
await page
  .waitForFunction(
    () => (window.__flights?.getStats?.().count ?? 0) > 0,
    undefined,
    { timeout: 90_000 },
  )
  .catch(() => null);
await page.waitForFunction(
  () => document.readyState === 'complete',
  undefined,
  {
    timeout: 30_000,
  },
);
await sleep(2000);

const s0 = await readState();
check(
  'dock-tabs',
  s0.dockTabCount === 5 &&
    JSON.stringify(s0.dockTabs) ===
      JSON.stringify([
        'cd-btn-search',
        'cd-btn-panels',
        'cd-btn-replay',
        'dx-settings',
        'dx-weather',
      ]) &&
    s0.dockWrap === 'nowrap',
  { tabs: s0.dockTabs, wrap: s0.dockWrap },
);

/* 底栏视觉居中与等距：5 个按钮等宽、间距统一、图标盒与按钮同心，整条坞和中键
   都落在视口中线上（此前设置按钮额外的 8px margin 会让间距变成 4/4/12/4 且整体偏 4px）。 */
const dockGeometry = await page.evaluate(() => {
  const round = (n) => Math.round(n * 100) / 100;
  const tabs = [...document.querySelectorAll('#dock-tabs .dock-tab')];
  const rects = tabs.map((el) => el.getBoundingClientRect());
  const dock = document.getElementById('command-dock').getBoundingClientRect();
  const mid = rects[Math.floor(rects.length / 2)];
  return {
    gaps: rects.slice(1).map((r, i) => round(r.left - rects[i].right)),
    widths: rects.map((r) => round(r.width)),
    midOffset: round(mid.left + mid.width / 2 - window.innerWidth / 2),
    dockOffset: round(dock.left + dock.width / 2 - window.innerWidth / 2),
    icons: tabs.map((el) => {
      const br = el.getBoundingClientRect();
      const ir = el.querySelector('.dock-tab-icon')?.getBoundingClientRect();
      if (!ir) return null;
      return {
        w: round(ir.width),
        h: round(ir.height),
        dx: round(ir.left + ir.width / 2 - (br.left + br.width / 2)),
        dy: round(ir.top + ir.height / 2 - (br.top + br.height / 2)),
      };
    }),
  };
});
const near = (a, b, eps = 0.5) => Math.abs(a - b) <= eps;
check(
  'dock-geometry',
  dockGeometry.gaps.length === 4 &&
    dockGeometry.gaps.every((g) => near(g, 4)) &&
    dockGeometry.widths.every((w) => near(w, dockGeometry.widths[0])) &&
    dockGeometry.icons.every(
      (ic) =>
        ic &&
        near(ic.w, 16) &&
        near(ic.h, 16) &&
        near(ic.dx, 0) &&
        near(ic.dy, 0),
    ) &&
    near(dockGeometry.midOffset, 0) &&
    near(dockGeometry.dockOffset, 0),
  dockGeometry,
);

/* ── 同 Tab 关闭 ─────────────────────────────────────────────── */
await page.click('#cd-btn-search');
await sleep(200);
const sSearchOpen = await readState();
await page.click('#cd-btn-search');
await sleep(200);
const sSearchClosedByTab = await readState();
check(
  'search-tab-toggle',
  sSearchOpen.searchOpen &&
    sSearchOpen.searchFocus &&
    sSearchOpen.searchExpanded === 'true' &&
    !sSearchClosedByTab.searchOpen &&
    sSearchClosedByTab.searchExpanded === 'false' &&
    sSearchClosedByTab.activeId === 'cd-btn-search' &&
    flagsSynced(sSearchClosedByTab),
  {
    opened: sSearchOpen.searchOpen,
    inputFocused: sSearchOpen.searchFocus,
    closed: !sSearchClosedByTab.searchOpen,
    focus: sSearchClosedByTab.activeId,
  },
);

await page.click('#dx-settings');
await sleep(250);
const sSettingsOpen = await readState();
await page.click('#dx-settings');
await sleep(250);
const sSettingsClosedByTab = await readState();
check(
  'settings-tab-toggle',
  sSettingsOpen.settingsOpen &&
    sSettingsOpen.settingsFocus &&
    sSettingsOpen.settingsExpanded === 'true' &&
    sSettingsOpen.weatherOpen === false &&
    !sSettingsClosedByTab.settingsOpen &&
    sSettingsClosedByTab.settingsExpanded === 'false' &&
    sSettingsClosedByTab.activeId === 'dx-settings' &&
    flagsSynced(sSettingsClosedByTab),
  {
    opened: sSettingsOpen.settingsOpen,
    panelFocus: sSettingsOpen.settingsFocus,
    closed: !sSettingsClosedByTab.settingsOpen,
    focus: sSettingsClosedByTab.activeId,
  },
);

await page.click('#dx-weather');
await sleep(250);
const sWeatherOpen = await readState();
await page.click('#dx-weather');
await sleep(250);
const sWeatherClosedByTab = await readState();
check(
  'weather-tab-toggle',
  sWeatherOpen.weatherOpen &&
    sWeatherOpen.weatherFirstFocus &&
    sWeatherOpen.weatherExpanded === 'true' &&
    sWeatherOpen.settingsOpen === false &&
    !sWeatherClosedByTab.weatherOpen &&
    sWeatherClosedByTab.weatherExpanded === 'false' &&
    sWeatherClosedByTab.activeId === 'dx-weather' &&
    flagsSynced(sWeatherClosedByTab),
  {
    opened: sWeatherOpen.weatherOpen,
    firstLayerFocused: sWeatherOpen.weatherFirstFocus,
    closed: !sWeatherClosedByTab.weatherOpen,
    focus: sWeatherClosedByTab.activeId,
  },
);

/* ── Esc 关闭 + 回焦 ─────────────────────────────────────────── */
await page.click('#dx-weather');
await sleep(250);
await page.keyboard.press('Escape');
await sleep(250);
const sWeatherEsc = await readState();
check(
  'weather-esc',
  !sWeatherEsc.weatherOpen &&
    sWeatherEsc.weatherExpanded === 'false' &&
    sWeatherEsc.activeId === 'dx-weather' &&
    flagsSynced(sWeatherEsc),
  { open: sWeatherEsc.weatherOpen, focus: sWeatherEsc.activeId },
);

await page.click('#dx-settings');
await sleep(250);
await page.keyboard.press('Escape');
await sleep(250);
const sSettingsEsc = await readState();
check(
  'settings-esc',
  !sSettingsEsc.settingsOpen &&
    sSettingsEsc.settingsExpanded === 'false' &&
    sSettingsEsc.activeId === 'dx-settings' &&
    flagsSynced(sSettingsEsc),
  { open: sSettingsEsc.settingsOpen, focus: sSettingsEsc.activeId },
);

await page.click('#cd-btn-search');
await sleep(250);
await page.keyboard.press('Escape');
await sleep(250);
const sSearchEsc = await readState();
check(
  'search-esc',
  !sSearchEsc.searchOpen &&
    sSearchEsc.searchExpanded === 'false' &&
    sSearchEsc.activeId === 'cd-btn-search' &&
    flagsSynced(sSearchEsc),
  { open: sSearchEsc.searchOpen, focus: sSearchEsc.activeId },
);

/* ── 点击外部关闭 ───────────────────────────────────────────── */
await page.click('#dx-weather');
await sleep(250);
// 天气台改为从坞按钮原位展开后，1280×800 下面板中心覆盖 (640,240)；
// 改点左侧空白地图区域，保证验证的是“点击面板外部关闭”。
await page.mouse.click(200, 400, { label: 'click map outside weather' });
await sleep(250);
const sWeatherOutside = await readState();
check(
  'weather-outside',
  !sWeatherOutside.weatherOpen &&
    sWeatherOutside.weatherExpanded === 'false' &&
    sWeatherOutside.activeId !== 'dx-weather' &&
    !sWeatherOutside.weatherFocus &&
    flagsSynced(sWeatherOutside),
  {
    open: sWeatherOutside.weatherOpen,
    focus: sWeatherOutside.activeId,
  },
);

await page.click('#dx-settings');
await sleep(250);
// 设置面板新增坐标显示分组后在 1280×800 下更高，固定点 (640,240) 会落进面板；
// 改点左侧空白地图区域，保证验证的是“点击面板外部关闭”。
await page.mouse.click(200, 400, { label: 'click map outside settings' });
await sleep(250);
const sSettingsOutside = await readState();
check(
  'settings-outside',
  !sSettingsOutside.settingsOpen &&
    sSettingsOutside.settingsExpanded === 'false' &&
    sSettingsOutside.activeId !== 'dx-settings' &&
    !sSettingsOutside.settingsFocus &&
    flagsSynced(sSettingsOutside),
  {
    open: sSettingsOutside.settingsOpen,
    focus: sSettingsOutside.activeId,
  },
);

await page.click('#cd-btn-search');
await sleep(250);
await page.mouse.click(640, 240, { label: 'click map outside search' });
await sleep(250);
const sSearchOutside = await readState();
check(
  'search-outside',
  !sSearchOutside.searchOpen &&
    sSearchOutside.searchExpanded === 'false' &&
    sSearchOutside.activeId !== 'cd-btn-search' &&
    !sSearchOutside.searchFocus &&
    flagsSynced(sSearchOutside),
  {
    open: sSearchOutside.searchOpen,
    focus: sSearchOutside.activeId,
  },
);

/* ── 搜索 → 设置 / 天气互斥 ─────────────────────────────────── */
await page.click('#cd-btn-search');
await sleep(250);
await page.click('#dx-settings');
await sleep(250);
const sSettingsAfterSearch = await readState();
check(
  'search-to-settings',
  sSettingsAfterSearch.settingsOpen &&
    !sSettingsAfterSearch.searchOpen &&
    !sSettingsAfterSearch.weatherOpen &&
    sSettingsAfterSearch.settingsFocus &&
    openOnly(sSettingsAfterSearch) === 1 &&
    flagsSynced(sSettingsAfterSearch),
  {
    settings: sSettingsAfterSearch.settingsOpen,
    search: sSettingsAfterSearch.searchOpen,
  },
);

await page.click('#dx-weather');
await sleep(250);
const sWeatherAfterSettings = await readState();
check(
  'settings-to-weather',
  sWeatherAfterSettings.weatherOpen &&
    !sWeatherAfterSettings.settingsOpen &&
    !sWeatherAfterSettings.searchOpen &&
    sWeatherAfterSettings.weatherFirstFocus &&
    openOnly(sWeatherAfterSettings) === 1 &&
    flagsSynced(sWeatherAfterSettings),
  {
    weather: sWeatherAfterSettings.weatherOpen,
    settings: sWeatherAfterSettings.settingsOpen,
  },
);

await page.click('#cd-btn-search');
await sleep(250);
const sSearchAfterWeather = await readState();
check(
  'weather-to-search',
  sSearchAfterWeather.searchOpen &&
    !sSearchAfterWeather.settingsOpen &&
    !sSearchAfterWeather.weatherOpen &&
    sSearchAfterWeather.searchFocus &&
    openOnly(sSearchAfterWeather) === 1 &&
    flagsSynced(sSearchAfterWeather),
  {
    search: sSearchAfterWeather.searchOpen,
    weather: sSearchAfterWeather.weatherOpen,
  },
);

/* ── 搜索空查询、错误聚焦时 Esc ─────────────────────────────── */
await page.fill('#cd-search-input', 'A');
await sleep(300);
await page.fill('#cd-search-input', '');
await sleep(250);
const sSearchEmpty = await readState();
check(
  'search-empty-closes',
  !sSearchEmpty.searchOpen &&
    sSearchEmpty.searchExpanded === 'false' &&
    sSearchEmpty.activeId === 'cd-btn-search' &&
    flagsSynced(sSearchEmpty),
  { open: sSearchEmpty.searchOpen, focus: sSearchEmpty.activeId },
);

const errorProbe = await page.evaluate(() => {
  const flights = window.__flights;
  if (!flights?.trackById) return { skipped: 'no flights.trackById' };
  const original = flights.trackById;
  flights.trackById = () => false;
  window.__restoreDockTrackById = () => {
    flights.trackById = original;
    delete window.__restoreDockTrackById;
  };
  return {};
});
await page.click('#cd-btn-search');
await sleep(250);
await page.fill('#cd-search-input', 'A');
await sleep(300);
const errorRows = await page.evaluate(
  () => document.querySelectorAll('#cd-search-results .cd-result').length,
);
if (!errorProbe.skipped && errorRows > 0) {
  await page.evaluate(() =>
    document.querySelector('#cd-search-results .cd-result')?.click(),
  );
  await sleep(250);
  const sErrorFocus = await readState();
  check(
    'search-error-retry-focus',
    sErrorFocus.searchOpen &&
      sErrorFocus.errorOpen &&
      /cd-retry/.test(sErrorFocus.activeClass),
    {
      open: sErrorFocus.searchOpen,
      error: sErrorFocus.errorOpen,
      focus: sErrorFocus.activeClass,
    },
  );
  await page.keyboard.press('Escape');
  await sleep(250);
  const sErrorEsc = await readState();
  check(
    'search-error-esc',
    !sErrorEsc.searchOpen &&
      !sErrorEsc.errorOpen &&
      sErrorEsc.activeId === 'cd-btn-search' &&
      flagsSynced(sErrorEsc),
    { open: sErrorEsc.searchOpen, focus: sErrorEsc.activeId },
  );
} else {
  steps['search-error-retry-focus'] = {
    ok: false,
    skipped: errorProbe.skipped || 'no candidate rows',
    rows: errorRows,
  };
  failures.push('search-error-retry-focus');
}
await page.evaluate(() => window.__restoreDockTrackById?.());

/* ── 汇总 ───────────────────────────────────────────────────── */
const finalState = await readState();
check(
  'final-clean',
  !finalState.searchOpen &&
    !finalState.settingsOpen &&
    !finalState.weatherOpen &&
    flagsSynced(finalState),
  {
    search: finalState.searchOpen,
    settings: finalState.settingsOpen,
    weather: finalState.weatherOpen,
  },
);

const report = {
  generatedAt: new Date().toISOString(),
  base: BASE,
  viewport: '1280x800',
  steps,
  failures,
  ok: failures.length === 0,
};
await fs.writeFile(
  OUT + 'dock-consistency.json',
  JSON.stringify(report, null, 2),
  'utf8',
);
console.log(JSON.stringify(report, null, 2));
if (report.ok) await task.finish({ keep: [] });
process.exitCode = report.ok ? 0 : 1;
