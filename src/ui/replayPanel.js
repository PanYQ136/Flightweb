/**
 * 底栏「回放」二级层：航迹时间轴。
 *
 * 复用 historyTrack.series/load（6/24/72h，LRU 缓存），不新增数据源；
 * 时间轴、播放速度、循环、镜头模式、高度/速度曲线和 GPX/CSV 导出都在
 * 本面板内完成。只有用户打开面板时才 load，boot 仍保持零请求。
 */
import * as Cesium from 'cesium';
import { haversineM } from '../layers/flights/historyTrack.js';

const HOUR_OPTIONS = [6, 24, 72];
const SPEED_OPTIONS = [1, 2, 4, 8];

function formatTime(ms) {
  if (!Number.isFinite(ms)) return '—';
  try {
    return new Date(ms).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '—';
  }
}

function formatNumber(value, digits = 0) {
  if (!Number.isFinite(value)) return '—';
  return value.toLocaleString(undefined, {
    maximumFractionDigits: digits,
  });
}

function onlinePathToSeries(body) {
  const path = Array.isArray(body?.path) ? body.path : [];
  const series = path
    .map((row) => {
      if (!Array.isArray(row)) return null;
      const tMs = Number(row[0]) * 1000;
      const lat = Number(row[1]);
      const lon = Number(row[2]);
      if (
        !Number.isFinite(tMs) ||
        !Number.isFinite(lat) ||
        !Number.isFinite(lon)
      )
        return null;
      return {
        tMs,
        lat,
        lon,
        altM: Number(row[3]),
        speedKmh: null,
      };
    })
    .filter(Boolean);
  // OpenSky 的 path 不带速度；用相邻点的球面距离/时间差补出地速，
  // 让高度/速度曲线都有内容，且不引入额外请求。
  for (let i = 1; i < series.length; i++) {
    const a = series[i - 1];
    const b = series[i];
    const dtSec = (b.tMs - a.tMs) / 1000;
    if (dtSec > 0)
      b.speedKmh = (haversineM(a.lat, a.lon, b.lat, b.lon) / dtSec) * 3.6;
  }
  if (series.length > 1 && series[0].speedKmh == null) {
    series[0].speedKmh = series[1].speedKmh;
  }
  return series;
}

async function fetchOnlineTrack(icao24) {
  try {
    const res = await fetch(
      `/api/flights/track?icao24=${encodeURIComponent(icao24)}`,
      {
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!res.ok) return null;
    const series = onlinePathToSeries(await res.json());
    return series.length >= 2 ? series : null;
  } catch {
    return null;
  }
}

function download(name, mime, text, doc = globalThis.document) {
  const blob = new globalThis.Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = doc.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  doc.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1200);
}

function escapeXml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      case "'":
        return '&apos;';
      default:
        return ch;
    }
  });
}

