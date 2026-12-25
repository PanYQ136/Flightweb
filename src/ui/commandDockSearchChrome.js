/**
 * 命令坞搜索区的静态 DOM 外壳：输入框、作用域、筛选、结果与状态节点。
 *
 * 只负责建节点和静态无障碍属性，事件、数据与渲染仍由 commandDock 负责，
 * 便于把千行级的命令坞主文件控制在可维护范围内。
 *
 * @param {Document} doc
 * @param {function(string): string} t - i18n 翻译函数
 */
export function createCommandDockSearchChrome(doc, t) {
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
  scopesEl.setAttribute('aria-label', t('Flight search scope'));
  const scopeDefs = [
    ['search', 'All flights'],
    ['recent', 'Recent flights'],
    ['favorites', 'Favorite flights'],
    ['nearby', 'Nearby flights'],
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
  results.setAttribute('aria-label', t('Flight search results'));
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

  return {
    searchWrap,
    input,
    scopesEl,
    scopeDefs,
    scopeButtons,
    filtersEl,
    filterDefs,
    filterButtons,
    searchMeta,
    metaHint,
    clearSaved,
    results,
    status,
    errorBox,
  };
}
