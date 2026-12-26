/**
 * 机场详情卡 HTML 构建器：纯字符串模板，所有外部数据一律经 esc() 转义。
 * 不访问 DOM、不发请求；入口 `airportDetail.js` 保留原导出以兼容单测。
 */
import { esc } from './escape.js';
import { NEARBY_RADIUS_M } from './airportDetailData.js';

/** 机场信息折叠区里的 X-Plane 地面摘要行。 */
export function buildAirportGroundRowHtml(ground, t) {
  if (!ground) return '';
  const summary = [
    ground.runwayIdents.length
      ? `${ground.runwayIdents.join(' · ')}`
      : `${ground.runwayCount} ${t('Runways')}`,
    `${ground.pavementCount} ${t('pavements')}${ground.truncated ? ' (truncated)' : ''}`,
  ].join(' · ');
  return `\n      <div class="ad-row" data-ground-row><i>${esc(t('Airport ground (X-Plane Gateway)'))}</i><b>${esc(summary)}</b></div>`;
}

function boardSourceLabel(source, t) {
  if (source === 'variflight') return t('Variflight airport board');
  if (source === 'opensky') return t('Actual movements · OpenSky · last 24h');
  return t('Source unavailable');
}

function timeHtml(label, value, utc = false) {
  return `<span class="ad-time${value ? '' : ' is-missing'}"><i>${esc(label)}</i><b>${value ? `${esc(value)}${utc ? ' UTC' : ''}` : '—'}</b></span>`;
}

function movementRowHtml(row, t) {
  const times = row.actualOnly
    ? timeHtml(t('Actual'), row.actual)
    : [
        timeHtml(t('Plan'), row.plan),
        timeHtml(t('Est.'), row.estimated),
        timeHtml(t('Actual'), row.actual),
      ].join('');
  const status = row.status
    ? `<span class="ad-move-status">${esc(row.status)}</span>`
    : row.terminal
      ? `<span class="ad-move-status">${esc(row.terminal)}</span>`
      : '';
  return `
    <li class="ad-move">
      <div class="ad-move-main">
        <b>${esc(row.flightNumber || '—')}</b>
        <span>${esc(row.route || '—')}</span>
      </div>
      <div class="ad-move-times">${times}</div>
      ${status}
    </li>`;
}

function movementSection(kind, rows, source, t) {
  const isArrival = kind === 'arrival';
  const title = isArrival ? t('Arrivals') : t('Departures');
  const count = Array.isArray(rows) ? rows.length : 0;
  let content;
  if (rows === null) {
    content = `<div class="ad-board-error">${esc(t('Live board unavailable'))}<small>${esc(t('Showing actual movements only when OpenSky is available'))}</small></div>`;
  } else if (!rows.length) {
    content = `<div class="ad-board-empty">${esc(t('No flights in this window'))}</div>`;
  } else {
    content = `<ul class="ad-move-list">${rows.map((row) => movementRowHtml(row, t)).join('')}</ul>`;
  }
  return `
    <section class="ad-board" data-kind="${kind}" aria-label="${esc(title)}">
      <header><h3>${esc(title)} <span>${count}</span></h3><small>${esc(boardSourceLabel(source, t))}</small></header>
      ${content}
    </section>`;
}

function airportPhotoCredit(photo, t) {
  return [photo?.credit?.author, photo?.credit?.license, t('Wikimedia Commons')]
    .filter(Boolean)
    .join(' · ');
}

