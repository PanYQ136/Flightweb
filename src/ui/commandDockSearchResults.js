/**
 * 底栏搜索面板的列表项 DOM 工厂：空态提示与航班结果行（含元信息与收藏星标）。
 * 不持有面板状态；收藏、定位与跟随回调由 `commandDock.js` 注入。
 */

/** @param {number} index */
export function searchResultRowId(index) {
  return `cd-opt-${index}`;
}

/**
 * @param {Document} doc
 * @param {string} message
 * @param {string} [hint]
 */
export function createSearchEmpty(doc, message, hint = '') {
  const none = doc.createElement('div');
  none.className = 'cd-noresult';
  none.textContent = message;
  if (hint) {
    const hintEl = doc.createElement('span');
    hintEl.className = 'cd-hint';
    hintEl.textContent = hint;
    none.appendChild(hintEl);
  }
  return none;
}

/**
 * @param {object} options
 * @param {Document} options.doc
 * @param {object} options.hit
 * @param {number} options.index
 * @param {(key: string, vars?: object) => string} options.t
 * @param {boolean} options.isFavorite
 * @param {(hit: object) => number|null} options.distanceToHit
 * @param {(hit: object) => void} options.onToggleFavorite
 * @param {(hit: object) => void} options.onFollow
 */
export function createSearchResultRow({
  doc,
  hit,
  index,
  t,
  isFavorite,
  distanceToHit,
  onToggleFavorite,
  onFollow,
}) {
  const row = doc.createElement('div');
  row.className = 'cd-result';
  row.id = searchResultRowId(index);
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
  const isFav = !!isFavorite;
  star.textContent = isFav ? '★' : '☆';
  star.setAttribute(
    'aria-label',
    isFav ? t('Remove favorite') : t('Add favorite'),
  );
  star.setAttribute('aria-pressed', String(isFav));
  star.addEventListener('pointerdown', (event) => event.preventDefault());
  star.addEventListener('click', (event) => {
    event.stopPropagation();
    onToggleFavorite(hit);
  });

  row.append(main, meta, star);
  // pointerdown 阻止默认聚焦，点击时输入框不丢焦点。
  row.addEventListener('pointerdown', (event) => event.preventDefault());
  row.addEventListener('click', () => onFollow(hit));
  return row;
}
