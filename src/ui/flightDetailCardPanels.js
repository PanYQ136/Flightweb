import { t } from '../i18n/index.js';
import { formatPredecessorFlight } from './flightRotationFormat.js';

/**
 * Panel painters for the flight detail card's lazy blocks (flight log,
 * Variflight rotation/cabin, profile sparkline). Pure DOM painting over the
 * data-source facade; no state ownership and no reverse import of the card
 * controller.
 */
export function createFlightDetailPanels({
  doc,
  $,
  getLast,
  isExpanded,
  getProfileSeries,
  fmtClock,
  sources,
}) {
  function paintFlightLog(m) {
    const block = $('.fd-block-flightlog');
    if (!block) return;
    const stateEl = $('.fd-flightlog-state');
    const list = $('.fd-flightlog-list');
    if (!stateEl || !list) return;
    if (isExpanded() && block.open && m?.icao24)
      sources.ensureFlightLog(m.icao24);
    const { state, flights } = sources.getFlightLog(m?.icao24);
    block.dataset.state = state;
    list.replaceChildren();
    stateEl.hidden = state === 'done' && flights.length > 0;
    if (state === 'loading') {
      stateEl.textContent = t('Loading historical flights…');
      return;
    }
    if (state === 'failed') {
      stateEl.textContent = t('History source unavailable');
      return;
    }
    if (state === 'empty') {
      stateEl.textContent = t('No historical flights for yesterday');
      return;
    }
    stateEl.textContent = '';
    if (state !== 'done') return;
    for (const flight of flights.slice(0, 6)) {
      const li = doc.createElement('li');
      const callsign = doc.createElement('b');
      callsign.textContent = flight.callsign || flight.icao24 || '—';
      const route = doc.createElement('span');
      route.textContent = `${flight.estDepartureAirport || '—'} → ${flight.estArrivalAirport || '—'}`;
      const time = doc.createElement('span');
      time.className = 'fd-flightlog-time';
      const first = Number(flight.firstSeen);
      const lastSeen = Number(flight.lastSeen);
      time.textContent =
        Number.isFinite(first) && Number.isFinite(lastSeen)
          ? `${fmtClock(first * 1000)}–${fmtClock(lastSeen * 1000)}`
          : '—';
      li.append(callsign, route, time);
      list.appendChild(li);
    }
  }

  function paintRotation(m) {
    const block = $('.fd-block-variflight-ops');
    if (!block) return;
    const stateEl = $('.fd-block-variflight-ops .fd-flightlog-state');
    const list = $('.fd-block-variflight-ops .fd-flightlog-list');
    if (!stateEl || !list) return;
    if (isExpanded() && block.open && m?.icao24)
      sources.ensureVariflight('ops', m);
    const query = m?.icao24 ? sources.flightLookupParams(m).toString() : '';
    const { state, data } = sources.getVariflight('ops', m?.icao24, query);
    list.replaceChildren();
    stateEl.hidden = state === 'done' && data;
    if (state === 'loading') {
      stateEl.textContent = t('Loading…');
      return;
    }
    if (state === 'failed') {
      stateEl.textContent = t('History source unavailable');
      return;
    }
    if (state === 'empty' || !data) {
      stateEl.textContent = t('Source not provided');
      return;
    }
    const rows = [
      [t('Aircraft number'), data.aircraftNumber || '—'],
      [t('Predecessor impact'), data.impact || '—'],
    ];
    for (const [label, value] of rows) {
      const li = doc.createElement('li');
      const labelEl = doc.createElement('b');
      labelEl.textContent = label;
      const valueEl = doc.createElement('span');
      valueEl.textContent = String(value);
      li.append(labelEl, valueEl);
      list.appendChild(li);
    }
    for (const flight of data.predecessorFlights || []) {
      const label = formatPredecessorFlight(flight);
      if (!label) continue;
      const li = doc.createElement('li');
      li.textContent = label;
      list.appendChild(li);
    }
  }

  function paintCabin(m) {
    const block = $('.fd-block-variflight-cabin');
    if (!block) return;
    if (isExpanded() && block.open && m?.icao24)
      sources.ensureVariflight('cabin', m);
    const query = m?.icao24 ? sources.flightLookupParams(m).toString() : '';
    const { state, data } = sources.getVariflight('cabin', m?.icao24, query);
    const stateEl = $('.fd-block-variflight-cabin .fd-flightlog-state');
    if (stateEl) {
      if (state === 'loading') {
        stateEl.hidden = false;
        stateEl.textContent = t('Loading…');
      } else if (state === 'failed') {
        stateEl.hidden = false;
        stateEl.textContent = t('Source unavailable');
      } else if (state === 'empty' || (state === 'done' && !data)) {
        stateEl.hidden = false;
        stateEl.textContent = t('Source not provided');
      } else {
        stateEl.hidden = true;
        stateEl.textContent = '';
      }
    }
    const seat = data?.seatInfo;
    const seatText =
      seat && typeof seat === 'object'
        ? Object.entries(seat)
            .map(([key, value]) => `${key}: ${String(value)}`)
            .join(' · ')
        : seat == null
          ? '—'
          : String(seat);
    const cells = {
      cabinType: data?.aircraftType,
      cabinAge: data?.aircraftAge,
      cabinComfort: data?.comfortScore,
      cabinWifi: data?.wifi,
      cabinMeal: data?.meal,
      cabinSeats: seatText,
    };
    for (const [field, value] of Object.entries(cells)) {
      const cell = $(`[data-f="${field}"]`);
      if (cell) cell.textContent = value == null ? '—' : String(value);
    }
  }

  function paintProfile() {
    const last = getLast();
    const expanded = isExpanded();
    const box = $('.fd-profile');
    const localSeries =
      expanded && last && typeof getProfileSeries === 'function'
        ? getProfileSeries(last.icao24)
        : null;
    const hasLocal = Array.isArray(localSeries) && localSeries.length >= 2;
    if (expanded && last && !hasLocal) sources.ensureProfile(last.icao24);
    const profile = last ? sources.getProfile(last.icao24) : null;
    const series = hasLocal
      ? localSeries
      : expanded && last
        ? profile?.cached || null
        : null;
    const state = profile?.state || 'idle';
    box.hidden = !expanded;
    const note = $('.fd-profile-note');
    const axis = $('.fd-spark-axis');
    const legend = $('.fd-spark-legend');
    if (!series || series.length < 2) {
      $('.fd-spark-alt').setAttribute('points', '');
      $('.fd-spark-spd').setAttribute('points', '');
      $('.fd-spark-start').textContent = '';
      $('.fd-spark-end').textContent = '';
      axis.hidden = true;
      legend.hidden = true;
      note.textContent =
        state === 'loading'
          ? t('Loading track…')
          : state === 'failed'
            ? t('Track source unavailable')
            : state === 'empty'
              ? t('No track history for this aircraft')
              : t('Load track to see altitude and speed');
      return;
    }
    axis.hidden = false;
    legend.hidden = false;
    $('.fd-spark-start').textContent = fmtClock(series[0].tMs);
    $('.fd-spark-end').textContent = fmtClock(series[series.length - 1].tMs);
    $('.fd-legend-alt').textContent = t('Altitude');
    $('.fd-legend-spd').textContent = t('Speed');
    const line = (key) => {
      const vals = series.map((p) => p[key]).filter((v) => Number.isFinite(v));
      if (vals.length < 2) return '';
      const min = Math.min(...vals);
      const max = Math.max(...vals);
      const span = max - min || 1;
      return series
        .map((p, i) => {
          const v = p[key];
          if (!Number.isFinite(v)) return null;
          const x = (i / (series.length - 1)) * 120;
          const y = 38 - ((v - min) / span) * 34;
          return `${x.toFixed(1)},${y.toFixed(1)}`;
        })
        .filter(Boolean)
        .join(' ');
    };
    $('.fd-spark-alt').setAttribute('points', line('altM'));
    $('.fd-spark-spd').setAttribute('points', line('speedKmh'));
    note.textContent = hasLocal
      ? t('Speed derived from track')
      : t('OpenSky track · speed derived from positions');
  }

  return { paintFlightLog, paintRotation, paintCabin, paintProfile };
}
