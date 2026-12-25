/**
 * 天气台灾害/图层简报 DOM 构建器。
 * 输入各控制器快照，输出可替换的简报块数组，不直接持有面板状态。
 */
import { earthquakeColorCss, sigmetColorCss } from './hazardLayers.js';
import {
  alertColorCss,
  fireColorCss,
  IODA_COLOR,
  SENTINEL_COLOR,
} from './osirisLayers.js';
import { formatAltitudeRange, formatObserved } from './weatherSuiteModel.js';

export function createHazardBriefing({ t, mk, cameraLayer }) {
  const hazardBadges = (summary) => {
    const badges = [];
    if (summary?.stale) badges.push(['stale', t('stale')]);
    if (summary?.partial) badges.push(['partial', t('partial')]);
    else if (summary?.degraded && !summary.stale) {
      badges.push(['degraded', t('degraded')]);
    }
    return badges;
  };

  const hazardBlockShell = ({ kind, title, subtitle, summary }) => {
    const block = mk('div', 'ws-hazard-block');
    block.dataset.hazard = kind;
    const head = mk('div', 'ws-hazard-head');
    const titles = mk('div', 'ws-hazard-titles');
    titles.append(
      mk('b', 'ws-hazard-title', title),
      mk('span', 'ws-hazard-sub', subtitle),
    );
    head.append(titles);
    for (const [cls, label] of hazardBadges(summary)) {
      const badge = mk('span', `ws-hazard-badge is-${cls}`, label);
      if (summary?.error) badge.title = String(summary.error);
      head.append(badge);
    }
    block.append(head);
    return block;
  };

  const buildQuakeBlock = (summary) => {
    const block = hazardBlockShell({
      kind: 'earthquakes',
      title: t('Earthquakes'),
      subtitle: t('USGS + SSN · 2.5+ / 24h'),
      summary,
    });
    const updated = formatObserved(summary?.fetchedAt) || '—';
    const ssnNote = summary?.ssnCount > 0 ? ` · SSN ${summary.ssnCount}` : '';
    block.append(
      mk(
        'div',
        'ws-hazard-meta',
        `${t('Events: {n}', { n: summary?.count ?? 0 })}${ssnNote} · ${t(
          'Major: {n}',
          {
            n: summary?.majorCount ?? 0,
          },
        )} · ${t('Updated {time}', { time: updated })}`,
      ),
    );
    const top = Array.isArray(summary?.top) ? summary.top : [];
    if (!top.length) {
      block.append(mk('p', 'ws-hazard-empty', t('No active events')));
      return block;
    }
    const list = mk('ul', 'ws-hazard-list');
    for (const q of top) {
      const li = mk('li', 'ws-hazard-item');
      const dot = mk('i', 'ws-hazard-dot');
      dot.style.background = earthquakeColorCss(q);
      dot.setAttribute('aria-hidden', 'true');
      const mag = q.mag == null ? 'M?' : `M${q.mag.toFixed(1)}`;
      const depth = q.depthKm == null ? '' : ` · ${Math.round(q.depthKm)} km`;
      const tsunami = q.tsunami ? ` · ${t('Tsunami')}` : '';
      const line = mk(
        'span',
        'ws-hazard-text',
        `${mag} · ${q.place || '—'}${depth}${tsunami}`,
      );
      li.title = [
        q.place,
        q.time ? formatObserved(q.time) : '',
        q.alert ? `alert: ${q.alert}` : '',
      ]
        .filter(Boolean)
        .join(' · ');
      li.append(dot, line);
      list.append(li);
    }
    block.append(list);
    return block;
  };

  const buildSigmetBlock = (summary) => {
    const block = hazardBlockShell({
      kind: 'sigmet',
      title: t('Aviation SIGMET'),
      subtitle: t('AWC international + CONUS'),
      summary,
    });
    const updated = formatObserved(summary?.fetchedAt) || '—';
    const meta = [t('Events: {n}', { n: summary?.count ?? 0 })];
    const skipped =
      (Number.isFinite(summary?.skipped) ? summary.skipped : 0) +
      (Number.isFinite(summary?.skippedRings) ? summary.skippedRings : 0);
    if (skipped > 0) meta.push(t('Skipped: {n}', { n: skipped }));
    meta.push(t('Updated {time}', { time: updated }));
    block.append(mk('div', 'ws-hazard-meta', meta.join(' · ')));
    const counts = Array.isArray(summary?.hazardCounts)
      ? summary.hazardCounts
      : [];
    if (counts.length) {
      const chips = mk('div', 'ws-hazard-chips');
      for (const entry of counts) {
        const chip = mk(
          'span',
          'ws-hazard-chip',
          `${entry.group} ${entry.count}`,
        );
        chip.style.setProperty(
          '--hazard-chip',
          sigmetColorCss({ hazardGroup: entry.group }),
        );
        chips.append(chip);
      }
      block.append(chips);
    }
    const top = Array.isArray(summary?.top) ? summary.top : [];
    if (!top.length) {
      block.append(mk('p', 'ws-hazard-empty', t('No active SIGMET')));
      return block;
    }
    const list = mk('ul', 'ws-hazard-list');
    for (const item of top) {
      const li = mk('li', 'ws-hazard-item');
      const dot = mk('i', 'ws-hazard-dot');
      dot.style.background = sigmetColorCss(item);
      dot.setAttribute('aria-hidden', 'true');
      const station = item.station || item.firId || 'SIGMET';
      const alt = formatAltitudeRange(item.baseFt, item.topFt);
      const line = mk(
        'span',
        'ws-hazard-text',
        `${station} ${item.hazardGroup}${alt ? ` · ${alt}` : ''}`,
      );
      li.title = [
        item.firName,
        item.hazard,
        alt,
        item.validTo ? `valid ${formatObserved(item.validTo)}` : '',
      ]
        .filter(Boolean)
        .join(' · ');
      li.append(dot, line);
      list.append(li);
    }
    block.append(list);
    return block;
  };

  const clip = (value, max) => {
    const s = String(value || '').trim();
    return s.length <= max ? s : `${s.slice(0, Math.max(1, max - 1))}…`;
  };

  const appendHazardRows = (block, rows, emptyText) => {
    if (!Array.isArray(rows) || !rows.length) {
      block.append(
        mk('p', 'ws-hazard-empty', emptyText || t('No active events')),
      );
      return block;
    }
    const list = mk('ul', 'ws-hazard-list');
    for (const row of rows) {
      const li = mk('li', 'ws-hazard-item');
      const dot = mk('i', 'ws-hazard-dot');
      dot.style.background = row.color || '#9aa7b2';
      dot.setAttribute('aria-hidden', 'true');
      const line = mk('span', 'ws-hazard-text', row.text || '—');
      if (row.title) li.title = row.title;
      li.append(dot, line);
      list.append(li);
    }
    block.append(list);
    return block;
  };

  const buildGenericBlock = ({
    kind,
    title,
    subtitle,
    summary,
    meta,
    rows,
    emptyText,
  }) => {
    const block = hazardBlockShell({ kind, title, subtitle, summary });
    if (meta) block.append(mk('div', 'ws-hazard-meta', meta));
    return appendHazardRows(block, rows, emptyText);
  };

  const buildFiresBlock = (summary) => {
    const updated = formatObserved(summary?.fetchedAt) || '—';
    const meta = [t('Events: {n}', { n: summary?.count ?? 0 })];
    if (Number.isFinite(summary?.upstream)) {
      meta.push(`Upstream ${summary.upstream}`);
    }
    meta.push(t('Updated {time}', { time: updated }));
    const rows = (Array.isArray(summary?.top) ? summary.top : []).map((f) => ({
      color: fireColorCss(f),
      text: `FRP ${f.frp == null ? '?' : Math.round(f.frp)} MW · ${f.satellite || 'MODIS'} · ${formatObserved(f.time) || '—'}`,
      title: f.id ? `#${f.id}` : '',
    }));
    return buildGenericBlock({
      kind: 'fires',
      title: t('Active fires'),
      subtitle: 'NASA FIRMS · MODIS 24h',
      summary,
      meta: meta.join(' · '),
      rows,
      emptyText: t('No active events'),
    });
  };

  const buildAlertsBlock = (summary) => {
    const updated = formatObserved(summary?.fetchedAt) || '—';
    const bySource = Object.fromEntries(
      (Array.isArray(summary?.bySource) ? summary.bySource : []).map((e) => [
        e.source,
        e.count,
      ]),
    );
    const meta = [t('Events: {n}', { n: summary?.count ?? 0 })];
    for (const source of ['eonet', 'gdacs', 'nws']) {
      if (bySource[source])
        meta.push(`${source.toUpperCase()} ${bySource[source]}`);
    }
    meta.push(t('Updated {time}', { time: updated }));
    const rows = (Array.isArray(summary?.top) ? summary.top : []).map((a) => ({
      color: alertColorCss(a),
      text: clip(a.title || a.category || a.id, 68),
      title: [a.category, a.source, a.severity].filter(Boolean).join(' · '),
    }));
    return buildGenericBlock({
      kind: 'alerts',
      title: t('Disaster alerts'),
      subtitle: 'NASA EONET · GDACS · NWS',
      summary,
      meta: meta.join(' · '),
      rows,
      emptyText: t('No active events'),
    });
  };

  const buildIodaBlock = (summary) => {
    const updated = formatObserved(summary?.fetchedAt) || '—';
    const rows = (Array.isArray(summary?.top) ? summary.top : []).map((q) => {
      const duration = Number.isFinite(q.durationMin)
        ? ` · ${Math.round(q.durationMin)} min`
        : '';
      return {
        color: IODA_COLOR,
        text: `${q.countryName || q.country} · ${Math.round(q.score ?? 0)} · ${q.datasource || '—'}${duration}`,
        title: q.id || '',
      };
    });
    return buildGenericBlock({
      kind: 'ioda',
      title: t('Internet outages'),
      subtitle: 'IODA · country events / 24h',
      summary,
      meta: `${t('Events: {n}', { n: summary?.count ?? 0 })} · ${t('Updated {time}', { time: updated })}`,
      rows,
      emptyText: t('No active events'),
    });
  };

  const buildSpaceBlock = (summary) => {
    const updated = formatObserved(summary?.fetchedAt) || '—';
    const kp = summary?.kp;
    const kpText =
      kp && Number.isFinite(Number(kp.value))
        ? `Kp ${Number(kp.value).toFixed(1)} · ${kp.level || kp.key}`
        : 'Kp —';
    const meta = [
      kpText,
      t('Events: {n}', { n: summary?.alertCount ?? 0 }),
      t('Updated {time}', { time: updated }),
    ].join(' · ');
    const rows = (Array.isArray(summary?.top) ? summary.top : []).map((a) => ({
      color: kp?.color || '#00e676',
      text: clip(a.headline || a.productId || 'SWPC alert', 68),
      title: [a.productId, formatObserved(a.issueTime)]
        .filter(Boolean)
        .join(' · '),
    }));
    return buildGenericBlock({
      kind: 'space',
      title: t('Space weather'),
      subtitle: 'NOAA SWPC',
      summary,
      meta,
      rows,
      emptyText: t('No active events'),
    });
  };

  const buildSentinelBlock = (summary) => {
    const updated = formatObserved(summary?.fetchedAt) || '—';
    const meta = [t('Events: {n}', { n: summary?.count ?? 0 })];
    if (summary?.upstream) meta.push(`Upstream ${summary.upstream}`);
    meta.push(t('Updated {time}', { time: updated }));
    const rows = (Array.isArray(summary?.top) ? summary.top : []).map((s) => {
      const cloud = Number.isFinite(s.cloudCover)
        ? ` · cloud ${Math.round(s.cloudCover)}%`
        : '';
      return {
        color: SENTINEL_COLOR,
        text: `${s.platform || 'sentinel'} · ${formatObserved(s.datetime) || '—'}${cloud}`,
        title: s.id || '',
      };
    });
    return buildGenericBlock({
      kind: 'sentinel',
      title: t('Sentinel imagery'),
      subtitle: 'Element84 · Copernicus',
      summary,
      meta: meta.join(' · '),
      rows,
      emptyText: t('No active events'),
    });
  };

  const buildCloudBlock = (summary) => {
    const block = hazardBlockShell({
      kind: 'cloud',
      title: t('Cloud imagery'),
      subtitle: 'NOAA GMGSI',
      summary,
    });
    block.append(mk('div', 'ws-hazard-meta', 'IR · WMS 256px · z≤6'));
    return block;
  };

  const buildGfsBlock = (summary) => {
    const block = hazardBlockShell({
      kind: 'gfs',
      title: t('GFS wind field'),
      subtitle: 'NOAA GFS · 1° · 10m wind',
      summary,
    });
    const meta = [
      `run ${formatObserved(summary?.run) || '—'}`,
      `valid ${formatObserved(summary?.time) || '—'}`,
      `vectors ${summary?.arrows ?? 0}`,
      `max ${summary?.maxSpeedMs ?? '—'} m/s`,
    ].join(' · ');
    block.append(mk('div', 'ws-hazard-meta', meta));
    return block;
  };

  const buildCamerasBlock = (summary) => {
    const block = hazardBlockShell({
      kind: 'cameras',
      title: t('Public cameras'),
      subtitle: t('Public webcam catalog'),
      summary,
    });
    const updated = formatObserved(summary?.fetchedAt) || '—';
    const meta = [
      t('Within {km} km: {n}', {
        km: Math.round(summary?.radiusKm ?? 0),
        n: summary?.inRange ?? 0,
      }),
      t('Rendered: {n}', { n: summary?.rendered ?? 0 }),
      t('Updated {time}', { time: updated }),
    ].join(' · ');
    block.append(mk('div', 'ws-hazard-meta', meta));
    const top = Array.isArray(summary?.top) ? summary.top : [];
    if (!top.length) {
      block.append(mk('p', 'ws-hazard-empty', t('No active events')));
    } else {
      const list = mk('ul', 'ws-hazard-list');
      for (const cam of top) {
        const li = mk('li', 'ws-hazard-item');
        const dot = mk('i', 'ws-hazard-dot');
        dot.style.background = cam.feed_url ? '#38bdf8' : '#64748b';
        dot.setAttribute('aria-hidden', 'true');
        const dist = Number.isFinite(cam.distanceKm)
          ? ` · ${cam.distanceKm} km`
          : '';
        const btn = mk(
          'button',
          'ws-cam-btn',
          `${cam.name}${cam.city ? ` · ${cam.city}` : ''}${dist}`,
        );
        btn.type = 'button';
        btn.title = cam.source || cam.name;
        btn.addEventListener('click', () => cameraLayer.openCamera(cam));
        li.append(dot, btn);
        list.append(li);
      }
      block.append(list);
    }
    if (
      Array.isArray(summary?.pendingRegions) &&
      summary.pendingRegions.length
    ) {
      block.append(
        mk(
          'p',
          'ws-hazard-note',
          t('Pending sources: {list}', {
            list: summary.pendingRegions.join(', '),
          }),
        ),
      );
    }
    return block;
  };

  const buildBlocks = (current, wx, camState) => {
    const blocks = [];
    if (current?.earthquakes?.active && current.earthquakes.summary) {
      blocks.push(buildQuakeBlock(current.earthquakes.summary));
    }
    if (current?.sigmet?.active && current.sigmet.summary) {
      blocks.push(buildSigmetBlock(current.sigmet.summary));
    }
    if (current?.fires?.active && current.fires.summary) {
      blocks.push(buildFiresBlock(current.fires.summary));
    }
    if (current?.alerts?.active && current.alerts.summary) {
      blocks.push(buildAlertsBlock(current.alerts.summary));
    }
    if (current?.ioda?.active && current.ioda.summary) {
      blocks.push(buildIodaBlock(current.ioda.summary));
    }
    if (current?.space?.active && current.space.summary) {
      blocks.push(buildSpaceBlock(current.space.summary));
    }
    if (current?.sentinel?.active && current.sentinel.summary) {
      blocks.push(buildSentinelBlock(current.sentinel.summary));
    }
    if (wx.cloud.active && wx.cloud.summary) {
      blocks.push(buildCloudBlock(wx.cloud.summary));
    }
    if (wx.gfs.active && wx.gfs.summary) {
      blocks.push(buildGfsBlock(wx.gfs.summary));
    }
    if (camState.cameras.active && camState.cameras.summary) {
      blocks.push(buildCamerasBlock(camState.cameras.summary));
    }
    return blocks;
  };

  return { buildBlocks };
}
