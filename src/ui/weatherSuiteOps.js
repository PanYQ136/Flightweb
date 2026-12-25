/**
 * 天气台图层数据操作：机场索引、天气/台风/风场/航线图层抓取与绘制。
 * 通过构造参数注入面板 DOM 与状态容器，避免反向依赖控制器。
 */
import * as Cesium from 'cesium';
import {
  CACHE_TTL,
  CATEGORY_COLOR,
  DEFAULT_METAR_ICAO,
  OPEN_METEO_PROXY,
  TYPHOON_PROXY_URL,
  categoryOf,
  formatObserved,
  parseStorms,
  projectWind,
  resolveTrackedRoute,
  round,
  text,
  weatherRow,
} from './weatherSuiteModel.js';

export function createWeatherLayerOps({
  viewer,
  flights,
  notify,
  t,
  doc,
  mk,
  select,
  briefing,
  routeBriefing,
  buttons,
  state,
  layers,
  clearGroup,
  emitLayersChanged,
}) {
  let airports = [];
  let airportsLoading = false;
  let airportByIcao = new Map();
  let activeAirport = DEFAULT_METAR_ICAO;
  let loadSeq = 0;
  const CACHE_MAX = 128;
  const cache = new Map();
  let routeToken = 0;

  const findAirport = (code) =>
    airportByIcao.get(
      String(code || '')
        .trim()
        .toUpperCase(),
    ) || null;

  const populateAirports = (list) => {
    airports = list;
    airportByIcao = new Map();
    for (const a of list) {
      if (a.icao) airportByIcao.set(a.icao.toUpperCase(), a);
      if (a.iata) airportByIcao.set(a.iata.toUpperCase(), a);
    }
    select.replaceChildren();
    for (const a of list) {
      const option = doc.createElement('option');
      option.value = a.icao;
      option.textContent = `${a.icao} · ${a.city || a.name}`;
      select.appendChild(option);
    }
    if (!airportByIcao.has(activeAirport)) {
      const option = doc.createElement('option');
      option.value = activeAirport;
      option.textContent = activeAirport;
      select.prepend(option);
    }
    select.value = activeAirport;
  };

  const ensureAirports = async () => {
    if (airports.length || airportsLoading) return airports;
    airportsLoading = true;
    try {
      const mod = await import('../data/weatherAirports.js');
      populateAirports(mod.WEATHER_AIRPORTS || []);
    } catch {
      /* keep the default airport only */
    } finally {
      airportsLoading = false;
    }
    return airports;
  };

  const cameraAirport = () => {
    const carto = viewer?.camera?.positionCartographic;
    if (!carto || !airports.length) return null;
    const lat = Cesium.Math.toDegrees(carto.latitude);
    const lon = Cesium.Math.toDegrees(carto.longitude);
    let best = null;
    let bestDist = Infinity;
    for (const a of airports) {
      const dLat = (a.lat - lat) * 111;
      const dLon = (a.lon - lon) * 111 * Math.cos((lat * Math.PI) / 180);
      const d = Math.sqrt(dLat * dLat + dLon * dLon);
      if (d < bestDist) {
        bestDist = d;
        best = a;
      }
    }
    return best ? { airport: best, distanceKm: bestDist } : null;
  };

  const fetchCached = async (key, url, parser) => {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_TTL) {
      // Refresh LRU position on hit so a frequently used key survives eviction.
      cache.delete(key);
      cache.set(key, hit);
      return hit.value;
    }
    if (hit) cache.delete(key);
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) {
      let code = '';
      try {
        const body = await res.json();
        code = String(body?.errorCode || body?.error || '');
      } catch {
        /* non-JSON error body */
      }
      const err = new Error(`HTTP ${res.status}${code ? ` ${code}` : ''}`);
      err.code =
        res.status === 429
          ? 'rate_limited'
          : res.status === 504 || /timeout/i.test(code)
            ? 'upstream_timeout'
            : 'upstream_error';
      err.status = res.status;
      throw err;
    }
    const value = parser(await res.json());
    if (cache.size >= CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, { at: Date.now(), value });
    return value;
  };

  const fetchWeather = async (icao) => {
    const id = String(icao || '')
      .trim()
      .toUpperCase();
    if (!/^[A-Z0-9]{4}$/.test(id)) throw new Error('invalid icao');
    const [metarRes, tafRes] = await Promise.all([
      fetch(`/api/metar?icao=${encodeURIComponent(id)}`, {
        signal: AbortSignal.timeout(8000),
      }).catch(() => null),
      fetch(`/api/taf?icao=${encodeURIComponent(id)}`, {
        signal: AbortSignal.timeout(8000),
      }).catch(() => null),
    ]);
    const metar = metarRes?.ok ? await metarRes.json() : null;
    const taf = tafRes?.ok ? await tafRes.json() : null;
    return { metar: metar?.metar || null, taf: taf?.taf || null };
  };

  const renderBriefing = (metar, taf, icao) => {
    briefing.replaceChildren();
    for (const e of layers.airport) viewer.entities.remove(e);
    layers.airport = [];
    if (!metar && !taf) {
      briefing.replaceChildren();
      briefing.hidden = true;
      return;
    }
    briefing.hidden = false;
    const head = mk('div', 'ws-brief-head');
    const code = mk('b', 'ws-brief-code', icao);
    const cat = categoryOf(metar);
    if (cat) {
      const badge = mk('span', `ws-cat ws-${cat.toLowerCase()}`, cat);
      head.append(code, badge);
    } else {
      head.appendChild(code);
    }
    if (metar?.raw) {
      const observed = mk(
        'span',
        'ws-observed',
        formatObserved(metar.observedAt),
      );
      observed.title = metar.observedAt || '';
      head.appendChild(observed);
    }
    briefing.appendChild(head);
    if (metar?.raw) briefing.appendChild(mk('p', 'ws-raw', metar.raw));
    if (metar) {
      const grid = mk('div', 'ws-brief-grid');
      grid.append(
        weatherRow(
          t('Wind'),
          `${round(metar.windDirDeg)}° / ${round(metar.windSpeedKt)} kt`,
          doc,
        ),
        weatherRow(t('Visibility'), text(metar.visibilityMi), doc),
        weatherRow(t('Temperature'), `${round(metar.tempC, 1)} °C`, doc),
        weatherRow(t('Dew point'), `${round(metar.dewpointC, 1)} °C`, doc),
        weatherRow(
          t('Clouds'),
          metar.cloudLayers?.length
            ? metar.cloudLayers
                .map((c) => `${text(c.cover)} ${round(c.altitudeFt)} ft`)
                .join(' · ')
            : '—',
          doc,
        ),
      );
      briefing.appendChild(grid);
    }
    if (taf?.raw) {
      const details = doc.createElement('details');
      details.className = 'ws-taf';
      const summary = doc.createElement('summary');
      summary.textContent = t('TAF forecast');
      const pre = mk('pre', 'ws-taf-raw', taf.raw);
      details.append(summary, pre);
      briefing.appendChild(details);
    }
    const airport = findAirport(icao);
    if (airport) {
      const entity = viewer.entities.add({
        id: `ws-airport-${icao}`,
        position: Cesium.Cartesian3.fromDegrees(airport.lon, airport.lat, 0),
        point: {
          pixelSize: 8,
          color: CATEGORY_COLOR[cat] || Cesium.Color.LIGHTGRAY,
          outlineColor: Cesium.Color.BLACK,
          outlineWidth: 2,
        },
        label: {
          text: `${icao} ${cat || ''}`.trim(),
          showBackground: true,
          font: '12px sans-serif',
          fillColor: CATEGORY_COLOR[cat] || Cesium.Color.WHITE,
        },
      });
      layers.airport.push(entity);
    }
  };

  const loadAirportWeather = async ({ silent = false } = {}) => {
    await ensureAirports();
    const icao = String(select.value || activeAirport).toUpperCase();
    activeAirport = icao;
    const seq = ++loadSeq;
    try {
      const result = await fetchWeather(icao);
      if (seq !== loadSeq || icao !== activeAirport) return null;
      renderBriefing(result.metar, result.taf, icao);
      if (!silent)
        notify(
          result.metar
            ? `${icao} ${categoryOf(result.metar) || ''} ${String(result.metar.raw || '').slice(0, 56)}`
            : t('Airport weather unavailable'),
        );
      const b = buttons.get('metar');
      const active = Boolean(result.metar || result.taf);
      if (b) {
        state.metar = active;
        b.setAttribute('aria-pressed', String(state.metar));
      }
      emitLayersChanged();
      return result;
    } catch {
      if (seq !== loadSeq || icao !== activeAirport) return null;
      renderBriefing(null, null, icao);
      if (!silent) notify(t('Airport weather unavailable'));
      return null;
    }
  };

  const addWindField = async () => {
    clearGroup('wind');
    const c = viewer.camera.positionCartographic;
    const lat = Cesium.Math.toDegrees(c.latitude);
    const lon = Cesium.Math.toDegrees(c.longitude);
    const offsets = [
      [0, 0],
      [2, 0],
      [-2, 0],
      [0, 2],
      [0, -2],
    ];
    let drawn = 0;
    await Promise.all(
      offsets.map(async ([dLat, dLon]) => {
        const pLat = Math.max(-80, Math.min(80, lat + dLat));
        const pLon = lon + dLon;
        const url = OPEN_METEO_PROXY.replace('{lat}', pLat.toFixed(3)).replace(
          '{lon}',
          pLon.toFixed(3),
        );
        const key = `wind:${pLat.toFixed(1)},${pLon.toFixed(1)}`;
        let wind;
        try {
          wind = await fetchCached(key, url, projectWind);
        } catch {
          return;
        }
        if (wind.speed == null || wind.dir == null) {
          cache.delete(key);
          return;
        }
        const rad = (wind.dir * Math.PI) / 180;
        const len = Math.max(2000, Math.min(70000, wind.speed * 650));
        const endLat = pLat + (Math.cos(rad) * len) / 111000;
        const endLon =
          pLon +
          (Math.sin(rad) * len) /
            (111000 * Math.max(0.2, Math.cos((pLat * Math.PI) / 180)));
        const line = viewer.entities.add({
          polyline: {
            positions: Cesium.Cartesian3.fromDegreesArray([
              pLon,
              pLat,
              endLon,
              endLat,
            ]),
            width: 3,
            material: Cesium.Color.LIME.withAlpha(0.9),
          },
        });
        const label = viewer.entities.add({
          position: Cesium.Cartesian3.fromDegrees(pLon, pLat, 0),
          label: {
            text: `${Math.round(wind.speed)} km/h · ${Math.round(wind.dir)}°`,
            showBackground: true,
            font: '12px sans-serif',
            fillColor: Cesium.Color.LIME,
          },
        });
        layers.wind.push(line, label);
        drawn += 1;
      }),
    );
    if (!drawn) {
      notify(t('Wind data unavailable'));
      return { ok: false, level: 'error', messageKey: 'Wind data unavailable' };
    }
    notify(t('Wind field: {n} samples', { n: drawn }));
    return { ok: true };
  };

  const addTyphoons = async () => {
    clearGroup('typhoon');
    let storms;
    try {
      storms = await fetchCached('typhoon', TYPHOON_PROXY_URL, parseStorms);
    } catch {
      return {
        ok: false,
        level: 'error',
        messageKey: 'Typhoon data unavailable',
      };
    }
    if (!storms.length) {
      const messageKey =
        'No active storms (NHC); check CMA/JTWC for the western Pacific';
      notify(t(messageKey));
      return { ok: false, level: 'info', messageKey };
    }
    for (const s of storms) {
      layers.typhoon.push(
        viewer.entities.add({
          position: Cesium.Cartesian3.fromDegrees(s.lon, s.lat, 0),
          point: {
            pixelSize: 11,
            color: Cesium.Color.ORANGE,
            outlineColor: Cesium.Color.BLACK,
            outlineWidth: 2,
          },
          label: {
            text: `${s.name} ${s.category}`.trim(),
            showBackground: true,
            font: '13px sans-serif',
            fillColor: Cesium.Color.ORANGE,
          },
        }),
      );
    }
    notify(t('Active storms: {n}', { n: storms.length }));
    return { ok: true };
  };

  const addRouteWeather = async () => {
    const detail = flights?.getTrackedDetail?.();
    const resolved = resolveTrackedRoute(detail);
    if (!resolved.ok) {
      notify(t(resolved.messageKey));
      return resolved;
    }
    const token = ++routeToken;
    const cancelled = () => ({ ok: false, cancelled: true });
    await ensureAirports();
    if (token !== routeToken) return cancelled();
    const rows = [];
    let loaded = 0;
    for (const endpoint of [resolved.origin, resolved.destination]) {
      const indexed = findAirport(endpoint.icao || endpoint.code);
      const station =
        (endpoint.icao && /^[A-Z0-9]{4}$/.test(endpoint.icao)
          ? endpoint.icao
          : null) ||
        (indexed?.icao && /^[A-Z0-9]{4}$/.test(indexed.icao)
          ? indexed.icao
          : null) ||
        (/^[A-Z0-9]{4}$/.test(endpoint.code) ? endpoint.code : null);
      const display =
        endpoint.iata || indexed?.iata || endpoint.code || station || '—';
      const result = station
        ? await fetchWeather(station).catch(() => null)
        : null;
      // The selected flight may change (or tracking may stop) while the
      // weather requests are in flight; never draw a stale route.
      if (token !== routeToken) return cancelled();
      if (result?.metar || result?.taf) loaded += 1;
      const lat = indexed?.lat ?? endpoint.lat;
      const lon = indexed?.lon ?? endpoint.lon;
      if (Number.isFinite(lat) && Number.isFinite(lon)) {
        const cat = categoryOf(result?.metar);
        layers.route.push(
          viewer.entities.add({
            position: Cesium.Cartesian3.fromDegrees(lon, lat, 0),
            point: {
              pixelSize: 7,
              color: CATEGORY_COLOR[cat] || Cesium.Color.LIGHTGRAY,
              outlineColor: Cesium.Color.BLACK,
              outlineWidth: 1,
            },
            label: {
              text: `${display} ${cat || ''}`.trim(),
              showBackground: true,
              font: '12px sans-serif',
            },
          }),
        );
      }
      rows.push({
        code:
          display && station && display !== station
            ? `${display} · ${station}`
            : display || station || endpoint.code,
        metar: result?.metar || null,
      });
    }
    if (token !== routeToken) return cancelled();
    if (!loaded) {
      clearGroup('route');
      routeBriefing.hidden = true;
      notify(t('Route weather unavailable'));
      return {
        ok: false,
        level: 'error',
        messageKey: 'Route weather unavailable',
      };
    }
    routeBriefing.replaceChildren();
    routeBriefing.hidden = false;
    const head = mk('div', 'ws-route-head', t('Route weather'));
    routeBriefing.appendChild(head);
    for (const row of rows) {
      const item = mk('div', 'ws-route-row');
      const code = mk('b', '', row.code);
      const cat = categoryOf(row.metar);
      const badge = mk(
        'span',
        `ws-cat ws-${(cat || 'na').toLowerCase()}`,
        cat || t('No data'),
      );
      const raw = mk('span', 'ws-route-raw', row.metar?.raw || t('No data'));
      item.append(code, badge, raw);
      routeBriefing.appendChild(item);
    }
    notify(t('Route weather loaded'));
    return { ok: true };
  };

  const invalidateRoute = () => {
    routeToken += 1;
  };

  return {
    ensureAirports,
    cameraAirport,
    loadAirportWeather,
    addWindField,
    addTyphoons,
    addRouteWeather,
    invalidateRoute,
  };
}
