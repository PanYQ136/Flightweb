/**
 * UI 广度扩展：底部命令坞（dock）+ 顶部搜索 + 工作台 + 航迹时间轴。
 *
 * 设计约束：
 *  - 独立挂载在 #cesiumContainer 内，不塞进 status-head。
 *  - boot 零请求：搜索/回放只在用户交互后调用既有 API；不新增轮询。
 *  - 5 个主 Tab 不变：搜索 / 面板 / 回放 / 设置 / 天气（后两者由 dockExtras 追加）。
 *  - 搜索：呼号/注册号/ICAO 分段查询 + 最近/收藏/附近 + 空中/地面/紧急筛选；
 *  - 面板：工作台，独立控制各面板显隐 + 四套预设；
 *  - 回放：航班选择、6/24/72h 时间轴、播放/倍速/循环、镜头模式、曲线、GPX/CSV。
 *
 * @param {object} o
 * @param {object} o.host            - 挂载容器（#cesiumContainer）
 * @param {object} o.viewer          - Cesium Viewer
 * @param {object} o.flights         - legacy flights facade（含 findCandidates/trackById）
 * @param {object} o.history         - historyTrack（含 series/load）
 * @param {function} o.getTrackedId  - () => icao24|null
 * @param {function} o.t             - i18n 翻译函数
 */
import * as Cesium from 'cesium';
import { notifyMapControlsToast } from './toast.js';
import { createToolbarButton } from './button.js';
import {
  markOverlayOpened,
  markOverlayClosed,
  isTopmostOverlay,
} from './escapeStack.js';
import { createWorkbench } from './workbench.js';
import { createReplayPanel } from './replayPanel.js';

/** 009：搜索在 Esc 归属表里的 id。 */
const SEARCH_OVERLAY_ID = 'search';
const WORKBENCH_OVERLAY_ID = 'workbench';
const REPLAY_OVERLAY_ID = 'replay';
/** 统一坞内浮层切换事件：搜索/工作台/回放/设置/天气同时只允许一个展开。 */
const DOCK_OVERLAY_OPEN_EVENT = 'flight-dock-overlay-open';
const RECENT_KEY = 'gev:search-recent';
const FAVORITES_KEY = 'gev:search-favorites';
const MAX_RESULTS = 8;
const MAX_SAVED = 10;
const SAVED_FAVORITES = 50;
const HOURS = [6, 24, 72];

function readSaved(key, max = MAX_SAVED) {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    const parsed = JSON.parse(raw || '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item) => item && /^[0-9a-f]{6}$/.test(item.icao24))
      .slice(0, max);
  } catch {
    return [];
  }
}

function writeSaved(key, rows, max = MAX_SAVED) {
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify(rows.slice(0, max)));
  } catch {
    /* 隐私模式忽略持久化 */
  }
}

function distanceKm(a, b) {
  if (!a || !b || !Number.isFinite(a.lat) || !Number.isFinite(a.lon))
    return null;
  if (!Number.isFinite(b.lat) || !Number.isFinite(b.lon)) return null;
  const toRad = (v) => (v * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const x =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(x)));
}

