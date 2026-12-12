import { t, getLocale } from '../i18n/index.js';
import { LABELS, PHASE_LABELS } from './flightDetailCardContent.js';
import { formatQuantity } from './unitLabels.js';
import {
  detailText,
  DETAIL_PLACEHOLDER,
  routeProgress,
} from '../data/flightDetailModel.js';
import {
  fetchPhotoEntries,
  filterPhotoEntriesByRegistration,
} from '../data/planePhoto.js';
import {
  formatAgo,
  formatClock,
  historyEntry as buildHistoryEntry,
  historyLabel,
} from './flightDetailFormatters.js';

/**
 * 详情卡绘制层：把选中描述符映射到 DOM。所有可变状态都由 ctx 的
 * getter/setter 持有，main 工厂仍是唯一状态所有者。
 */
export function createFlightDetailCardPaint(ctx) {
  const {
    doc,
    root,
    $,
    photo,
    photoLarge,
    logo,
    logoBadge,
    lightbox,
    isFavorite,
    rememberShare,
    readHistory,
    onFocus,
    onAirport,
    onReplay,
    onSelect,
  } = ctx;
  const GROUP_KEY = 'gev:flight-detail-open-group';
  const BLOCK_KEYS = [
    'ident',
    'flightlog',
    'variflight-ops',
    'variflight-cabin',
    'ops',
    'weather',
    'diag',
  ];
  let applyingGroup = false;

  function paintLabels() {
    root.setAttribute('aria-label', t('Flight details'));
    $('.fd-toggle').textContent = ctx.expanded ? t('Collapse') : t('Expand');
    $('.fd-close').textContent = t('Close');
    $('.fd-coast').textContent = t('STALE');
    for (const node of root.querySelectorAll('[data-l]'))
      node.textContent = t(LABELS[node.dataset.l]);
    $('.fd-stale-badge').textContent = t('Stale');
  }

  /** 缺失字段：占位符 + 来源说明（源未提供），不编造、不留 undefined/NaN。 */
  const missing = () => {
    const zh = /^zh/.test(getLocale());
    const note = t('Source not provided');
    return zh
      ? `${DETAIL_PLACEHOLDER}（${note}）`
      : `${DETAIL_PLACEHOLDER} (${note})`;
  };
  const fmtCoord = (v, pos, neg) =>
    v == null ? missing() : `${Math.abs(v).toFixed(4)}°${v >= 0 ? pos : neg}`;

  const setFieldText = (field, value) => {
    const cell = $(`[data-f="${field}"]`);
    // 同一字段每次轮询都重写一遍文本会清掉选区、重建无障碍读序；值没变就跳过。
    const stateKey = `text:${value}`;
    if (cell.dataset.stateKey === stateKey) return;
    cell.dataset.stateKey = stateKey;
    cell.textContent = value;
    cell.removeAttribute('aria-busy');
  };
  const skeletonInto = (cell) => {
    if (cell.dataset.stateKey === 'skel') return;
    cell.dataset.stateKey = 'skel';
    const bar = doc.createElement('span');
    bar.className = 'fd-skel';
    bar.setAttribute('aria-hidden', 'true');
    const sr = doc.createElement('span');
    sr.className = 'fd-sr';
    sr.textContent = t('Loading…');
    cell.replaceChildren(bar, sr);
    cell.setAttribute('aria-busy', 'true');
  };
  const setAsyncField = (field, value, status, onRetry) => {
    if (value != null) return setFieldText(field, value);
    if (status === 'pending') {
      if (!ctx.skeletonOn) return setFieldText(field, t('Loading…'));
      return skeletonInto($(`[data-f="${field}"]`));
    }
    if (status === 'failed') {
      const cell = $(`[data-f="${field}"]`);
      // 回调引用每次都要刷新，DOM 复用但重试仍指向最新的 onRetry。
      cell._onRetry = onRetry;
      const stateKey = `failed:${onRetry ? '1' : '0'}:${getLocale()}`;
      if (cell.dataset.stateKey === stateKey) return;
      cell.dataset.stateKey = stateKey;
      const badge = doc.createElement('span');
      badge.className = 'fd-unavail';
      badge.textContent = t('Unavailable');
      cell.replaceChildren(badge);
      cell.removeAttribute('aria-busy');
      if (onRetry) {
        const retry = doc.createElement('button');
        retry.type = 'button';
        retry.className = 'fd-retry';
        retry.textContent = t('Retry');
        retry.addEventListener('click', () => cell._onRetry?.());
        cell.appendChild(retry);
      }
      return;
    }
    return setFieldText(field, missing());
  };

  function routeText(end) {
    if (!end?.code && !end?.iata && !end?.icao) return null;
    const codes = [end.iata, end.icao].filter(Boolean).join('/');
    const zh = /^zh/.test(getLocale());
    const fallback = end.open?.nameEn || null;
    const name = zh
      ? end.nameZh || end.name || fallback
      : end.name || fallback || end.nameZh;
    const head = [codes, name].filter(Boolean).join(' ');
    const times = ['Scheduled', 'Actual', 'Estimated']
      .map((k, i) => {
        const v = [end.sched, end.actual, end.estimated][i];
        return `${t(k)}: ${v ? v : DETAIL_PLACEHOLDER}`;
      })
      .join(' · ');
    return `${head || DETAIL_PLACEHOLDER}（${times}）`;
  }

  const endLabel = (end) => {
    if (!end?.code && !end?.iata && !end?.icao) return DETAIL_PLACEHOLDER;
    const code = end.iata || end.icao || end.code;
    const zh = /^zh/.test(getLocale());
    const name = zh
      ? end.nameZh || end.name || end.open?.nameEn
      : end.name || end.open?.nameEn || end.nameZh;
    return [code, name].filter(Boolean).join(' ');
  };

  const fmtClock = (ms) => formatClock(ms, getLocale(), DETAIL_PLACEHOLDER);
  const fmtAgo = (ms) => formatAgo(ms, t);
  const historyEntry = (m) => buildHistoryEntry(m);

  function paintBadges(m) {
    const phase = $('.fd-phase');
    phase.hidden = !m;
    if (m) {
      phase.textContent = t(PHASE_LABELS[m.phase] || PHASE_LABELS.cruise);
      phase.dataset.kind = m.phase || 'cruise';
    }
    const emergency = $('.fd-emergency');
    emergency.hidden = !m?.emergency?.kind;
    if (m?.emergency?.kind) {
      emergency.textContent = t(m.emergency.label || 'General emergency');
      emergency.dataset.severity = m.emergency.severity || 'priority';
    }
    const stale = $('.fd-stale-badge');
    stale.hidden = m?.coast !== true;
    const alert = $('.fd-alert-stale');
    alert.hidden = m?.coast !== true;
    if (m?.coast === true) {
      const lastMs = Number.isFinite(m.lastContactMs)
        ? m.lastContactMs
        : m.updatedMs;
      alert.textContent = t(
        'Signal lost · last position {time} · not updating',
      ).replace('{time}', fmtClock(lastMs));
    }
    $('.fd-coast').hidden = true;
  }

  function paintActions(m) {
    const focus = $('.fd-action-focus');
    const airport = $('.fd-action-airport');
    const replay = $('.fd-action-replay');
    const favorite = $('.fd-action-favorite');
    const share = $('.fd-action-share');
    const history = $('.fd-action-history');
    focus.hidden = typeof onFocus !== 'function';
    focus.textContent = t('FOCUS');
    focus.setAttribute(
      'aria-label',
      t('Focus {label}').replace('{label}', m?.callsign || m?.icao24 || ''),
    );
    const code =
      m?.destinationDetail?.icao ||
      m?.destinationDetail?.code ||
      m?.originDetail?.icao ||
      m?.originDetail?.code ||
      '';
    airport.hidden = typeof onAirport !== 'function' || !code;
    airport.textContent = t('Airport');
    if (code) airport.title = code;
    replay.hidden = typeof onReplay !== 'function' || !m?.icao24;
    replay.textContent = t('Replay 24h');
    favorite.hidden = !m?.icao24;
    const fav = isFavorite(m?.icao24);
    favorite.textContent = fav ? t('Favorited') : t('Favorite');
    favorite.setAttribute('aria-pressed', String(fav));
    favorite.dataset.favorite = fav ? 'true' : 'false';
    share.textContent = t('Share');
    share.hidden = !m;
    history.hidden = !m;
    history.textContent = t('History');
    const panel = $('.fd-history');
    history.setAttribute(
      'aria-expanded',
      String(Boolean(panel && !panel.hidden)),
    );
  }

  /** 复制跟随链接；失败时降级到临时 textarea，不弹 prompt。 */
  async function copyShareLink() {
    const m = ctx.last;
    if (!m?.icao24) return;
    let url = '';
    try {
      const u = new URL(globalThis.location?.href || '');
      u.searchParams.set('sel', m.icao24);
      u.searchParams.delete('verify');
      url = u.toString();
    } catch {
      url = `${globalThis.location?.origin || ''}${globalThis.location?.pathname || '/'}?sel=${encodeURIComponent(m.icao24)}`;
    }
    const status = $('.fd-action-status');
    const flash = (text) => {
      if (!status) return;
      status.textContent = text;
      setTimeout(() => {
        if (status.textContent === text) status.textContent = '';
      }, 1600);
    };
    const remember = () => {
      rememberShare(historyEntry(m));
      paintHistory();
    };
    try {
      if (globalThis.navigator?.clipboard?.writeText) {
        await globalThis.navigator.clipboard.writeText(url);
      } else {
        throw new Error('clipboard unavailable');
      }
      flash(t('Link copied!'));
      remember();
    } catch {
      try {
        const area = doc.createElement('textarea');
        area.value = url;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.opacity = '0';
        doc.body?.appendChild(area);
        area.select();
        const ok = doc.execCommand?.('copy');
        area.remove();
        if (!ok) throw new Error('copy failed');
        flash(t('Link copied!'));
        remember();
      } catch {
        flash(t('Copy failed'));
      }
    }
  }

  function paintRouteBrief(m, routeStatus) {
    const box = $('.fd-route-brief');
    const from = m.originDetail;
    const to = m.destinationDetail;
    const hasEndpoints =
      (from?.code || from?.iata || from?.icao) &&
      (to?.code || to?.iata || to?.icao);
    box.hidden = !hasEndpoints;
    if (!hasEndpoints) return;
    const fromBtn = $('.fd-route-from');
    const toBtn = $('.fd-route-to');
    fromBtn.textContent = endLabel(from);
    toBtn.textContent = endLabel(to);
    const fromCode = from.icao || from.code || from.iata || '';
    const toCode = to.icao || to.code || to.iata || '';
    fromBtn.dataset.code = fromCode;
    toBtn.dataset.code = toCode;
    fromBtn.title = fromCode;
    toBtn.title = toCode;
    fromBtn.setAttribute(
      'aria-label',
      t('Open {code} airport').replace('{code}', fromCode),
    );
    toBtn.setAttribute(
      'aria-label',
      t('Open {code} airport').replace('{code}', toCode),
    );
    const track = $('.fd-route-track');
    const fill = $('.fd-route-fill');
    const plane = $('.fd-route-plane');
    const progress = routeProgress(m);
    const routePending = routeStatus === 'pending';
    const routeFailed = routeStatus === 'failed';
    const note = $('.fd-route-note');
    if (!progress) {
      track.hidden = true;
      fill.style.width = '0%';
      plane.style.left = '0%';
      $('.fd-route-progress').textContent = routePending
        ? t('Loading…')
        : routeFailed
          ? t('Route unavailable')
          : t('Route coordinates unavailable');
      $('.fd-route-remaining').textContent = '';
      $('.fd-route-eta').textContent = '';
      note.textContent = routeFailed
        ? t('Route source unavailable · realtime position unaffected')
        : t('Route estimate unavailable');
      return;
    }
    if (progress.offRoute) {
      track.hidden = true;
      fill.style.width = '0%';
      plane.style.left = '0%';
      $('.fd-route-progress').textContent = t('Off route');
      $('.fd-route-remaining').textContent = t('{n} km remaining').replace(
        '{n}',
        String(Math.round(progress.remainingKm)),
      );
      $('.fd-route-eta').textContent = t('No ETA');
      note.textContent = t('Off the great-circle leg · direct distance shown');
      return;
    }
    track.hidden = false;
    fill.style.width = `${progress.percent.toFixed(1)}%`;
    plane.style.left = `${Math.min(100, Math.max(0, progress.percent)).toFixed(1)}%`;
    $('.fd-route-progress').textContent = t('{n}% flown').replace(
      '{n}',
      String(Math.round(progress.percent)),
    );
    $('.fd-route-remaining').textContent = t('{n} km remaining').replace(
      '{n}',
      String(Math.round(progress.remainingKm)),
    );
    $('.fd-route-eta').textContent = progress.etaMs
      ? t('Est. {time}').replace('{time}', fmtClock(progress.etaMs))
      : t('No ETA');
    note.textContent = t('Great-circle estimate · current ground speed');
  }

  function paintRouteState(m, routeStatus, retry) {
    const box = $('.fd-route-state');
    const text = $('.fd-route-state-text');
    const retryBtn = $('.fd-route-retry');
    const hasEndpoints = Boolean(
      (m?.originDetail?.code ||
        m?.originDetail?.iata ||
        m?.originDetail?.icao) &&
      (m?.destinationDetail?.code ||
        m?.destinationDetail?.iata ||
        m?.destinationDetail?.icao),
    );
    const failed = routeStatus === 'failed';
    const pending = routeStatus === 'pending';
    if (hasEndpoints && !failed) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    retryBtn.hidden = !failed;
    retryBtn.textContent = t('Retry');
    retryBtn.onclick = failed && retry ? retry : null;
    text.textContent = failed
      ? t('Route source unavailable')
      : pending
        ? t('Loading route…')
        : t('Route source has no leg for this flight');
  }

  function paintLogo(m) {
    const url = m.logoUrl;
    const failed = Boolean(url) && ctx.logoFailedUrl === url;
    if (url && !failed) {
      logo.hidden = false;
      logoBadge.hidden = true;
      logoBadge.textContent = '';
      if (logo.getAttribute('src') !== url) logo.src = url;
      return;
    }
    logo.hidden = true;
    logo.removeAttribute('src');
    logoBadge.textContent = m.airlineIcao || '—';
    logoBadge.hidden = false;
  }

  function paintHealth(m, routeStatus, originWeatherStatus, destWeatherStatus) {
    const box = $('.fd-health');
    box.hidden = !m;
    if (!m) return;
    $('.fd-health-feed').textContent =
      m.source || m.sourceMode || t('Data source');
    const chip = (key, label, state) => {
      const el = $(`.fd-health-chip[data-health="${key}"]`);
      el.textContent = label;
      el.dataset.state = state;
    };
    chip('position', t('Position'), m.coast ? 'warn' : 'ok');
    const hasRoute = Boolean(
      (m.originDetail?.code || m.originDetail?.iata || m.originDetail?.icao) &&
      (m.destinationDetail?.code ||
        m.destinationDetail?.iata ||
        m.destinationDetail?.icao),
    );
    const routeState = !hasRoute
      ? routeStatus === 'failed'
        ? 'bad'
        : routeStatus === 'pending'
          ? 'warn'
          : 'idle'
      : routeStatus === 'failed'
        ? 'bad'
        : routeStatus === 'pending'
          ? 'warn'
          : routeStatus === 'done'
            ? 'ok'
            : 'idle';
    chip('route', t('Route'), routeState);
    const weatherState = (() => {
      const states = [originWeatherStatus, destWeatherStatus];
      if (states.includes('failed')) return 'bad';
      if (states.includes('pending')) return 'warn';
      if (states.includes('done')) return 'ok';
      return 'idle';
    })();
    chip('weather', t('Weather'), weatherState);
    const hasPhoto =
      Boolean(photoLarge.getAttribute('src')) &&
      !photoLarge.classList.contains('is-placeholder');
    chip(
      'photo',
      t('Photo'),
      hasPhoto ? 'ok' : ctx.photoRequestSeq ? 'warn' : 'idle',
    );
  }

  function paintHistory() {
    const box = $('.fd-history');
    if (!box || box.hidden) return;
    const history = readHistory();
    const favoriteWrap = $('.fd-history-favorites');
    const shareWrap = $('.fd-history-shares');
    favoriteWrap.replaceChildren();
    shareWrap.replaceChildren();
    const heading = (text) => {
      const el = doc.createElement('div');
      el.className = 'fd-history-label';
      el.textContent = text;
      return el;
    };
    const row = (entry) => {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'fd-history-row';
      btn.textContent = historyLabel(entry);
      btn.title = `${fmtClock(entry.ts)} · ${fmtAgo(entry.ts)}`;
      if (typeof onSelect === 'function') {
        btn.addEventListener('click', () => {
          onSelect(entry.icao);
          box.hidden = true;
        });
      } else {
        btn.disabled = true;
      }
      return btn;
    };
    favoriteWrap.appendChild(heading(t('Favorites')));
    if (history.favorites.length === 0) {
      const empty = doc.createElement('span');
      empty.className = 'fd-history-empty';
      empty.textContent = t('No favorites yet');
      favoriteWrap.appendChild(empty);
    } else {
      for (const entry of history.favorites)
        favoriteWrap.appendChild(row(entry));
    }
    shareWrap.appendChild(heading(t('Recent shares')));
    if (history.shares.length === 0) {
      const empty = doc.createElement('span');
      empty.className = 'fd-history-empty';
      empty.textContent = t('No shared links yet');
      shareWrap.appendChild(empty);
    } else {
      for (const entry of history.shares) shareWrap.appendChild(row(entry));
    }
    $('.fd-history-clear').textContent = t('Clear');
  }

  function defaultBlock(m) {
    if (!m?.phase) return 'ident';
    if (m.phase === 'ground' || m.phase === 'approach') return 'ops';
    if (m.phase === 'cruise' || m.phase === 'climb' || m.phase === 'descent')
      return 'weather';
    return 'ident';
  }

  function applyGroupPolicy(m) {
    let saved = null;
    try {
      saved = ctx.getStorage()?.getItem(GROUP_KEY) || null;
    } catch {
      saved = null;
    }
    const block = BLOCK_KEYS.includes(saved) ? saved : defaultBlock(m);
    applyingGroup = true;
    for (const details of root.querySelectorAll('details[data-block]')) {
      details.open = details.dataset.block === block;
    }
    applyingGroup = false;
  }

  function bindGroups() {
    for (const details of root.querySelectorAll('details[data-block]')) {
      details.querySelector('summary')?.addEventListener('click', () => {
        const commit = () => {
          if (applyingGroup || !details.open) return;
          for (const other of root.querySelectorAll('details[data-block]')) {
            if (other !== details) other.open = false;
          }
          try {
            ctx.getStorage()?.setItem(GROUP_KEY, details.dataset.block);
          } catch {
            /* 无存储时仍保留本次展开，不阻塞。 */
          }
        };
        if (typeof globalThis.queueMicrotask === 'function') {
          globalThis.queueMicrotask(commit);
        } else {
          Promise.resolve().then(commit);
        }
      });
    }
  }

  function paint() {
    paintLabels();
    const m = ctx.last;
    if (!m) return;
    paintActions(m);
    $('.fd-callsign').textContent = detailText(m.callsign || m.registration);
    const zh = /^zh/.test(getLocale());
    $('.fd-airline-name').textContent = detailText(
      zh ? m.airlineNameZh || m.airlineName : m.airlineName || m.airlineNameZh,
    );
    paintLogo(m);
    const photoKey = `${m.icao24}|${(m.registration || '').toLowerCase()}`;
    if (photo.dataset.photoKey !== photoKey) {
      photo.dataset.photoKey = photoKey;
      const seq = lightbox.nextRequest();
      lightbox.reset();
      // 演示机队的合成 hex 可能命中真实飞机的 Planespotters/Airport-Data
      // 照片；没有候选时不发请求。真机等到注册号到达后再取图，并只保留与
      // 注册号对得上的照片，避免同 hex 的异注册号旧图/错图。
      if (
        Array.isArray(m.photoCandidates) &&
        m.photoCandidates.length &&
        m.registration
      ) {
        fetchPhotoEntries(m.icao24, { registration: m.registration }).then(
          (list) => {
            if (!lightbox.isCurrent(seq)) return;
            lightbox.setEntries(
              filterPhotoEntriesByRegistration(list, m.registration),
            );
          },
        );
      }
    }
    const photoAlt = [
      m.registration,
      m.typeFullName || m.typeCode,
      /^zh/.test(getLocale())
        ? m.airlineNameZh || m.airlineName
        : m.airlineName || m.airlineNameZh,
    ]
      .filter(Boolean)
      .join(' ');
    photo.alt = photoAlt || t('Aircraft photo');
    photoLarge.alt = photo.alt;
    const set = (f, v) => {
      $(`[data-f="${f}"]`).textContent = v;
    };
    set(
      'altitude',
      m.onGround
        ? t('Ground')
        : m.altitudeFt == null
          ? DETAIL_PLACEHOLDER
          : formatQuantity(m.altitudeFt, 'ft'),
    );
    set(
      'speed',
      m.speedKt == null ? DETAIL_PLACEHOLDER : formatQuantity(m.speedKt, 'kt'),
    );
    set(
      'vrate',
      m.onGround
        ? DETAIL_PLACEHOLDER
        : m.verticalRateMps == null
          ? DETAIL_PLACEHOLDER
          : formatQuantity(m.verticalRateMps, 'm/s', {
              maximumFractionDigits: 1,
            }),
    );
    set(
      'heading',
      m.trackDeg == null ? DETAIL_PLACEHOLDER : `${Math.round(m.trackDeg)}°`,
    );
    set('flightNo', detailText(m.flightNo));
    const enr = m.enrichment || {};
    const enrStatus =
      ctx.retryPendingIcao === m.icao24 &&
      (enr.type === 'none' || enr.type === 'failed')
        ? 'pending'
        : enr.type || 'none';
    const retryEnrichment = () => {
      ctx.retryPendingIcao = m.icao24;
      const Ctor = doc.defaultView?.CustomEvent || globalThis.CustomEvent;
      if (typeof Ctor === 'function') {
        root.dispatchEvent(
          new Ctor('gev:detail-retry', {
            bubbles: true,
            detail: { icao24: m.icao24 },
          }),
        );
      }
      paint();
    };
    setAsyncField(
      'type',
      m.typeFullName || m.typeCode || null,
      enrStatus,
      retryEnrichment,
    );
    setAsyncField(
      'registration',
      m.registration || null,
      enrStatus,
      retryEnrichment,
    );
    const ageCell = $('[data-f="age"]')?.closest?.('.fd-cell');
    const hideAge = m.ageYears == null && enrStatus === 'done';
    if (ageCell) ageCell.hidden = hideAge;
    if (!hideAge) {
      setAsyncField(
        'age',
        m.ageYears == null
          ? null
          : t(m.ageApproximate ? '~{n} years' : '{n} years').replace(
              '{n}',
              String(m.ageYears),
            ),
        enrStatus,
        retryEnrichment,
      );
    }
    set('icao24', detailText(m.icao24));
    set('squawk', m.squawk == null ? missing() : detailText(m.squawk));
    set('lat', fmtCoord(m.latitude, 'N', 'S'));
    set('lon', fmtCoord(m.longitude, 'E', 'W'));
    set(
      'altM',
      m.altitudeM == null ? missing() : `${Math.round(m.altitudeM)} m`,
    );
    set('speedKmh', m.speedKmh == null ? missing() : `${m.speedKmh} km/h`);
    set(
      'updated',
      m.updatedMs == null
        ? missing()
        : new Date(m.updatedMs).toLocaleTimeString(getLocale(), {
            hour12: false,
          }),
    );
    set(
      'lastContact',
      m.lastContactMs == null
        ? missing()
        : `${new Date(m.lastContactMs).toLocaleTimeString(getLocale(), {
            hour12: false,
          })} · ${fmtAgo(m.lastContactMs)}`,
    );
    set('source', detailText(m.source || m.sourceMode));
    set(
      'freshness',
      m.updatedMs == null
        ? missing()
        : t('{n} s ago').replace(
            '{n}',
            String(Math.max(0, Math.round((Date.now() - m.updatedMs) / 1000))),
          ),
    );
    const routeStatus =
      ctx.retryPendingIcao === m.icao24 &&
      (enr.route === 'none' || enr.route === 'failed')
        ? 'pending'
        : enr.route || 'none';
    setAsyncField(
      'origin',
      routeText(m.originDetail),
      routeStatus,
      retryEnrichment,
    );
    setAsyncField(
      'destination',
      routeText(m.destinationDetail),
      routeStatus,
      retryEnrichment,
    );
    const w = ctx.weather?.metar;
    const originIcao = m.originDetail?.icao || null;
    const metarStatus = !originIcao
      ? 'none'
      : ctx.weather?.icao === originIcao
        ? ctx.weather.unavailable === true
          ? 'failed'
          : 'done'
        : 'pending';
    setAsyncField(
      'weather',
      ctx.weather?.icao === originIcao && w
        ? [
            w.category,
            w.tempC == null ? null : `${w.tempC}°C`,
            w.windSpeedKt == null
              ? null
              : `${Math.round(w.windDirDeg ?? 0)}°/${w.windSpeedKt}kt`,
          ]
            .filter(Boolean)
            .join(' · ')
        : null,
      metarStatus,
      originIcao
        ? () => {
            ctx.weather = null;
            ctx.weatherKey = originIcao;
            ctx.fetchMetar(originIcao);
            paint();
          }
        : null,
    );
    const fc = ctx.forecast?.weather;
    const fcStatus = !originIcao
      ? 'none'
      : ctx.forecast?.icao === originIcao
        ? ctx.forecast.unavailable === true
          ? 'failed'
          : 'done'
        : ctx.forecastKey === originIcao
          ? 'pending'
          : 'none';
    setAsyncField(
      'forecast',
      ctx.forecast?.icao === originIcao && fc
        ? [
            fc.condition,
            fc.tempC == null ? null : `${fc.tempC}${fc.tempUnit}`,
            fc.precipitationMm == null
              ? null
              : `${fc.precipitationMm} ${fc.precipitationUnit}`,
            fc.windSpeedKmh == null ? null : `${fc.windSpeedKmh} km/h`,
            fc.source || null,
          ]
            .filter(Boolean)
            .join(' · ')
        : null,
      fcStatus,
      originIcao
        ? () => {
            ctx.forecast = null;
            ctx.forecastKey = null;
            ctx.fetchForecast(originIcao, m.originDetail?.open);
            paint();
          }
        : null,
    );
    const destIcao = m.destinationDetail?.icao || null;
    const destMetarStatus = !destIcao
      ? 'none'
      : ctx.destWeather?.icao === destIcao
        ? ctx.destWeather.unavailable === true
          ? 'failed'
          : 'done'
        : 'pending';
    const destW = ctx.destWeather?.metar;
    setAsyncField(
      'destWeather',
      ctx.destWeather?.icao === destIcao && destW
        ? [
            destW.category,
            destW.tempC == null ? null : `${destW.tempC}°C`,
            destW.windSpeedKt == null
              ? null
              : `${Math.round(destW.windDirDeg ?? 0)}°/${destW.windSpeedKt}kt`,
          ]
            .filter(Boolean)
            .join(' · ')
        : null,
      destMetarStatus,
      destIcao
        ? () => {
            ctx.destWeather = null;
            ctx.destWeatherKey = destIcao;
            ctx.fetchDestMetar(destIcao);
            paint();
          }
        : null,
    );
    const destFcStatus = !destIcao
      ? 'none'
      : ctx.destForecast?.icao === destIcao
        ? ctx.destForecast.unavailable === true
          ? 'failed'
          : 'done'
        : ctx.destForecastKey === destIcao
          ? 'pending'
          : 'none';
    const destFc = ctx.destForecast?.weather;
    setAsyncField(
      'destForecast',
      ctx.destForecast?.icao === destIcao && destFc
        ? [
            destFc.condition,
            destFc.tempC == null ? null : `${destFc.tempC}${destFc.tempUnit}`,
            destFc.precipitationMm == null
              ? null
              : `${destFc.precipitationMm} ${destFc.precipitationUnit}`,
            destFc.windSpeedKmh == null ? null : `${destFc.windSpeedKmh} km/h`,
            destFc.source || null,
          ]
            .filter(Boolean)
            .join(' · ')
        : null,
      destFcStatus,
      destIcao
        ? () => {
            ctx.destForecast = null;
            ctx.destForecastKey = null;
            ctx.fetchDestForecast(destIcao, m.destinationDetail?.open);
            paint();
          }
        : null,
    );
    const tafRaw = ctx.destTaf?.taf?.raw || null;
    const tafStatus = !destIcao
      ? 'none'
      : ctx.destTaf?.icao === destIcao
        ? ctx.destTaf.unavailable === true
          ? 'failed'
          : tafRaw
            ? 'done'
            : 'none'
        : 'pending';
    setAsyncField(
      'destTafState',
      tafRaw ? t('TAF forecast') : null,
      tafStatus,
      destIcao
        ? () => {
            ctx.destTaf = null;
            ctx.fetchTaf(destIcao);
            paint();
          }
        : null,
    );
    const tafBox = $('.fd-taf');
    tafBox.hidden = !tafRaw;
    if (tafRaw) {
      if (ctx.tafAutoIcao !== destIcao) {
        tafBox.open = true;
        ctx.tafAutoIcao = destIcao;
      }
      $('.fd-taf-summary').textContent = t('TAF forecast');
      $('.fd-taf-raw').textContent = tafRaw;
    } else {
      ctx.tafAutoIcao = null;
      $('.fd-taf-raw').textContent = '';
    }
    const freqs = m.originDetail?.open?.frequencies || [];
    const freqStatus =
      ctx.airportsState === 'loading'
        ? 'pending'
        : ctx.airportsState === 'failed'
          ? 'failed'
          : 'done';
    const freqCell = $('[data-f="freq"]')?.closest?.('.fd-cell');
    const hideFreq = freqStatus === 'done' && freqs.length === 0;
    if (freqCell) freqCell.hidden = hideFreq;
    if (!hideFreq) {
      setAsyncField(
        'freq',
        freqs.length
          ? freqs
              .slice(0, 3)
              .map((f) => `${f.type || 'VHF'} ${f.mhz.toFixed(3)}`)
              .join(' · ')
          : null,
        freqStatus,
        ctx.retryAirports,
      );
    }
    root.classList.toggle('is-coast', m.coast === true);
    root.classList.toggle('is-expanded', ctx.expanded === true);
    paintBadges(m);
    paintRouteBrief(m, routeStatus);
    paintRouteState(m, routeStatus, retryEnrichment);
    paintHealth(m, routeStatus, metarStatus, destMetarStatus);
    $('.fd-coast').hidden = true;
    const notes = [];
    if (m.paintApproximate)
      notes.push(t('Approximate type — livery is same-family illustration'));
    if (m.paintGuess)
      notes.push(t('Illustrative livery — same-family airline'));
    if (m.paintNoUv) notes.push(t('No livery texture for this type'));
    const note = $('.fd-paint-note');
    note.textContent = notes.join(' · ');
    note.hidden = notes.length === 0;
    $('.fd-more').hidden = !ctx.expanded;
    $('.fd-toggle').setAttribute('aria-expanded', String(ctx.expanded));
    ctx.paintFlightLog(m);
    ctx.paintRotation(m);
    ctx.paintCabin(m);
    ctx.paintProfile();
  }

  return {
    paint,
    paintHistory,
    copyShareLink,
    applyGroupPolicy,
    bindGroups,
  };
}
