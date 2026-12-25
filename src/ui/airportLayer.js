/**
 * 机场图层 + 机场搜索（默认关闭，首次打开才加载轻量索引）。
 *
 * 数据：src/data/generated/airportIndex.json（OurAirports，公共领域；
 * 只含 scheduled large/medium 机场）。
 * 渲染：PointPrimitiveCollection，大机场常显、中型机场随相机拉近显隐；
 * 每帧按相机位置做一次地平线判断，只显示朝向相机的半球，背面点不绘制。
 * 点击点只负责选中/飞行，详情卡仍由 airportDetail 负责。
 *
 * 启动零请求：模块只建 DOM，不 import 索引；用户首次点“机场图层”才加载。
 */
import * as Cesium from 'cesium';
import {
  registerPickOwner,
  unregisterPickOwner,
} from '../view/pickRegistry.js';
import {
  AIRPORT_FAVORITES_KEY,
  AIRPORT_FAVORITES_MAX,
  AIRPORT_NEARBY_LIMIT,
  AIRPORT_NEARBY_RADIUS_KM,
  AIRPORT_RECENT_KEY,
  AIRPORT_RECENT_MAX,
  nearbyAirports,
  readAirportSaved,
  toSavedAirport,
  writeAirportSaved,
} from './airportSearchStorage.js';

const AIRPORT_PREFIX = 'airport:';
const SEARCH_LIMIT = 12;
const SEARCH_SCOPES = ['search', 'recent', 'favorites', 'nearby'];

function normalizeQuery(value) {
  return String(value || '')
    .trim()
    .toLowerCase();
}

function typeLabel(type) {
  return type === 'large_airport' ? 'L' : 'M';
}

/**
 * 机场搜索匹配；纯函数便于单测。
 * @param {Array<object>} airports
 * @param {string} query
 * @param {number} limit
 * @returns {Array<object>}
 */
export function searchAirports(airports, query, limit = SEARCH_LIMIT) {
  const q = normalizeQuery(query);
  if (!q) return [];
  const scored = [];
  for (const airport of airports || []) {
    const icao = String(airport.icao || '').toLowerCase();
    const iata = String(airport.iata || '').toLowerCase();
    const name = String(airport.name || '').toLowerCase();
    const city = String(airport.municipality || '').toLowerCase();
    let score = -1;
    if (icao === q || iata === q) score = 0;
    else if (icao.startsWith(q) || iata.startsWith(q)) score = 1;
    else if (name.startsWith(q)) score = 2;
    else if (name.includes(q) || city.includes(q)) score = 3;
    if (score >= 0) scored.push({ airport, score });
  }
  scored.sort(
    (a, b) =>
      a.score - b.score ||
      (a.airport.type === 'large_airport' ? 0 : 1) -
        (b.airport.type === 'large_airport' ? 0 : 1) ||
      String(a.airport.icao).localeCompare(String(b.airport.icao)),
  );
  return scored.slice(0, limit).map((item) => item.airport);
}

/**
 * 紧凑数组索引 → 可查询对象。字段顺序由生成器固定，避免 6,000+ 条重复键名。
 * @param {{fields?:string[],types?:string[],airports?:Array<Array<unknown>>}} data
 * @returns {Array<object>}
 */
export function decodeAirportIndex(data) {
  const fields = Array.isArray(data?.fields)
    ? data.fields
    : ['icao', 'iata', 'name', 'municipality', 'country', 'type', 'lat', 'lon'];
  const types = Array.isArray(data?.types)
    ? data.types
    : ['large_airport', 'medium_airport'];
  const seen = new Set();
  return (Array.isArray(data?.airports) ? data.airports : [])
    .map((row) => {
      if (!Array.isArray(row)) return null;
      const airport = {};
      fields.forEach((field, index) => {
        airport[field] = row[index] ?? null;
      });
      airport.type = types[Number(airport.type)] || types[0];
      if (
        !airport.icao ||
        !Number.isFinite(airport.lat) ||
        !Number.isFinite(airport.lon) ||
        seen.has(airport.icao)
      ) {
        return null;
      }
      seen.add(airport.icao);
      return airport;
    })
    .filter(Boolean);
}