export function createCommandDock({
  host,
  viewer,
  flights,
  history,
  getTrackedId,
  t,
}) {
  const doc = globalThis.document;
  const root = doc.createElement('div');
  root.id = 'command-dock';
  root.setAttribute('role', 'toolbar');
  root.setAttribute('aria-label', t('Command dock'));

  /* ── 搜索框（R5 + 二级层：分段/最近/收藏/附近/筛选）──────────── */
  const searchWrap = doc.createElement('div');
  searchWrap.className = 'cd-search';
  const input = doc.createElement('input');
  input.id = 'cd-search-input';
  input.type = 'search';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.placeholder = t('Search callsign / registration / ICAO');
  input.setAttribute('aria-label', t('Search aircraft'));
  // W3C Combobox 模式：焦点留在输入框，候选用 aria-activedescendant 指向。
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-expanded', 'false');
  input.setAttribute('aria-controls', 'cd-search-results');
  input.setAttribute('aria-autocomplete', 'list');

  const scopesEl = doc.createElement('div');
  scopesEl.className = 'cd-scopes';
  scopesEl.setAttribute('role', 'tablist');
  scopesEl.setAttribute('aria-label', t('Search scope'));
  const scopeDefs = [
    ['search', 'Search'],
    ['recent', 'Recent'],
    ['favorites', 'Favorites'],
    ['nearby', 'Nearby'],
  ];
  const scopeButtons = new Map();
  for (const [key, label] of scopeDefs) {
    const b = doc.createElement('button');
    b.type = 'button';
    b.className = 'cd-scope';
    b.id = `cd-scope-${key}`;
    b.dataset.scope = key;
    b.textContent = t(label);
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(key === 'search'));
    b.tabIndex = key === 'search' ? 0 : -1;
    scopeButtons.set(key, b);
    scopesEl.appendChild(b);
  }

  const filtersEl = doc.createElement('div');
  filtersEl.className = 'cd-filters';
  filtersEl.setAttribute('role', 'group');
  filtersEl.setAttribute('aria-label', t('Flight filters'));
  const filterDefs = [
    ['all', 'All'],
    ['air', 'Airborne'],
    ['ground', 'Ground'],
    ['emergency', 'Emergency'],
  ];
  const filterButtons = new Map();
  for (const [key, label] of filterDefs) {
    const b = doc.createElement('button');
    b.type = 'button';
    b.className = 'cd-filter';
    b.dataset.filter = key;
    b.textContent = t(label);
    b.setAttribute('aria-pressed', String(key === 'all'));
    filterButtons.set(key, b);
    filtersEl.appendChild(b);
  }

  const searchMeta = doc.createElement('div');
  searchMeta.className = 'cd-search-meta';
  const metaHint = doc.createElement('span');
  metaHint.className = 'cd-meta-hint';
  const clearSaved = doc.createElement('button');
  clearSaved.type = 'button';
  clearSaved.className = 'cd-clear-saved';
  clearSaved.id = 'cd-clear-saved';
  clearSaved.textContent = t('Clear');
  clearSaved.hidden = true;
  searchMeta.append(metaHint, clearSaved);

  const results = doc.createElement('div');
  results.id = 'cd-search-results';
  results.className = 'cd-results';
  results.hidden = true;
  results.setAttribute('role', 'listbox');
  results.setAttribute('aria-label', t('Search results'));
  // 结果数量/无结果播报：常驻 polite status，不抢焦点。
  const status = doc.createElement('span');
  status.className = 'cd-status';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  // 016：跟随失败的落点。放在 listbox 之外，避免把非 option 角色塞进
  // listbox；role=alert 让读屏立即知道这次跟随没成功，且它不会自动消失。
  const errorBox = doc.createElement('div');
  errorBox.id = 'cd-error';
  errorBox.className = 'cd-error';
  errorBox.setAttribute('role', 'alert');
  errorBox.hidden = true;
  searchWrap.append(
    input,
    scopesEl,
    filtersEl,
    searchMeta,
    results,
    errorBox,
    status,
  );

  /* ── dock tabs（搜索 / 面板 / 回放，设置/天气由 dockExtras 追加）── */
  const tabsHost = doc.createElement('div');
  tabsHost.id = 'dock-tabs';
  tabsHost.className = 'dock-tabs';
  tabsHost.setAttribute('role', 'group');
  tabsHost.setAttribute('aria-label', t('Command dock'));

  const mkTab = (id, label, shortLabel, glyph) => {
    const button = createToolbarButton({
      id,
      className: 'dock-tab',
      text: '',
      label,
    });
    const icon = doc.createElement('span');
    icon.className = 'dock-tab-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = glyph;
    const text = doc.createElement('span');
    text.className = 'dock-tab-label';
    text.textContent = shortLabel;
    button.append(icon, text);
    button.setAttribute('aria-expanded', 'false');
    return { button, icon, labelEl: text };
  };
  const searchTab = mkTab(
    'cd-btn-search',
    t('Search aircraft'),
    t('Search'),
    '⌕',
  );
  const panelsTab = mkTab(
    'cd-btn-panels',
    t('Panel workbench'),
    t('Panels'),
    '▤',
  );
  const replayTab = mkTab('cd-btn-replay', t('Track replay'), t('Replay'), '▶');
  const searchBtn = searchTab.button;
  const panelsBtn = panelsTab.button;
  const replayBtn = replayTab.button;
  searchBtn.setAttribute('aria-controls', 'cd-search-results');
  panelsBtn.setAttribute('aria-controls', 'cd-workbench');
  replayBtn.setAttribute('aria-controls', 'cd-replay-panel');
  tabsHost.append(searchBtn, panelsBtn, replayBtn);
  /* 017：回放取不到航迹时就地说明（贴在坞上方，absolute 定位不参与布局），
     按钮本身仍可再点，等于自带重试；不用会自动消失的 toast。 */
  const replayNote = doc.createElement('div');
  replayNote.className = 'cd-note';
  replayNote.setAttribute('role', 'alert');
  replayNote.hidden = true;
  const hideReplayNote = () => {
    replayNote.hidden = true;
  };

  root.append(tabsHost, searchWrap, replayNote);
  host.appendChild(root);

  const notify = (msg) => {
    // 复用 map-controls 的 toast（同一宿主、同一动画），不新增定时器。
    notifyMapControlsToast(msg);
  };

  /* ── 搜索逻辑 ───────────────────────────────────────────────── */
  let scope = 'search';
  let filter = 'all';
  /* 悬停预览（peek）：移进 Tab 摊开对应面板，移开且未钉住才收起。
     钉住 = 点击 Tab 或点面板内部；关闭统一复用各面板自己的 close。 */
  let peek = '';
  const PEEK_OPEN_MS = 140;
  const PEEK_CLOSE_MS = 260;
  let peekTimer = 0;
  let hoverTimer = 0;
  const clearPeekTimer = () => {
    if (peekTimer) {
      clearTimeout(peekTimer);
      peekTimer = 0;
    }
  };
  const clearHoverTimer = () => {
    if (hoverTimer) {
      clearTimeout(hoverTimer);
      hoverTimer = 0;
    }
  };
  let candidates = [];
  let activeIndex = -1;
  let recentRows = readSaved(RECENT_KEY);
  let favoriteRows = readSaved(FAVORITES_KEY, SAVED_FAVORITES);
  const favoriteIds = new Set(favoriteRows.map((item) => item.icao24));
  const rowId = (index) => `cd-opt-${index}`;

  const clearActive = () => {
    activeIndex = -1;
    input.removeAttribute('aria-activedescendant');
  };
  const setActive = (index) => {
    const rows = results.querySelectorAll('.cd-result');
    if (!rows.length) {
      clearActive();
      return;
    }
    const next = ((index % rows.length) + rows.length) % rows.length;
    activeIndex = next;
    rows.forEach((row, i) => {
      const on = i === next;
      row.classList.toggle('is-active', on);
      row.setAttribute('aria-selected', String(on));
    });
    input.setAttribute('aria-activedescendant', rowId(next));
  };

  const dispatchOpen = (id) => {
    doc.dispatchEvent(
      new CustomEvent(DOCK_OVERLAY_OPEN_EVENT, { detail: { id } }),
    );
  };

  const setScope = (next, { focus = false } = {}) => {
    scope = ['search', 'recent', 'favorites', 'nearby'].includes(next)
      ? next
      : 'search';
    for (const [key, b] of scopeButtons) {
      const on = key === scope;
      b.setAttribute('aria-selected', String(on));
      b.tabIndex = on ? 0 : -1;
      b.classList.toggle('is-active', on);
    }
    clearSaved.hidden = scope !== 'recent' && scope !== 'favorites';
    if (focus) scopeButtons.get(scope)?.focus?.();
  };

  const setFilter = (next) => {
    filter = ['all', 'air', 'ground', 'emergency'].includes(next)
      ? next
      : 'all';
    for (const [key, b] of filterButtons)
      b.setAttribute('aria-pressed', String(key === filter));
  };

  const passesFilter = (hit) => {
    if (filter === 'air') return !hit.onGround;
    if (filter === 'ground') return Boolean(hit.onGround);
    if (filter === 'emergency') return Boolean(hit.emergency);
    return true;
  };

  const toSaved = (hit) => ({
    icao24: String(hit.icao24 || '').toLowerCase(),
    callsign: hit.callsign || null,
    registration: hit.registration || null,
    airline: hit.airline || null,
    routeOrigin: hit.routeOrigin || hit.origin || null,
    routeDestination: hit.routeDestination || hit.destination || null,
    altitudeM: Number.isFinite(hit.altitudeM) ? hit.altitudeM : null,
    savedAt: Date.now(),
  });

  const rememberRecent = (hit) => {
    if (!hit?.icao24) return;
    const entry = toSaved(hit);
    recentRows = [
      entry,
      ...recentRows.filter((row) => row.icao24 !== entry.icao24),
    ].slice(0, MAX_SAVED);
    writeSaved(RECENT_KEY, recentRows);
    updateScopeCounts();
  };

  const toggleFavorite = (hit) => {
    if (!hit?.icao24) return;
    const id = String(hit.icao24).toLowerCase();
    if (favoriteIds.has(id)) {
      favoriteIds.delete(id);
      favoriteRows = favoriteRows.filter((row) => row.icao24 !== id);
    } else {
      favoriteIds.add(id);
      favoriteRows = [toSaved(hit), ...favoriteRows].slice(0, SAVED_FAVORITES);
    }
    writeSaved(FAVORITES_KEY, favoriteRows, SAVED_FAVORITES);
    updateScopeCounts();
    if (scope === 'search' && input.value.trim()) renderResults();
    else renderMode();
  };

  const updateScopeCounts = () => {
    const counts = {
      search: '',
      recent: recentRows.length ? ` ${recentRows.length}` : '',
      favorites: favoriteRows.length ? ` ${favoriteRows.length}` : '',
      nearby: '',
    };
    for (const [key, label] of scopeDefs) {
      const b = scopeButtons.get(key);
      if (b) b.textContent = `${t(label)}${counts[key]}`;
    }
    clearSaved.textContent =
      scope === 'favorites' ? t('Clear favorites') : t('Clear recent');
  };

  const resolveSaved = (entry) => {
    const hit =
      flights.findCandidates?.(entry.icao24, { limit: 1 })?.[0] ??
      flights.findByQuery?.(entry.icao24);
    if (hit) {
      return {
        ...hit,
        callsign: hit.callsign || entry.callsign,
        registration: hit.registration || entry.registration,
        airline: hit.airline || entry.airline,
        routeOrigin: hit.routeOrigin || entry.routeOrigin,
        routeDestination: hit.routeDestination || entry.routeDestination,
        saved: true,
      };
    }
    return {
      ...entry,
      icao24: entry.icao24,
      altitudeM: entry.altitudeM,
      onGround: false,
      saved: true,
      unavailable: true,
    };
  };

  const cameraPoint = () => {
    const carto = viewer?.camera?.positionCartographic;
    if (!carto) return null;
    const lat = Cesium.Math.toDegrees(carto.latitude);
    const lon = Cesium.Math.toDegrees(carto.longitude);
    return Number.isFinite(lat) && Number.isFinite(lon) ? { lat, lon } : null;
  };

  const distanceToHit = (hit) => {
    const center = cameraPoint();
    if (
      !center ||
      !Number.isFinite(hit.latitude) ||
      !Number.isFinite(hit.longitude)
    )
      return null;
    return distanceKm(center, { lat: hit.latitude, lon: hit.longitude });
  };

  const filterHits = (hits) => hits.filter(passesFilter);

  const appendEmpty = (message, hint = '') => {
    const none = doc.createElement('div');
    none.className = 'cd-noresult';
    none.textContent = message;
    if (hint) {
      const hintEl = doc.createElement('span');
      hintEl.className = 'cd-hint';
      hintEl.textContent = hint;
      none.appendChild(hintEl);
    }
    results.appendChild(none);
  };

  const appendRow = (hit, index) => {
    const row = doc.createElement('div');
    row.className = 'cd-result';
    row.id = rowId(index);
    row.dataset.icao = hit.icao24 || '';
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', 'false');

    const main = doc.createElement('span');
    main.className = 'cd-result-main';
    const name = doc.createElement('span');
    name.className = 'cd-result-name';
    name.textContent = hit.callsign || hit.registration || hit.icao24;
    const hex = doc.createElement('span');
    hex.className = 'cd-result-hex';
    hex.textContent = hit.icao24 ? ` · ${hit.icao24}` : '';
    main.append(name, hex);

    const meta = doc.createElement('span');
    meta.className = 'cd-result-meta';
    const bits = [];
    if (hit.routeOrigin && hit.routeDestination)
      bits.push(`${hit.routeOrigin}–${hit.routeDestination}`);
    if (hit.airline) bits.push(hit.airline);
    if (Number.isFinite(hit.altitudeM))
      bits.push(
        String(Math.round((hit.altitudeM * 3.28084) / 100))
          .padStart(3, '0')
          .replace(/^/, 'FL'),
      );
    if (Number.isFinite(hit.velocityMps))
      bits.push(`${Math.round(hit.velocityMps * 3.6)} km/h`);
    const dist = Number.isFinite(hit.distance)
      ? hit.distance / 1000
      : distanceToHit(hit);
    if (Number.isFinite(dist)) bits.push(`${Math.round(dist)} km`);
    if (hit.onGround) bits.push(t('Ground'));
    if (hit.emergency) bits.push(t('Emergency'));
    if (hit.unavailable) bits.push(t('Not in snapshot'));
    meta.textContent = bits.join(' · ');

    const star = doc.createElement('button');
    star.type = 'button';
    star.className = 'cd-fav';
    const isFav = favoriteIds.has(String(hit.icao24 || '').toLowerCase());
    star.textContent = isFav ? '★' : '☆';
    star.setAttribute(
      'aria-label',
      isFav ? t('Remove favorite') : t('Add favorite'),
    );
    star.setAttribute('aria-pressed', String(isFav));
    star.addEventListener('pointerdown', (event) => event.preventDefault());
    star.addEventListener('click', (event) => {
      event.stopPropagation();
      toggleFavorite(hit);
    });

    row.append(main, meta, star);
    // pointerdown 阻止默认聚焦，点击时输入框不丢焦点。
    row.addEventListener('pointerdown', (event) => event.preventDefault());
    row.addEventListener('click', () => followHit(hit));
    results.appendChild(row);
  };

  const renderHits = (hits, { emptyMessage, emptyHint = '' } = {}) => {
    results.replaceChildren();
    clearActive();
    errorBox.hidden = true;
    candidates = filterHits(hits);
    if (!candidates.length) {
      appendEmpty(emptyMessage || t('No aircraft matched'), emptyHint);
      status.textContent = emptyMessage || t('No aircraft matched');
    } else {
      candidates.forEach(appendRow);
      status.textContent = t('{count} matches', { count: candidates.length });
    }
    results.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    metaHint.textContent =
      scope === 'recent'
        ? t('Saved locally on this device')
        : scope === 'favorites'
          ? t('Saved locally on this device')
          : scope === 'nearby'
            ? t('Within 200 km of the camera')
            : t('Only loaded flights are searched');
    clearSaved.hidden = scope !== 'recent' && scope !== 'favorites';
  };

  const renderSaved = (mode) => {
    const rows = mode === 'favorites' ? favoriteRows : recentRows;
    const hits = rows.map(resolveSaved);
    renderHits(hits, {
      emptyMessage:
        mode === 'favorites'
          ? t('No favorites yet')
          : t('No recent flights yet'),
      emptyHint:
        mode === 'favorites'
          ? t('Tap ☆ on a search result to save it')
          : t('Followed flights appear here'),
    });
    updateScopeCounts();
  };

  const renderNearby = () => {
    const center = viewer?.camera?.positionWC;
    const hits = center
      ? filterHits(flights.getNearby?.(center, 200_000, 8) ?? []).map((hit) => {
          const described =
            flights.findCandidates?.(hit.icao24, { limit: 1 })?.[0] ??
            flights.findByQuery?.(hit.icao24);
          return {
            ...(described || {}),
            ...hit,
            callsign: described?.callsign || hit.callsign || null,
            registration: described?.registration || null,
            latitude: described?.latitude ?? null,
            longitude: described?.longitude ?? null,
            distance: hit.distance,
          };
        })
      : [];
    renderHits(hits, {
      emptyMessage: t('No nearby aircraft'),
      emptyHint: t('Move the map closer to traffic'),
    });
  };

  const renderSearch = () => {
    const q = input.value.trim();
    if (!q) {
      renderHits([], {
        emptyMessage: t('Search callsign / registration / ICAO'),
        emptyHint: t('Only loaded flights are searched'),
      });
      status.textContent = '';
      return;
    }
    let hits = flights.findCandidates?.(q, { limit: MAX_RESULTS }) ?? [];
    // 兼容尚未提供候选接口的 facade：退化为单命中（行为不倒退）。
    if (!hits.length) {
      const single = flights.findByQuery?.(q);
      if (single) hits = [single];
    }
    renderHits(hits, {
      emptyMessage: t('No aircraft matched for "{query}"', { query: q }),
      emptyHint: t('Only loaded flights are searched'),
    });
  };

  const renderMode = () => {
    if (scope === 'recent') renderSaved('recent');
    else if (scope === 'favorites') renderSaved('favorites');
    else if (scope === 'nearby') renderNearby();
    else renderSearch();
  };

  const renderResults = () => {
    errorBox.hidden = true;
    if (!input.value.trim() && scope === 'search') {
      closeSearch({ restoreFocus: true });
      return;
    }
    renderMode();
  };

  const openSearch = ({ focus = true } = {}) => {
    searchWrap.classList.add('is-open');
    results.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    searchBtn.setAttribute('aria-expanded', 'true');
    searchBtn.classList.add('is-active');
    markOverlayOpened(SEARCH_OVERLAY_ID);
    dispatchOpen(SEARCH_OVERLAY_ID);
    renderMode();
    if (focus) {
      input.focus();
      input.select();
    }
  };
  const closeSearch = ({ restoreFocus = false } = {}) => {
    results.hidden = true;
    errorBox.hidden = true;
    searchWrap.classList.remove('is-open');
    input.setAttribute('aria-expanded', 'false');
    searchBtn.setAttribute('aria-expanded', 'false');
    searchBtn.classList.remove('is-active');
    markOverlayClosed(SEARCH_OVERLAY_ID);
    clearActive();
    if (peek === 'search') {
      peek = '';
      clearPeekTimer();
    }
    if (restoreFocus) searchBtn.focus?.();
  };
  // 016：跟随失败就地呈现——保留查询词与候选，给一个可键盘触达的重试入口；
  // 不再用会自动消失的 toast 承载「需要人处理」的失败。
  const showFollowError = (hit) => {
    errorBox.replaceChildren();
    const text = doc.createElement('span');
    text.className = 'cd-error-text';
    text.textContent = t('Aircraft not selectable');
    const retry = doc.createElement('button');
    retry.type = 'button';
    retry.className = 'cd-retry';
    retry.textContent = t('Retry');
    retry.addEventListener('click', () => followHit(hit));
    errorBox.append(text, retry);
    errorBox.hidden = false;
    status.textContent = t('Aircraft not selectable');
    retry.focus();
  };

  const followHit = (hit) => {
    const ok = flights.trackById?.(hit.icao24, { origin: 'user' });
    if (!ok) {
      showFollowError(hit);
      return;
    }
    rememberRecent(hit);
    notify(t('Following {id}', { id: hit.callsign || hit.icao24 }));
    input.value = '';
    candidates = [];
    clearActive();
    closeSearch();
    status.textContent = '';
    input.blur();
  };

  const onInput = () => renderResults();
  const onKeyDown = (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!candidates.length) return;
      e.preventDefault();
      setActive(activeIndex + (e.key === 'ArrowDown' ? 1 : -1));
      return;
    }
    if (e.key === 'Enter') {
      // 高亮优先；只有一个候选时回车直接跟随（与旧行为一致）。
      const hit =
        activeIndex >= 0
          ? candidates[activeIndex]
          : candidates.length === 1
            ? candidates[0]
            : null;
      if (hit) {
        e.preventDefault();
        followHit(hit);
      }
      return;
    }
    if (e.key === 'Escape') {
      // R1：Esc 只关闭搜索。消费掉这次按键（preventDefault 让全局航班监听，
      // 即 tracking 的 _onKeyDown，跳过；不要 stopPropagation——009 的 Esc 栈
      // 之后会统一接管这里）。
      // 009：若搜索不是最上层（例如设置面板开着），这次 Esc 不归它。
      if (!isTopmostOverlay(SEARCH_OVERLAY_ID)) return;
      e.preventDefault();
      closeSearch({ restoreFocus: true });
    }
  };
  const onSearchBtn = () => {
    clearHoverTimer();
    if (!results.hidden) {
      closeSearch({ restoreFocus: true });
      return;
    }
    peek = '';
    openSearch();
  };
  const onDocKeyDown = (event) => {
    if (event.key !== 'Escape' || results.hidden) return;
    if (!isTopmostOverlay(SEARCH_OVERLAY_ID)) return;
    event.preventDefault();
    closeSearch({ restoreFocus: true });
  };
  const onDocPointerDown = (event) => {
    if (!searchWrap.classList.contains('is-open')) return;
    const target = event.target;
    if (searchWrap.contains(target) || searchBtn.contains(target)) return;
    closeSearch();
  };
  const onDockOverlayOpen = (event) => {
    const id = event.detail?.id;
    if (id !== SEARCH_OVERLAY_ID && searchWrap.classList.contains('is-open'))
      closeSearch();
    if (id !== WORKBENCH_OVERLAY_ID && workbench?.isOpen())
      closeWorkbench({ restoreFocus: false });
    if (id !== REPLAY_OVERLAY_ID && replayPanel?.isOpen())
      closeReplayPanel({ restoreFocus: false });
  };

  for (const b of scopeButtons.values()) {
    b.addEventListener('click', () => {
      setScope(b.dataset.scope);
      updateScopeCounts();
      renderMode();
    });
    b.addEventListener('keydown', (event) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key))
        return;
      const ids = [...scopeButtons.keys()];
      let i = ids.indexOf(scope);
      if (event.key === 'ArrowLeft') i = (i - 1 + ids.length) % ids.length;
      if (event.key === 'ArrowRight') i = (i + 1) % ids.length;
      if (event.key === 'Home') i = 0;
      if (event.key === 'End') i = ids.length - 1;
      event.preventDefault();
      setScope(ids[i], { focus: true });
      renderMode();
    });
  }
  for (const b of filterButtons.values()) {
    b.addEventListener('click', () => {
      setFilter(b.dataset.filter);
      renderMode();
    });
  }
  clearSaved.addEventListener('click', () => {
    if (scope === 'favorites') {
      favoriteRows = [];
      favoriteIds.clear();
      writeSaved(FAVORITES_KEY, []);
    } else {
      recentRows = [];
      writeSaved(RECENT_KEY, []);
    }
    updateScopeCounts();
    renderMode();
  });
  input.addEventListener('input', onInput);
  input.addEventListener('keydown', onKeyDown);
  searchBtn.addEventListener('click', onSearchBtn);
  doc.addEventListener('keydown', onDocKeyDown);
  doc.addEventListener('pointerdown', onDocPointerDown);

  /* ── 工作台（面板二级层）──────────────────────────────────── */
  const workbench = createWorkbench({
    doc,
    flights,
    t,
    onClose: () => closeWorkbench({ restoreFocus: true }),
  });
  root.appendChild(workbench.element);
  panelsBtn.setAttribute('aria-expanded', 'false');
  let workbenchOpen = false;
  function openWorkbench({ focus = true } = {}) {
    closeSearch();
    closeReplayPanel({ restoreFocus: false });
    workbench.open({ focus });
    workbenchOpen = true;
    panelsBtn.classList.add('is-active');
    panelsBtn.setAttribute('aria-expanded', 'true');
    markOverlayOpened(WORKBENCH_OVERLAY_ID);
    dispatchOpen(WORKBENCH_OVERLAY_ID);
  }
  function closeWorkbench({ restoreFocus = false } = {}) {
    if (!workbenchOpen && !workbench.isOpen()) return;
    workbench.close();
    workbenchOpen = false;
    panelsBtn.classList.remove('is-active');
    panelsBtn.setAttribute('aria-expanded', 'false');
    markOverlayClosed(WORKBENCH_OVERLAY_ID);
    if (peek === 'panels') {
      peek = '';
      clearPeekTimer();
    }
    if (restoreFocus) panelsBtn.focus?.();
  }
  const onPanels = () => {
    clearHoverTimer();
    if (workbench.isOpen()) {
      closeWorkbench({ restoreFocus: true });
      return;
    }
    peek = '';
    openWorkbench();
  };
  panelsBtn.addEventListener('click', onPanels);

  /* ── 航迹时间轴（回放二级层）───────────────────────────────── */
  const replayPanel = createReplayPanel({
    doc,
    viewer,
    flights,
    history,
    getTrackedId,
    t,
    onClose: () => closeReplayPanel({ restoreFocus: true }),
  });
  root.appendChild(replayPanel.element);
  replayBtn.setAttribute('aria-pressed', 'false');

  let replayBusyTimer = 0;
  function setReplayBusy(on) {
    if (on) {
      replayBtn.classList.add('is-busy');
      replayBtn.setAttribute('aria-busy', 'true');
      return;
    }
    // 至少转满一圈（640ms）：即时返回也看得见「点到了」，不闪一下就没。
    replayBusyTimer = setTimeout(() => {
      replayBtn.classList.remove('is-busy');
      replayBtn.removeAttribute('aria-busy');
    }, 640);
  }

  function openReplayPanel(
    target = null,
    hours = 24,
    { preview = false } = {},
  ) {
    closeSearch();
    closeWorkbench({ restoreFocus: false });
    if (target) replayPanel.openWithTarget(target, hours);
    else replayPanel.open({ preview });
    replayBtn.classList.add('is-active');
    replayBtn.setAttribute('aria-expanded', 'true');
    replayBtn.setAttribute('aria-pressed', 'true');
    replayBtn.setAttribute('aria-label', t('Close replay'));
    replayTab.icon.textContent = '■';
    markOverlayOpened(REPLAY_OVERLAY_ID);
    dispatchOpen(REPLAY_OVERLAY_ID);
    hideReplayNote();
  }
  function closeReplayPanel({ restoreFocus = false } = {}) {
    if (!replayPanel.isOpen()) return;
    replayPanel.close();
    replayBtn.classList.remove('is-active');
    replayBtn.setAttribute('aria-expanded', 'false');
    replayBtn.setAttribute('aria-pressed', 'false');
    replayBtn.setAttribute('aria-label', t('Track replay'));
    replayTab.icon.textContent = '▶';
    markOverlayClosed(REPLAY_OVERLAY_ID);
    if (peek === 'replay') {
      peek = '';
      clearPeekTimer();
    }
    if (restoreFocus) replayBtn.focus?.();
  }
  const onReplay = () => {
    clearHoverTimer();
    if (replayPanel.isOpen()) {
      closeReplayPanel({ restoreFocus: true });
      return;
    }
    peek = '';
    // 017：先原地转至少一圈；加载/选择由面板接管，不阻塞底栏。
    setReplayBusy(true);
    setTimeout(() => setReplayBusy(false), 0);
    openReplayPanel();
  };
  replayBtn.addEventListener('click', onReplay);

  /* ── Tab 悬停预览：进入 Tab 摊开对应面板，离开「Tab + 面板」260ms 后收起 ──
     点击 Tab 或点面板内部即钉住（peek 清空），之后按原逻辑只有再次点击/
     Esc/点外部才关闭。触屏没有 hover，pointerType!=='mouse' 直接跳过。 */
  const peekRegions = () => [
    searchBtn,
    searchWrap,
    panelsBtn,
    workbench.element,
    replayBtn,
    replayPanel.element,
  ];
  const inPeekRegion = (node) =>
    Boolean(node) && peekRegions().some((el) => el?.contains?.(node));
  const tabPeekMap = new Map([
    [searchBtn, 'search'],
    [panelsBtn, 'panels'],
    [replayBtn, 'replay'],
  ]);
  const isPeekOpen = (id) =>
    id === 'search'
      ? searchWrap.classList.contains('is-open')
      : id === 'panels'
        ? workbench.isOpen()
        : replayPanel.isOpen();
  const openPeek = (id) => {
    if (id === 'search') openSearch({ focus: false });
    else if (id === 'panels') openWorkbench({ focus: false });
    else openReplayPanel(null, 24, { preview: true });
    peek = id;
  };
  const closePeek = () => {
    if (!peek) return;
    const id = peek;
    peek = '';
    if (id === 'search') closeSearch();
    else if (id === 'panels') closeWorkbench();
    else closeReplayPanel();
  };
  const onPeekOver = (event) => {
    if (event.pointerType && event.pointerType !== 'mouse') return;
    if (!inPeekRegion(event.target)) return;
    clearPeekTimer();
    const id = tabPeekMap.get(event.target.closest?.('.dock-tab'));
    if (!id || isPeekOpen(id)) {
      clearHoverTimer();
      return;
    }
    // 悬停驻留 140ms 才摊开：快速点击（pointerover→click 只有十几毫秒）
    // 不会被悬停抢先展开，点击仍是干净的开关语义。
    clearHoverTimer();
    hoverTimer = setTimeout(() => {
      hoverTimer = 0;
      if (!isPeekOpen(id)) openPeek(id);
    }, PEEK_OPEN_MS);
  };
  const onPeekOut = (event) => {
    if (event.pointerType && event.pointerType !== 'mouse') return;
    if (!inPeekRegion(event.target)) return;
    if (inPeekRegion(event.relatedTarget)) return;
    clearHoverTimer();
    if (!peek) return;
    clearPeekTimer();
    peekTimer = setTimeout(() => {
      peekTimer = 0;
      closePeek();
    }, PEEK_CLOSE_MS);
  };
  const onPeekDown = (event) => {
    // 任何点击都取消“悬停待展开”，避免刚点完又自己弹出来。
    clearHoverTimer();
    if (!peek) return;
    const el =
      peek === 'search'
        ? searchWrap
        : peek === 'panels'
          ? workbench.element
          : replayPanel.element;
    if (!el?.contains(event.target)) return;
    peek = '';
    clearPeekTimer();
  };
  doc.addEventListener('pointerover', onPeekOver);
  doc.addEventListener('pointerout', onPeekOut);
  doc.addEventListener('pointerdown', onPeekDown);

  /* ── 回放深链：?replay=<icao24>&hours=24（默认不触发，只有参数存在）── */
  const deep = new URLSearchParams(globalThis.location?.search || '');
  const deepReplay = (deep.get('replay') || '').trim().toLowerCase();
  let deepTimer = 0;
  if (/^[0-9a-f]{6}$/.test(deepReplay)) {
    deepTimer = globalThis.setTimeout(() => {
      const hours = Number(deep.get('hours'));
      if (!getTrackedId?.())
        flights?.trackById?.(deepReplay, { origin: 'programmatic' });
      openReplayPanel(deepReplay, HOURS.includes(hours) ? hours : 24);
    }, 2400);
  }

  /* ── 其余浮层关闭（点击外部 / Esc）───────────────────────────── */
  const onDocPointer = (event) => {
    if (workbench.isOpen()) {
      if (
        !workbench.element.contains(event.target) &&
        !panelsBtn.contains(event.target)
      )
        closeWorkbench();
    }
    if (replayPanel.isOpen()) {
      if (
        !replayPanel.element.contains(event.target) &&
        !replayBtn.contains(event.target)
      )
        closeReplayPanel();
    }
  };
  const onDocEscape = (event) => {
    if (event.key !== 'Escape') return;
    if (workbench.isOpen() && isTopmostOverlay(WORKBENCH_OVERLAY_ID)) {
      event.preventDefault();
      closeWorkbench({ restoreFocus: true });
      return;
    }
    if (replayPanel.isOpen() && isTopmostOverlay(REPLAY_OVERLAY_ID)) {
      event.preventDefault();
      closeReplayPanel({ restoreFocus: true });
    }
  };
  doc.addEventListener('pointerdown', onDocPointer);
  doc.addEventListener('keydown', onDocEscape);
  doc.addEventListener(DOCK_OVERLAY_OPEN_EVENT, onDockOverlayOpen);

  return {
    element: root,
    tabsHost,
    /** 外部（详情卡）打开指定 ICAO 的回放；复用现有面板与 Esc 归属。 */
    openReplay(target = null, hours = 24) {
      openReplayPanel(target, hours);
    },
    refresh() {
      input.placeholder = t('Search callsign / registration / ICAO');
      input.setAttribute('aria-label', t('Search aircraft'));
      root.setAttribute('aria-label', t('Command dock'));
      tabsHost.setAttribute('aria-label', t('Command dock'));
      scopesEl.setAttribute('aria-label', t('Search scope'));
      filtersEl.setAttribute('aria-label', t('Flight filters'));
      searchBtn.title = t('Search aircraft');
      panelsBtn.title = t('Panel workbench');
      replayBtn.title = replayPanel.isOpen()
        ? t('Close replay')
        : t('Track replay');
      replayBtn.setAttribute('aria-label', replayBtn.title);
      searchTab.labelEl.textContent = t('Search');
      panelsTab.labelEl.textContent = t('Panels');
      replayTab.labelEl.textContent = t('Replay');
      updateScopeCounts();
      workbench.refresh();
    },
    dispose() {
      if (deepTimer) globalThis.clearTimeout(deepTimer);
      if (replayBusyTimer) globalThis.clearTimeout(replayBusyTimer);
      clearPeekTimer();
      clearHoverTimer();
      peek = '';
      replayPanel.dispose();
      workbench.dispose();
      closeSearch();
      closeWorkbench();
      closeReplayPanel();
      input.removeEventListener('input', onInput);
      input.removeEventListener('keydown', onKeyDown);
      searchBtn.removeEventListener('click', onSearchBtn);
      panelsBtn.removeEventListener('click', onPanels);
      replayBtn.removeEventListener('click', onReplay);
      doc.removeEventListener('keydown', onDocKeyDown);
      doc.removeEventListener('pointerdown', onDocPointerDown);
      doc.removeEventListener('pointerdown', onDocPointer);
      doc.removeEventListener('keydown', onDocEscape);
      doc.removeEventListener(DOCK_OVERLAY_OPEN_EVENT, onDockOverlayOpen);
      doc.removeEventListener('pointerover', onPeekOver);
      doc.removeEventListener('pointerout', onPeekOut);
      doc.removeEventListener('pointerdown', onPeekDown);
      markOverlayClosed(SEARCH_OVERLAY_ID);
      root.remove();
    },
  };
}