function gpxFor(points, label) {
  const body = points
    .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon))
    .map((p) => {
      const time = Number.isFinite(p.tMs) ? new Date(p.tMs).toISOString() : '';
      const ele = Number.isFinite(p.altM)
        ? `<ele>${Math.round(p.altM)}</ele>`
        : '';
      return `<trkpt lat="${p.lat}" lon="${p.lon}">${ele}${time ? `<time>${time}</time>` : ''}</trkpt>`;
    })
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="flight-web" xmlns="http://www.topografix.com/GPX/1/1"><trk><name>${escapeXml(label)}</name><trkseg>${body}</trkseg></trk></gpx>`;
}

function csvFor(points) {
  const rows = ['time_utc,lat,lon,altitude_m,speed_kmh'];
  for (const p of points) {
    rows.push(
      [
        Number.isFinite(p.tMs) ? new Date(p.tMs).toISOString() : '',
        Number.isFinite(p.lat) ? p.lat : '',
        Number.isFinite(p.lon) ? p.lon : '',
        Number.isFinite(p.altM) ? Math.round(p.altM) : '',
        Number.isFinite(p.speedKmh) ? Math.round(p.speedKmh) : '',
      ].join(','),
    );
  }
  return rows.join('\n');
}

export function createReplayPanel({
  doc = globalThis.document,
  viewer,
  flights,
  history,
  getTrackedId,
  t,
  onClose,
}) {
  const root = doc.createElement('section');
  root.id = 'cd-replay-panel';
  root.className = 'cd-overlay rp-panel';
  root.hidden = true;
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'false');
  root.setAttribute('aria-labelledby', 'rp-title');

  const mk = (tag, className, text) => {
    const el = doc.createElement(tag);
    if (className) el.className = className;
    if (text != null) el.textContent = text;
    return el;
  };

  const header = mk('div', 'cd-overlay-head');
  const title = mk('b', '', t('Track replay'));
  title.id = 'rp-title';
  const status = mk('span', 'rp-head-status', '');
  status.id = 'rp-head-status';
  const close = mk('button', 'cd-overlay-close', '×');
  close.type = 'button';
  close.id = 'rp-close';
  close.setAttribute('aria-label', t('Close'));
  header.append(title, status, close);

  const target = mk('div', 'rp-target');
  const targetName = mk('b', 'rp-target-name', t('No aircraft selected'));
  targetName.id = 'rp-target-name';
  const targetMeta = mk('span', 'rp-target-meta', '');
  targetMeta.id = 'rp-target-meta';
  target.append(targetName, targetMeta);

  const picker = mk('div', 'rp-picker');
  const query = mk('input', 'rp-query', '');
  query.id = 'rp-query';
  query.type = 'search';
  query.autocomplete = 'off';
  query.placeholder = t('Callsign / registration / ICAO');
  query.setAttribute('aria-label', t('Select an aircraft'));
  const pick = mk('button', 'rp-btn rp-pick', t('Select'));
  pick.type = 'button';
  pick.id = 'rp-pick';
  const pickHint = mk('span', 'rp-pick-hint', '');
  picker.append(query, pick, pickHint);

  const hoursRow = mk('div', 'rp-row rp-hours-row');
  const hoursLabel = mk('label', 'rp-label', t('History window'));
  const hoursButtons = mk('div', 'rp-segments');
  const hoursEls = new Map();
  for (const h of HOUR_OPTIONS) {
    const b = mk('button', 'rp-segment', `${h}h`);
    b.type = 'button';
    b.dataset.hours = String(h);
    b.setAttribute('aria-pressed', String(h === 24));
    hoursEls.set(h, b);
    hoursButtons.appendChild(b);
  }
  const reload = mk('button', 'rp-btn rp-reload', t('Reload'));
  reload.type = 'button';
  reload.id = 'rp-reload';
  hoursRow.append(hoursLabel, hoursButtons, reload);

  const error = mk('p', 'rp-error', '');
  error.id = 'rp-error';
  error.setAttribute('role', 'alert');
  error.hidden = true;

  const timelineRow = mk('div', 'rp-timeline-row');
  const timeFrom = mk('span', 'rp-time', '—');
  const slider = doc.createElement('input');
  slider.id = 'rp-timeline';
  slider.type = 'range';
  slider.min = '0';
  slider.max = '0';
  slider.step = '1';
  slider.value = '0';
  slider.className = 'rp-timeline';
  slider.setAttribute('aria-label', t('Replay timeline'));
  const timeTo = mk('span', 'rp-time', '—');
  timelineRow.append(timeFrom, slider, timeTo);

  const stats = mk('div', 'rp-stats');
  stats.id = 'rp-stats';

  const chartWrap = mk('div', 'rp-chart-wrap');
  const chart = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
  chart.id = 'rp-chart';
  chart.setAttribute('viewBox', '0 0 100 46');
  chart.setAttribute('role', 'img');
  chart.setAttribute('aria-label', t('Altitude and speed profile'));
  chartWrap.appendChild(chart);

  const controls = mk('div', 'rp-controls');
  const play = mk('button', 'rp-btn rp-play', t('Play'));
  play.type = 'button';
  play.id = 'rp-play';
  const speedLabel = mk('label', 'rp-label', t('Speed'));
  const speed = doc.createElement('select');
  speed.id = 'rp-speed';
  speed.className = 'rp-select';
  for (const s of SPEED_OPTIONS) {
    const o = doc.createElement('option');
    o.value = String(s);
    o.textContent = `${s}×`;
    o.selected = s === 1;
    speed.appendChild(o);
  }
  const loopLabel = mk('label', 'rp-check-label');
  const loop = doc.createElement('input');
  loop.type = 'checkbox';
  loop.id = 'rp-loop';
  const loopText = mk('span', '', t('Loop'));
  loopLabel.append(loop, loopText);
  const cameraLabel = mk('label', 'rp-label', t('Camera'));
  const camera = doc.createElement('select');
  camera.id = 'rp-camera';
  camera.className = 'rp-select';
  const cameraFollow = doc.createElement('option');
  cameraFollow.value = 'follow';
  cameraFollow.textContent = t('Follow');
  const cameraTop = doc.createElement('option');
  cameraTop.value = 'top';
  cameraTop.textContent = t('Top view');
  camera.append(cameraFollow, cameraTop);
  controls.append(play, speedLabel, speed, loopLabel, cameraLabel, camera);

  const actions = mk('div', 'rp-actions');
  const gpx = mk('button', 'rp-btn', t('Export GPX'));
  gpx.type = 'button';
  gpx.id = 'rp-gpx';
  const csv = mk('button', 'rp-btn', t('Export CSV'));
  csv.type = 'button';
  csv.id = 'rp-csv';
  const share = mk('button', 'rp-btn', t('Copy replay link'));
  share.type = 'button';
  share.id = 'rp-share';
  actions.append(gpx, csv, share);

  const foot = mk(
    'p',
    'rp-foot',
    t(
      'Track data: local history first, online fallback; only loaded points are replayed.',
    ),
  );
  const live = mk('span', 'rp-live', '');
  live.setAttribute('role', 'status');
  live.setAttribute('aria-live', 'polite');

  root.append(
    header,
    target,
    picker,
    hoursRow,
    error,
    timelineRow,
    stats,
    chartWrap,
    controls,
    actions,
    foot,
    live,
  );

  const state = {
    targetId: null,
    targetLabel: '',
    hours: 24,
    points: [],
    index: 0,
    playing: false,
    rafId: 0,
    playStartedAt: 0,
    playStartIndex: 0,
    marker: null,
    cursor: null,
    loadToken: 0,
    disposed: false,
  };

  const setHeadStatus = (text) => {
    status.textContent = text || '';
    live.textContent = text || '';
  };
  const setError = (text) => {
    error.textContent = text || '';
    error.hidden = !text;
  };

  const resolveTarget = (id) => {
    if (!id) return null;
    return (
      flights?.findCandidates?.(id, { limit: 1 })?.[0] ??
      flights?.findByQuery?.(id) ??
      null
    );
  };

  const syncTarget = (hit = null) => {
    const resolved = hit || resolveTarget(state.targetId);
    if (resolved) {
      state.targetLabel =
        resolved.callsign || resolved.registration || resolved.icao24 || '';
      targetName.textContent = state.targetLabel || t('Unknown aircraft');
      const parts = [];
      if (resolved.icao24) parts.push(resolved.icao24.toUpperCase());
      if (resolved.airline) parts.push(resolved.airline);
      if (resolved.typeCode) parts.push(resolved.typeCode);
      targetMeta.textContent = parts.join(' · ');
    } else if (state.targetId) {
      targetName.textContent = state.targetId.toUpperCase();
      targetMeta.textContent = t('Not in the current snapshot');
    } else {
      targetName.textContent = t('No aircraft selected');
      targetMeta.textContent = '';
    }
    pickHint.textContent = state.targetId
      ? ''
      : t('Choose a flight to load its track');
  };

  const setHours = (hours) => {
    state.hours = HOUR_OPTIONS.includes(Number(hours)) ? Number(hours) : 24;
    for (const [h, b] of hoursEls)
      b.setAttribute('aria-pressed', String(h === state.hours));
  };

  const clearMarker = () => {
    if (state.marker && viewer?.entities) viewer.entities.remove(state.marker);
    state.marker = null;
  };

  const showPoint = (index) => {
    if (!state.points.length) return;
    const next = Math.max(
      0,
      Math.min(Number(index) || 0, state.points.length - 1),
    );
    state.index = next;
    slider.value = String(next);
    if (state.cursor) {
      const x = (next / Math.max(1, state.points.length - 1)) * 100;
      state.cursor.setAttribute('x1', String(x));
      state.cursor.setAttribute('x2', String(x));
    }
    const p = state.points[next];
    timeFrom.textContent = formatTime(p.tMs);
    if (viewer?.camera && Number.isFinite(p.lat) && Number.isFinite(p.lon)) {
      const alt = Math.max(1800, Number(p.altM) || 7000);
      const pos = Cesium.Cartesian3.fromDegrees(p.lon, p.lat, alt);
      viewer.camera.setView({
        destination: Cesium.Cartesian3.fromDegrees(
          p.lon,
          p.lat,
          alt + (camera.value === 'top' ? 12000 : 4200),
        ),
        orientation: {
          heading: 0,
          pitch:
            camera.value === 'top'
              ? -Cesium.Math.PI_OVER_TWO
              : -Cesium.Math.PI_OVER_FOUR,
          roll: 0,
        },
      });
      if (!state.marker) {
        state.marker = viewer.entities.add({
          id: 'cd-replay-marker',
          position: pos,
          point: {
            pixelSize: 10,
            color: Cesium.Color.CYAN,
            outlineColor: Cesium.Color.BLACK,
            outlineWidth: 2,
          },
        });
      } else {
        state.marker.position = pos;
      }
    }
  };

  const renderChart = () => {
    chart.replaceChildren();
    state.cursor = null;
    if (!state.points.length) return;
    const width = 100;
    const height = 46;
    const alts = state.points
      .map((p) => (Number.isFinite(p.altM) ? p.altM : null))
      .filter((v) => v != null);
    const speeds = state.points
      .map((p) => (Number.isFinite(p.speedKmh) ? p.speedKmh : null))
      .filter((v) => v != null);
    const altMin = alts.length ? Math.min(...alts) : 0;
    const altMax = alts.length ? Math.max(...alts) : 1;
    const speedMax = speeds.length ? Math.max(...speeds) : 1;
    const xOf = (i) => (i / Math.max(1, state.points.length - 1)) * width;
    const yOfAlt = (v) =>
      height - 4 - ((v - altMin) / Math.max(1, altMax - altMin)) * (height - 8);
    const yOfSpeed = (v) =>
      height - 4 - (v / Math.max(1, speedMax)) * (height - 8);

    const altPts = [];
    const speedPts = [];
    state.points.forEach((p, i) => {
      if (Number.isFinite(p.altM)) altPts.push(`${xOf(i)},${yOfAlt(p.altM)}`);
      if (Number.isFinite(p.speedKmh))
        speedPts.push(`${xOf(i)},${yOfSpeed(p.speedKmh)}`);
    });

    const line = (points, color) => {
      if (!points.length) return;
      const el = doc.createElementNS('http://www.w3.org/2000/svg', 'polyline');
      el.setAttribute('points', points.join(' '));
      el.setAttribute('fill', 'none');
      el.setAttribute('stroke', color);
      el.setAttribute('stroke-width', '1.4');
      el.setAttribute('stroke-linecap', 'round');
      chart.appendChild(el);
    };
    const grid = doc.createElementNS('http://www.w3.org/2000/svg', 'line');
    grid.setAttribute('x1', '0');
    grid.setAttribute('x2', '100');
    grid.setAttribute('y1', '4');
    grid.setAttribute('y2', '4');
    grid.setAttribute('stroke', 'rgba(159,176,191,.28)');
    chart.appendChild(grid);
    line(altPts, '#58a6ff');
    line(speedPts, '#ffb454');
    const cursor = doc.createElementNS('http://www.w3.org/2000/svg', 'line');
    const x = xOf(state.index);
    cursor.setAttribute('x1', String(x));
    cursor.setAttribute('x2', String(x));
    cursor.setAttribute('y1', '0');
    cursor.setAttribute('y2', '46');
    cursor.setAttribute('stroke', 'rgba(234,246,255,.6)');
    chart.appendChild(cursor);
    state.cursor = cursor;
  };

  const renderStats = () => {
    stats.replaceChildren();
    if (!state.points.length) {
      stats.appendChild(mk('span', 'rp-stat', '—'));
      return;
    }
    let distance = 0;
    let maxAlt = -Infinity;
    for (let i = 1; i < state.points.length; i++) {
      const a = state.points[i - 1];
      const b = state.points[i];
      if (
        Number.isFinite(a.lat) &&
        Number.isFinite(a.lon) &&
        Number.isFinite(b.lat) &&
        Number.isFinite(b.lon)
      ) {
        distance += haversineM(a.lat, a.lon, b.lat, b.lon);
      }
    }
    for (const p of state.points)
      if (Number.isFinite(p.altM)) maxAlt = Math.max(maxAlt, p.altM);
    const durationMin =
      state.points.length > 1
        ? Math.max(0, (state.points.at(-1).tMs - state.points[0].tMs) / 60_000)
        : 0;
    const bits = [
      `${formatNumber(state.points.length)} ${t('points')}`,
      `${formatNumber(durationMin)} ${t('min')}`,
      `${formatNumber(distance / 1000, 0)} km`,
      `${formatNumber(maxAlt, 0)} m`,
    ];
    for (const bit of bits) stats.appendChild(mk('span', 'rp-stat', bit));
  };

  const stopPlayback = () => {
    state.playing = false;
    if (state.rafId) cancelAnimationFrame(state.rafId);
    state.rafId = 0;
    play.textContent = t('Play');
    play.classList.remove('is-playing');
    play.setAttribute('aria-pressed', 'false');
  };

  const tick = () => {
    if (!state.playing) return;
    const baseMs = 420;
    const elapsed = Date.now() - state.playStartedAt;
    const step = Math.floor(
      (elapsed / baseMs) * Math.max(1, Number(speed.value) || 1),
    );
    let next = state.playStartIndex + step;
    if (next >= state.points.length) {
      if (loop.checked) {
        state.playStartIndex = 0;
        state.playStartedAt = Date.now();
        next = 0;
      } else {
        showPoint(state.points.length - 1);
        stopPlayback();
        return;
      }
    }
    if (next !== state.index) showPoint(next);
    state.rafId = requestAnimationFrame(tick);
  };

  const startPlayback = () => {
    if (!state.points.length || state.playing) return;
    if (state.index >= state.points.length - 1) state.index = 0;
    state.playStartedAt = Date.now();
    state.playStartIndex = state.index;
    state.playing = true;
    play.textContent = t('Pause');
    play.classList.add('is-playing');
    play.setAttribute('aria-pressed', 'true');
    state.rafId = requestAnimationFrame(tick);
  };

  const togglePlay = () => {
    if (state.playing) stopPlayback();
    else startPlayback();
  };

  const load = async ({ force = false } = {}) => {
    const id = state.targetId;
    if (!id) {
      setError(t('Select an aircraft first'));
      setHeadStatus('');
      return false;
    }
    const token = ++state.loadToken;
    stopPlayback();
    setError('');
    setHeadStatus(t('Loading track…'));
    const h = state.hours;
    let source = 'local';
    let series = force ? null : history.series?.(id, h);
    if (!series) {
      let result;
      try {
        result = await history.load?.(id, h);
      } catch {
        result = null;
      }
      if (state.disposed || token !== state.loadToken) return false;
      if (result?.ok) {
        series = history.series?.(id, h);
      } else {
        // 本地历史库为空或过期时，回退到在线只读航迹（/api/flights/track）；
        // 只对当前快照里仍可查到的航班有效，归档航班仍以本地库为准。
        series = await fetchOnlineTrack(id);
        if (state.disposed || token !== state.loadToken) return false;
        if (!series) {
          setError(
            result?.reason === 'empty'
              ? t('No track history for this aircraft')
              : t('History unavailable'),
          );
          setHeadStatus('');
          return false;
        }
        source = 'online';
      }
    }
    const points = Array.isArray(series) ? series : series?.altPoints || [];
    const geo = points.filter(
      (p) => Number.isFinite(p.lat) && Number.isFinite(p.lon),
    );
    if (geo.length < 2) {
      setError(t('History unavailable'));
      setHeadStatus('');
      return false;
    }
    state.points = geo;
    state.index = 0;
    slider.max = String(geo.length - 1);
    slider.value = '0';
    timeTo.textContent = formatTime(geo.at(-1).tMs);
    renderStats();
    renderChart();
    showPoint(0);
    setHeadStatus(
      `${geo.length} ${t('points')} · ${h}h${source === 'online' ? ` · ${t('Online')}` : ''}`,
    );
    setError('');
    return true;
  };

  const chooseTarget = () => {
    const q = query.value.trim();
    if (!q) {
      setError(t('Enter a callsign or ICAO'));
      return;
    }
    const hits = flights?.findCandidates?.(q, { limit: 6 }) ?? [];
    const hit = hits[0] || flights?.findByQuery?.(q) || null;
    if (!hit?.icao24) {
      // 当前快照里没有这架飞机时，允许直接输入 6 位 ICAO24 打开本地历史库，
      // 这样已经落地的航班也能回放；不再要求它必须仍在实时列表里。
      if (/^[0-9a-f]{6}$/i.test(q)) {
        state.targetId = q.toLowerCase();
        query.value = '';
        syncTarget(null);
        pickHint.textContent = '';
        setError('');
        void load();
        return;
      }
      setError(t('No aircraft matched'));
      return;
    }
    const ok = flights?.trackById?.(hit.icao24, { origin: 'user' });
    if (!ok) {
      setError(t('Aircraft not selectable'));
      return;
    }
    state.targetId = String(hit.icao24).toLowerCase();
    query.value = '';
    syncTarget(hit);
    pickHint.textContent = '';
    setError('');
    void load();
  };

  const onHours = (event) => {
    const h = event.currentTarget?.dataset?.hours;
    if (!h) return;
    setHours(h);
    void load();
  };
  // 具名回调：dispose 必须移除与绑定同一个引用，匿名箭头函数永远删不掉，
  // 面板销毁后点 reload 仍会发请求。
  const onReload = () => void load({ force: true });
  const onCloseClick = () => onClose?.({ restoreFocus: true });
  for (const b of hoursEls.values()) b.addEventListener('click', onHours);
  reload.addEventListener('click', onReload);
  pick.addEventListener('click', chooseTarget);
  query.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    chooseTarget();
  });
  play.addEventListener('click', togglePlay);
  slider.addEventListener('input', () => {
    stopPlayback();
    showPoint(Number(slider.value));
    renderChart();
  });
  camera.addEventListener('change', () => {
    if (state.points.length) showPoint(state.index);
  });
  speed.addEventListener('change', () => {
    if (state.playing) {
      stopPlayback();
      startPlayback();
    }
  });
  close.addEventListener('click', onCloseClick);

  gpx.addEventListener('click', () => {
    if (!state.points.length) return;
    download(
      `flight-${state.targetId || 'track'}-${state.hours}h.gpx`,
      'application/gpx+xml',
      gpxFor(state.points, state.targetLabel || state.targetId || 'flight'),
      doc,
    );
  });
  csv.addEventListener('click', () => {
    if (!state.points.length) return;
    download(
      `flight-${state.targetId || 'track'}-${state.hours}h.csv`,
      'text/csv;charset=utf-8',
      csvFor(state.points),
      doc,
    );
  });
  share.addEventListener('click', async () => {
    if (!state.targetId) return;
    try {
      const url = new URL(globalThis.location?.href || 'http://localhost/');
      url.searchParams.set('replay', state.targetId);
      url.searchParams.set('hours', String(state.hours));
      await globalThis.navigator?.clipboard?.writeText(url.toString());
      setHeadStatus(t('Replay link copied'));
    } catch {
      setHeadStatus(t('Copy failed'));
    }
  });

  return {
    element: root,
    isOpen: () => !root.hidden,
    /**
     * preview：悬停预览只摊开面板骨架，不抢焦点、不发起航迹请求；
     * 用户点击钉住时再用 open() 补一次真实加载。
     */
    open({ preview = false } = {}) {
      root.hidden = false;
      setError('');
      const tracked = getTrackedId?.();
      if (tracked) {
        if (!state.targetId || String(tracked).toLowerCase() !== state.targetId)
          state.targetId = String(tracked).toLowerCase();
      }
      syncTarget();
      if (preview) {
        if (!state.targetId) setHeadStatus(t('Select an aircraft'));
        return state.targetId;
      }
      close.focus?.();
      if (state.targetId) void load();
      else setHeadStatus(t('Select an aircraft'));
      return state.targetId;
    },
    openWithTarget(id, hours = 24) {
      root.hidden = false;
      const next = String(id || '')
        .trim()
        .toLowerCase();
      if (!/^[0-9a-f]{6}$/.test(next)) {
        state.targetId = null;
        syncTarget();
        setError(t('Invalid ICAO'));
        return false;
      }
      const alreadyTracked = getTrackedId?.();
      if (!alreadyTracked) flights?.trackById?.(next, { origin: 'user' });
      state.targetId = next;
      setHours(hours);
      syncTarget();
      close.focus?.();
      void load();
      return true;
    },
    close({ restoreFocus = false } = {}) {
      stopPlayback();
      clearMarker();
      root.hidden = true;
      if (restoreFocus) doc.getElementById('cd-btn-replay')?.focus?.();
    },
    setHours,
    dispose() {
      state.disposed = true;
      stopPlayback();
      clearMarker();
      for (const b of hoursEls.values())
        b.removeEventListener('click', onHours);
      reload.removeEventListener('click', onReload);
      pick.removeEventListener('click', chooseTarget);
      play.removeEventListener('click', togglePlay);
      close.removeEventListener('click', onCloseClick);
      root.remove();
    },
  };
}