/**
 * 相机与机场点的地平线判断：机场点是否在朝向相机的那半边地球。
 *
 * 点 P 在地表、N 为 P 处的地表法线。相机 C 位于 P 的局部切平面上方时
 * (C-P)·N > 0；背面或越过地平线时为负。只做点积，不依赖私有 Cesium API。
 *
 * @param {{x:number,y:number,z:number}} cameraPosition
 * @param {{x:number,y:number,z:number}} pointPosition
 * @param {{x:number,y:number,z:number}} surfaceNormal
 * @returns {boolean}
 */
export function isAirportPointVisibleFromCamera(
  cameraPosition,
  pointPosition,
  surfaceNormal,
) {
  if (!cameraPosition || !pointPosition || !surfaceNormal) return true;
  const dx = cameraPosition.x - pointPosition.x;
  const dy = cameraPosition.y - pointPosition.y;
  const dz = cameraPosition.z - pointPosition.z;
  return dx * surfaceNormal.x + dy * surfaceNormal.y + dz * surfaceNormal.z > 0;
}

export function createAirportLayer({
  viewer,
  host,
  t,
  onSelect = null,
  onStateChange = null,
  doc = globalThis.document,
}) {
  if (!viewer?.scene || !host?.appendChild) {
    return {
      element: null,
      toggle() {},
      enable() {},
      disable() {},
      dispose() {},
    };
  }

  const root = doc.createElement('div');
  root.id = 'airport-search';
  root.hidden = true;
  root.setAttribute('role', 'search');
  root.setAttribute('aria-label', t('Airport search'));

  const head = doc.createElement('div');
  head.className = 'as-head';
  const title = doc.createElement('strong');
  title.textContent = t('Airports');
  const count = doc.createElement('span');
  count.className = 'as-count';
  const close = doc.createElement('button');
  close.type = 'button';
  close.className = 'as-close';
  close.textContent = '×';
  close.setAttribute('aria-label', t('Close'));
  head.append(title, count, close);

  const input = doc.createElement('input');
  input.id = 'airport-search-input';
  input.type = 'search';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.placeholder = t('Search airport ICAO / IATA / name');
  input.setAttribute('aria-label', t('Search airport'));
  input.disabled = true;

  const scopesEl = doc.createElement('div');
  scopesEl.className = 'as-scopes';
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
    b.className = 'as-scope';
    b.id = `as-scope-${key}`;
    b.dataset.scope = key;
    b.textContent = t(label);
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(key === 'search'));
    b.tabIndex = key === 'search' ? 0 : -1;
    scopeButtons.set(key, b);
    scopesEl.appendChild(b);
  }

  const meta = doc.createElement('div');
  meta.className = 'as-meta';
  const hint = doc.createElement('span');
  hint.className = 'as-hint';
  hint.textContent = t('Loading airport index…');
  const clearSaved = doc.createElement('button');
  clearSaved.type = 'button';
  clearSaved.className = 'as-clear-saved';
  clearSaved.textContent = t('Clear');
  clearSaved.hidden = true;
  meta.append(hint, clearSaved);

  const results = doc.createElement('div');
  results.className = 'as-results';
  results.hidden = true;
  results.setAttribute('role', 'listbox');
  results.setAttribute('aria-label', t('Airport results'));

  root.append(head, input, scopesEl, meta, results);
  host.appendChild(root);

  let active = false;
  let loaded = false;
  let loading = null;
  let airports = [];
  let byIcao = new Map();
  let collection = null;
  let clickHandler = null;
  let visibilityUpdater = null;
  let lastCameraPosition = null;
  let selectedIcao = null;
  let selectedPoint = null;
  let scope = 'search';
  let recentRows = readAirportSaved(AIRPORT_RECENT_KEY, AIRPORT_RECENT_MAX);
  let favoriteRows = readAirportSaved(
    AIRPORT_FAVORITES_KEY,
    AIRPORT_FAVORITES_MAX,
  );

  const notifyState = () => {
    try {
      onStateChange?.(active);
    } catch {
      /* UI callback is optional */
    }
  };

  function hasFavorite(icao) {
    return favoriteRows.some((row) => row.icao === icao);
  }

  function updateScopeCounts() {
    const counts = {
      search: '',
      recent: recentRows.length ? ` ${recentRows.length}` : '',
      favorites: favoriteRows.length ? ` ${favoriteRows.length}` : '',
      nearby: '',
    };
    for (const [key, label] of scopeDefs) {
      const button = scopeButtons.get(key);
      if (button) button.textContent = `${t(label)}${counts[key]}`;
    }
    clearSaved.textContent =
      scope === 'favorites' ? t('Clear favorites') : t('Clear recent');
  }

  function updateMetaHint() {
    clearSaved.hidden = scope !== 'recent' && scope !== 'favorites';
    if (!loaded) {
      hint.textContent = t('Loading airport index…');
      return;
    }
    if (scope === 'recent' || scope === 'favorites') {
      hint.textContent = t('Saved locally on this device');
      return;
    }
    if (scope === 'nearby') {
      hint.textContent = t('Within {km} km of the camera', {
        km: AIRPORT_NEARBY_RADIUS_KM,
      });
      return;
    }
    hint.textContent = t('Only indexed large and medium airports are searched');
  }

  function setScope(next, { focus = false } = {}) {
    scope = SEARCH_SCOPES.includes(next) ? next : 'search';
    for (const [key, button] of scopeButtons) {
      const on = key === scope;
      button.setAttribute('aria-selected', String(on));
      button.tabIndex = on ? 0 : -1;
      button.classList.toggle('is-active', on);
    }
    updateMetaHint();
    updateScopeCounts();
    renderMode();
    if (focus) scopeButtons.get(scope)?.focus?.();
  }

  function rememberRecent(airport) {
    const entry = toSavedAirport(airport);
    if (!entry) return;
    recentRows = [
      entry,
      ...recentRows.filter((row) => row.icao !== entry.icao),
    ].slice(0, AIRPORT_RECENT_MAX);
    writeAirportSaved(AIRPORT_RECENT_KEY, recentRows, AIRPORT_RECENT_MAX);
    updateScopeCounts();
  }

  function toggleFavorite(airport) {
    const entry = toSavedAirport(airport);
    if (!entry) return;
    if (hasFavorite(entry.icao)) {
      favoriteRows = favoriteRows.filter((row) => row.icao !== entry.icao);
    } else {
      favoriteRows = [
        entry,
        ...favoriteRows.filter((row) => row.icao !== entry.icao),
      ].slice(0, AIRPORT_FAVORITES_MAX);
    }
    writeAirportSaved(
      AIRPORT_FAVORITES_KEY,
      favoriteRows,
      AIRPORT_FAVORITES_MAX,
    );
    updateScopeCounts();
    renderMode();
  }

  function currentMapCenter() {
    const canvas = viewer.scene?.canvas;
    const width = canvas?.clientWidth || canvas?.width || 0;
    const height = canvas?.clientHeight || canvas?.height || 0;
    if (width > 0 && height > 0 && viewer.camera?.pickEllipsoid) {
      const hit = viewer.camera.pickEllipsoid(
        new Cesium.Cartesian2(width / 2, height / 2),
        Cesium.Ellipsoid.WGS84,
      );
      if (hit) {
        const carto = Cesium.Cartographic.fromCartesian(hit);
        if (carto) {
          return {
            lat: Cesium.Math.toDegrees(carto.latitude),
            lon: Cesium.Math.toDegrees(carto.longitude),
          };
        }
      }
    }
    const carto = viewer.camera?.positionCartographic;
    return carto
      ? {
          lat: Cesium.Math.toDegrees(carto.latitude),
          lon: Cesium.Math.toDegrees(carto.longitude),
        }
      : null;
  }

  function renderRows(rows, { emptyMessage, emptyHint = '' } = {}) {
    results.replaceChildren();
    results.hidden = false;
    if (!rows.length) {
      const empty = doc.createElement('div');
      empty.className = 'as-empty';
      const message = doc.createElement('strong');
      message.textContent = emptyMessage || t('No matching airports');
      empty.appendChild(message);
      if (emptyHint) {
        const sub = doc.createElement('span');
        sub.textContent = emptyHint;
        empty.appendChild(sub);
      }
      results.appendChild(empty);
      return;
    }
    for (const airport of rows) {
      const row = doc.createElement('div');
      row.className = 'as-row';
      row.dataset.icao = airport.icao;

      const button = doc.createElement('button');
      button.type = 'button';
      button.className = 'as-result';
      button.dataset.icao = airport.icao;
      button.setAttribute(
        'aria-label',
        `${airport.icao} ${airport.name || airport.icao}`,
      );
      const code = doc.createElement('span');
      code.className = 'as-code';
      code.textContent = airport.icao;
      const name = doc.createElement('span');
      name.className = 'as-name';
      name.textContent = airport.name || airport.icao;
      const metaText = doc.createElement('span');
      metaText.className = 'as-meta-text';
      const details = [];
      if (Number.isFinite(airport.distanceKm)) {
        details.push(t('{km} km away', { km: Math.round(airport.distanceKm) }));
      }
      if (airport.iata) details.push(airport.iata);
      if (airport.municipality) details.push(airport.municipality);
      if (airport.country) details.push(airport.country);
      metaText.textContent = details.join(' · ');
      const badge = doc.createElement('span');
      badge.className = 'as-badge';
      badge.dataset.type = airport.type;
      badge.textContent = typeLabel(airport.type);
      button.append(code, name, metaText, badge);
      button.addEventListener('click', () => {
        selectAirport(airport);
      });

      const star = doc.createElement('button');
      star.type = 'button';
      star.className = 'as-star';
      const favorite = hasFavorite(airport.icao);
      star.classList.toggle('is-active', favorite);
      star.textContent = favorite ? '★' : '☆';
      star.setAttribute('aria-pressed', String(favorite));
      star.setAttribute(
        'aria-label',
        favorite ? t('Remove favorite') : t('Add favorite'),
      );
      star.title = favorite ? t('Remove favorite') : t('Add favorite');
      star.addEventListener('click', () => {
        toggleFavorite(airport);
      });

      row.append(button, star);
      results.appendChild(row);
    }
  }

  function renderSearch() {
    const query = input.value;
    if (!normalizeQuery(query)) {
      renderRows([], {
        emptyMessage: t('Search airport ICAO / IATA / name'),
        emptyHint: t('Only indexed large and medium airports are searched'),
      });
      return;
    }
    renderRows(searchAirports(airports, query), {
      emptyMessage: t('No matching airports'),
      emptyHint: t('Try ICAO, IATA or airport name'),
    });
  }

  function renderSaved(mode) {
    const rows = mode === 'favorites' ? favoriteRows : recentRows;
    renderRows(rows, {
      emptyMessage:
        mode === 'favorites'
          ? t('No favorites yet')
          : t('No recent airports yet'),
      emptyHint:
        mode === 'favorites'
          ? t('Tap ☆ on an airport result to save it')
          : t('Selected airports appear here'),
    });
  }

  function renderNearby() {
    const center = currentMapCenter();
    const hits = nearbyAirports(airports, center, {
      radiusKm: AIRPORT_NEARBY_RADIUS_KM,
      limit: AIRPORT_NEARBY_LIMIT,
    });
    renderRows(hits, {
      emptyMessage: t('No nearby airports'),
      emptyHint: center
        ? t('Move the map closer to an airport')
        : t('Map center unavailable'),
    });
  }

  function renderMode() {
    updateMetaHint();
    updateScopeCounts();
    if (scope === 'recent') renderSaved('recent');
    else if (scope === 'favorites') renderSaved('favorites');
    else if (scope === 'nearby') renderNearby();
    else renderSearch();
  }

  function selectAirport(airport) {
    if (!airport?.icao) return;
    rememberRecent(airport);
    if (scope === 'search') input.value = airport.icao;
    renderMode();
    highlight(airport.icao);
    try {
      onSelect?.(airport);
    } catch {
      /* detail callback is optional */
    }
    // 窄屏上机场卡会占据上半屏，搜索浮层留在原位会互相遮挡；
    // 图层保持启用，再点右侧机场按钮即可重新展开搜索。
    if (globalThis.matchMedia?.('(max-width: 720px)').matches) {
      root.hidden = true;
    }
  }

  function highlight(icao) {
    if (selectedIcao === icao) return;
    if (selectedPoint) {
      selectedPoint.pixelSize = selectedPoint.gevBasePixelSize;
      selectedPoint.color = selectedPoint.gevBaseColor;
    }
    selectedIcao = icao;
    const point = byIcao.get(icao) || null;
    if (!point) {
      selectedPoint = null;
      return;
    }
    selectedPoint = point;
    point.pixelSize = 10;
    point.color = Cesium.Color.fromCssColorString('#ffcf6a');
    viewer.scene.requestRender?.();
  }

  function pickAirport(position) {
    const match = (picked) => {
      const id =
        typeof picked?.id === 'string'
          ? picked.id
          : typeof picked?.primitive?.id === 'string'
            ? picked.primitive.id
            : null;
      return id?.startsWith(AIRPORT_PREFIX) ? id : null;
    };
    const direct = match(viewer.scene.pick(position));
    if (direct) return direct;
    if (!globalThis.matchMedia?.('(pointer: coarse)').matches) return null;
    let hits = [];
    try {
      hits = viewer.scene.drillPick(position, 8, 14, 14) || [];
    } catch {
      hits = [];
    }
    for (const hit of hits) {
      const id = match(hit);
      if (id) return id;
    }
    return null;
  }

  /**
   * 只保留朝向相机的半球。逐点 show 切换，不关闭深度测试：
   * 正面的点仍可压在地形上，背面的点则被地平线判断隐藏。
   */
  function updatePointVisibility({
    force = false,
    requestRender = false,
  } = {}) {
    if (!collection || !viewer.camera?.positionWC) return;
    const camera = viewer.camera.positionWC;
    if (
      !force &&
      lastCameraPosition &&
      Cesium.Cartesian3.equals(camera, lastCameraPosition)
    ) {
      return;
    }
    if (!lastCameraPosition) lastCameraPosition = new Cesium.Cartesian3();
    Cesium.Cartesian3.clone(camera, lastCameraPosition);

    let changed = false;
    for (let i = 0; i < collection.length; i += 1) {
      const point = collection.get(i);
      if (!point?.gevPosition || !point?.gevNormal) continue;
      const visible = isAirportPointVisibleFromCamera(
        camera,
        point.gevPosition,
        point.gevNormal,
      );
      if (point.show !== visible) {
        point.show = visible;
        changed = true;
      }
    }
    if (changed && requestRender) viewer.scene.requestRender?.();
  }

  function installVisibilityUpdater() {
    if (visibilityUpdater || !viewer.scene.preRender?.addEventListener) return;
    visibilityUpdater = () => updatePointVisibility();
    viewer.scene.preRender.addEventListener(visibilityUpdater);
  }

  function removeVisibilityUpdater() {
    if (!visibilityUpdater) return;
    viewer.scene.preRender?.removeEventListener?.(visibilityUpdater);
    visibilityUpdater = null;
    lastCameraPosition = null;
  }

  function buildCollection() {
    if (collection) return;
    collection = new Cesium.PointPrimitiveCollection();
    for (const airport of airports) {
      const large = airport.type === 'large_airport';
      const position = Cesium.Cartesian3.fromDegrees(
        airport.lon,
        airport.lat,
        0,
      );
      const normal = Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(
        position,
        new Cesium.Cartesian3(),
      );
      const point = collection.add({
        id: `${AIRPORT_PREFIX}${airport.icao}`,
        position,
        color: Cesium.Color.fromCssColorString(
          large ? '#8ecbff' : '#a9bac8',
        ).withAlpha(large ? 0.95 : 0.8),
        pixelSize: large ? 6 : 4,
        outlineColor: Cesium.Color.fromCssColorString('#071018').withAlpha(0.9),
        outlineWidth: 1,
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
        distanceDisplayCondition: new Cesium.DistanceDisplayCondition(
          0,
          large ? 30_000_000 : 3_500_000,
        ),
      });
      point.gevBasePixelSize = point.pixelSize;
      point.gevBaseColor = point.color;
      point.gevPosition = position;
      point.gevNormal = normal;
      byIcao.set(airport.icao, point);
    }
    viewer.scene.primitives.add(collection);
    installVisibilityUpdater();
    updatePointVisibility({ force: true, requestRender: true });
  }

  function removeCollection() {
    if (!collection) return;
    removeVisibilityUpdater();
    try {
      viewer.scene.primitives.remove(collection);
    } catch {
      /* viewer may be tearing down */
    }
    collection = null;
    byIcao = new Map();
    selectedPoint = null;
    selectedIcao = null;
  }

  function installClickHandler() {
    if (clickHandler) return;
    clickHandler = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas);
    clickHandler.setInputAction((movement) => {
      if (viewer.__mapMeasurePicking) return;
      if (!active) return;
      const id = pickAirport(movement.position);
      if (!id) return;
      const icao = id.slice(AIRPORT_PREFIX.length);
      const airport = airports.find((item) => item.icao === icao);
      if (!airport) return;
      selectAirport(airport);
    }, Cesium.ScreenSpaceEventType.LEFT_CLICK);
    registerPickOwner('airports', (id) => id.startsWith(AIRPORT_PREFIX));
  }

  function destroyClickHandler() {
    unregisterPickOwner('airports');
    clickHandler?.destroy?.();
    clickHandler = null;
  }

  async function ensureLoaded() {
    if (loaded) return;
    if (loading) return loading;
    loading = import('../data/generated/airportIndex.json')
      .then((module) => {
        const data = module?.default ?? module;
        airports = decodeAirportIndex(data);
        byIcao = new Map();
        loaded = true;
        input.disabled = false;
        count.textContent = String(airports.length);
        renderMode();
        if (active) {
          buildCollection();
          installClickHandler();
          input.focus();
        }
      })
      .catch(() => {
        hint.textContent = t('Airport index unavailable');
        input.disabled = false;
        loaded = true;
        renderMode();
      })
      .finally(() => {
        loading = null;
      });
    return loading;
  }

  function enable() {
    if (active) return true;
    active = true;
    root.hidden = false;
    if (!loaded) {
      input.disabled = true;
      hint.textContent = t('Loading airport index…');
      renderMode();
      void ensureLoaded();
    } else {
      buildCollection();
      installClickHandler();
      input.focus();
      renderMode();
    }
    notifyState();
    return true;
  }

  function disable() {
    if (!active) return false;
    active = false;
    root.hidden = true;
    destroyClickHandler();
    removeCollection();
    notifyState();
    return false;
  }

  function toggle() {
    if (!active) return enable();
    if (root.hidden) {
      root.hidden = false;
      input.focus();
      return true;
    }
    return disable();
  }

  const onInput = () => {
    if (scope !== 'search') setScope('search');
    else renderMode();
  };
  const onClose = () => disable();
  const onClearSaved = () => {
    if (scope === 'favorites') {
      favoriteRows = [];
      writeAirportSaved(AIRPORT_FAVORITES_KEY, [], AIRPORT_FAVORITES_MAX);
    } else {
      recentRows = [];
      writeAirportSaved(AIRPORT_RECENT_KEY, [], AIRPORT_RECENT_MAX);
    }
    renderMode();
  };
  const onScopeKeyDown = (event) => {
    const keys = scopeDefs.map(([key]) => key);
    let index = keys.indexOf(scope);
    if (event.key === 'ArrowLeft')
      index = (index - 1 + keys.length) % keys.length;
    else if (event.key === 'ArrowRight') index = (index + 1) % keys.length;
    else if (event.key === 'Home') index = 0;
    else if (event.key === 'End') index = keys.length - 1;
    else return;
    event.preventDefault();
    setScope(keys[index], { focus: true });
  };

  const onScopeClick = (event) => setScope(event.currentTarget?.dataset?.scope);
  input.addEventListener('input', onInput);
  close.addEventListener('click', onClose);
  clearSaved.addEventListener('click', onClearSaved);
  for (const button of scopeButtons.values()) {
    button.addEventListener('click', onScopeClick);
    button.addEventListener('keydown', onScopeKeyDown);
  }
  updateScopeCounts();

  return {
    element: root,
    toggle,
    enable,
    disable,
    search(query) {
      input.value = query;
      setScope('search');
      return searchAirports(airports, query);
    },
    nearby(radiusKm = AIRPORT_NEARBY_RADIUS_KM, limit = AIRPORT_NEARBY_LIMIT) {
      return nearbyAirports(airports, currentMapCenter(), { radiusKm, limit });
    },
    select(icao) {
      const airport = airports.find(
        (item) => item.icao === String(icao || '').toUpperCase(),
      );
      if (airport) selectAirport(airport);
      return !!airport;
    },
    status: () => ({
      active,
      loaded,
      count: airports.length,
      selected: selectedIcao,
      scope,
      recent: recentRows.length,
      favorites: favoriteRows.length,
    }),
    refresh() {
      root.setAttribute('aria-label', t('Airport search'));
      title.textContent = t('Airports');
      input.placeholder = t('Search airport ICAO / IATA / name');
      input.setAttribute('aria-label', t('Search airport'));
      close.setAttribute('aria-label', t('Close'));
      clearSaved.textContent =
        scope === 'favorites' ? t('Clear favorites') : t('Clear recent');
      updateScopeCounts();
      updateMetaHint();
    },
    dispose() {
      disable();
      input.removeEventListener('input', onInput);
      close.removeEventListener('click', onClose);
      clearSaved.removeEventListener('click', onClearSaved);
      for (const button of scopeButtons.values()) {
        button.removeEventListener('click', onScopeClick);
        button.removeEventListener('keydown', onScopeKeyDown);
      }
      root.remove();
    },
  };
}
