/**
 * 设置面板三 Tab（常规 / 画质 / 地形）切换与键盘导航
 * （从 dockExtras/events.js 提取，保持 aria-selected / roving tabindex 语义）。
 */
export function createSettingsTabs({
  tabs,
  panels,
  panel,
  indicator,
  qualityPageUi,
  updateStatus,
  updateTerrain,
}) {
  const setActiveTab = (index, { focusTab = false } = {}) => {
    if (!tabs[index] || index < 0 || index >= tabs.length) return;
    tabs.forEach((tab, i) => {
      const selected = i === index;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
      panels[i].hidden = !selected;
    });
    panel.classList.toggle('is-quality-page', index === 1);
    if (indicator) indicator.style.transform = `translateX(${index * 100}%)`;
    if (index === 1) qualityPageUi?.refresh();
    else if (index === 2) updateTerrain();
    else updateStatus();
    if (focusTab) tabs[index].focus?.();
  };

  const onTabClick = (event) => {
    const index = tabs.indexOf(event.currentTarget);
    if (index >= 0) setActiveTab(index, { focusTab: true });
  };

  const onTabKeyDown = (event) => {
    const index = tabs.indexOf(event.currentTarget);
    if (index < 0) return;
    let next = index;
    switch (event.key) {
      case 'ArrowRight':
        next = (index + 1) % tabs.length;
        break;
      case 'ArrowLeft':
        next = (index - 1 + tabs.length) % tabs.length;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = tabs.length - 1;
        break;
      case 'Enter':
      case ' ':
        break;
      default:
        return;
    }
    event.preventDefault();
    setActiveTab(next, { focusTab: true });
  };

  for (const tab of tabs) {
    tab.addEventListener('click', onTabClick);
    tab.addEventListener('keydown', onTabKeyDown);
  }

  return {
    setActiveTab,
    dispose() {
      for (const tab of tabs) {
        tab.removeEventListener('click', onTabClick);
        tab.removeEventListener('keydown', onTabKeyDown);
      }
    },
  };
}