function airportPhotoHtml(v, t) {
  const photos = Array.isArray(v.photos) && v.photos.length ? v.photos : [];
  if (!photos.length) {
    return `<div class="ad-photo ad-photo-fallback" role="img" aria-label="${esc(t('Photo unavailable'))}">
        <span>${esc(v.code)}</span><small>${esc(t('Photo unavailable'))}</small>
      </div>`;
  }
  if (photos.length === 1) {
    return `<figure class="ad-photo">
        <img src="${esc(photos[0].src)}" alt="${esc(`${v.code} airport photo`)}" loading="lazy" decoding="async" referrerpolicy="no-referrer">
        <figcaption>${esc(airportPhotoCredit(photos[0], t))}</figcaption>
      </figure>`;
  }
  const slides = photos
    .map(
      (
        photo,
        index,
      ) => `<div class="ad-photo-slide" data-credit="${esc(airportPhotoCredit(photo, t))}">
          <img src="${esc(photo.src)}" alt="${esc(`${v.code} airport photo ${index + 1}`)}" loading="${index === 0 ? 'eager' : 'lazy'}" decoding="async" draggable="false" referrerpolicy="no-referrer">
        </div>`,
    )
    .join('');
  return `<figure class="ad-photo has-gallery">
        <div class="ad-photo-track" tabindex="0" aria-label="${esc(t('Airport photos'))}">${slides}</div>
        <button type="button" class="ad-photo-step ad-photo-prev" aria-label="${esc(t('Previous photo'))}">‹</button>
        <button type="button" class="ad-photo-step ad-photo-next" aria-label="${esc(t('Next photo'))}">›</button>
        <span class="ad-photo-count" aria-live="polite">1 / ${photos.length}</span>
        <figcaption class="ad-photo-credit-line">${esc(airportPhotoCredit(photos[0], t))}</figcaption>
      </figure>`;
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

/**
 * Compact UTC timestamp for the NOTAM list. NMS returns ISO strings in UTC and
 * `PERM` for permanent items; invalid values are shown verbatim rather than
 * silently dropped.
 */
export function formatNotamTime(value, t = (key) => key) {
  if (!value) return '—';
  const raw = String(value).trim();
  if (raw.toUpperCase() === 'PERM') return t('Permanent');
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw;
  const year = String(date.getUTCFullYear()).slice(-2);
  return `${year}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())} ${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}Z`;
}

function notamRowHtml(row, t) {
  const windowText = `${formatNotamTime(row.effectiveStart, t)} → ${formatNotamTime(row.effectiveEnd, t)}`;
  const meta = [
    row.icaoLocation || row.location,
    row.affectedFir,
    row.selectionCode,
  ]
    .filter(Boolean)
    .join(' · ');
  const kind = row.classification
    ? `<span class="ad-notam-kind">${esc(row.classification)}</span>`
    : '';
  return `
    <li class="ad-notam-item">
      <div class="ad-notam-top"><b>${esc(row.number || row.id)}</b>${kind}<span class="ad-notam-window">${esc(windowText)}</span></div>
      <p>${esc(row.text)}</p>
      ${meta ? `<small>${esc(meta)}</small>` : ''}
    </li>`;
}

/** One airport-card NOTAM section; exported so escaping can be unit-tested. */
export function buildNotamSectionHtml(v, t) {
  const status = v.notamStatus || 'loading';
  const count = Number.isFinite(v.notamCount) ? v.notamCount : 0;
  let content;
  if (status === 'loading') {
    content = `<div class="ad-notam-loading"><span class="ad-spinner" aria-hidden="true"></span><span>${esc(t('Loading NOTAMs…'))}</span></div>`;
  } else if (status === 'error' || status === 'unconfigured') {
    content = `<div class="ad-notam-empty is-error">${esc(t('NOTAM source unavailable'))}<small>${esc(t('Source unavailable'))}</small></div>`;
  } else if (!Array.isArray(v.notams) || !v.notams.length) {
    content = `<div class="ad-notam-empty">${esc(t('No current NOTAMs returned'))}</div>`;
  } else {
    const truncated = v.notamTruncated
      ? `<div class="ad-notam-truncated">${esc(t('NOTAM list is limited to the first {count}', { count: v.notams.length }))}</div>`
      : '';
    content = `<ul class="ad-notam-list">${v.notams.map((row) => notamRowHtml(row, t)).join('')}</ul>${truncated}`;
  }
  const headerCount = status === 'ok' ? count : '—';
  return `
    <section class="ad-notam" data-notam-section aria-label="${esc(t('NOTAMs'))}">
      <header class="ad-notam-head">
        <h3>${esc(t('NOTAMs'))} <span>${headerCount}</span></h3>
        <small>${esc(t('FAA NMS NOTAM repository'))}</small>
      </header>
      ${content}
      <footer class="ad-notam-note">${esc(t('NMS return only; not a substitute for an official pre-flight briefing'))}</footer>
    </section>`;
}

/**
 * E-5：面板 body HTML（独立导出便于单测断言转义）。所有外部数据插值
 * 一律 esc()；静态模板结构保留 innerHTML。
 */
export function buildAirportBodyHtml(v, t) {
  const missing = () => '—';
  const freq = v.frequencies.length
    ? v.frequencies
        .map((f) => `${f.type || 'VHF'} ${Number(f.mhz).toFixed(3)}`)
        .join(' · ')
    : '';
  const freqRowHtml = freq
    ? `\n      <div class="ad-row"><i>${esc(t('Airport frequencies (OurAirports)'))}</i><b>${esc(freq)}</b></div>`
    : '';
  const groundRowHtml = buildAirportGroundRowHtml(v.ground, t);
  const metarLine = v.metar?.raw
    ? `${esc(v.metar.raw)}${v.metar.category ? ` · ${esc(v.metar.category)}` : ''}`
    : esc(t('METAR unavailable'));
  const flightsHtml = v.nearby.length
    ? v.nearby
        .map(
          (n) =>
            `<li>${esc(n.callsign || n.id || n.icao24)} · ${Math.round(n.distance / 1000)} km · ${n.altitudeM != null ? `${Math.round(n.altitudeM)} m` : '—'}</li>`,
        )
        .join('')
    : `<li>${esc(t('No aircraft nearby'))}</li>`;
  const photoHtml = airportPhotoHtml(v, t);
  const updated = v.updatedAt
    ? `<span class="ad-updated">${esc(t('Updated'))} ${esc(v.updatedAt)}</span>`
    : '';
  return `
      ${photoHtml}
      <div class="ad-summary">
        <span><b>${v.arrivals === null ? 0 : v.arrivals.length}</b> ${esc(t('Arrivals'))}</span>
        <span><b>${v.departures === null ? 0 : v.departures.length}</b> ${esc(t('Departures'))}</span>
        ${updated}
      </div>
      <div class="ad-board-grid">
        ${movementSection('arrival', v.arrivals, v.arrivalsSource, t)}
        ${movementSection('departure', v.departures, v.departuresSource, t)}
      </div>
      ${buildNotamSectionHtml(v, t)}
      <details class="ad-tech">
        <summary>${esc(t('Airport information'))}</summary>
        <div class="ad-row"><i>${esc(t('Coordinates'))}</i><b>${v.lat != null && v.lon != null ? `${v.lat.toFixed(3)}, ${v.lon.toFixed(3)}` : missing()}</b></div>
        <div class="ad-row"><i>${esc(t('Runways'))}</i><b>${v.runways != null ? esc(v.runways) : missing()}</b></div>
        ${groundRowHtml}
        ${freqRowHtml}
        <div class="ad-row"><i>${esc(t('Airport weather (METAR)'))}</i><b>${metarLine}</b></div>
        <div class="ad-section"><i>${esc(t('Nearby flights (approximate, within {km} km)', { km: NEARBY_RADIUS_M / 1000 }))}</i><ul>${flightsHtml}</ul></div>
        <div class="ad-credit">Ground: X-Plane Scenery Gateway (GPL) · Photo: Wikimedia Commons · 3D scene: BlueMesh (CC BY-NC 4.0) · codexito (CC BY 4.0) · Apokalips123 (CC BY 4.0)</div>
      </details>
    `;
}

/** 首次打开、动态数据尚未返回时的加载占位。 */
export function buildAirportLoadingHtml(t) {
  return `<div class="ad-loading"><span class="ad-spinner" aria-hidden="true"></span><span>${esc(t('Loading airport board…'))}</span></div>`;
}
