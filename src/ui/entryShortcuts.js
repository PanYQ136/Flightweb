/**
 * 主界面入口快捷键：T 切换追踪目标的 TR-3B 彩蛋，C 切换驾驶舱模式。
 * 从 main.js 提取，保持既有 keydown 语义与 pagehide 释放契约。
 */
export function installEntryShortcuts({
  win = globalThis.window,
  doc = globalThis.document,
  flightsLayer,
  toggleTr3b,
}) {
  let cockpitOn = doc?.body?.classList?.contains('cockpit-mode') ?? false;
  const onEntryKey = (event) => {
    const tag = event.target?.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    const key = String(event.key || '').toLowerCase();
    if (key === 't') {
      const id = flightsLayer?.getTrackedSubject?.()?.id;
      if (id) {
        toggleTr3b?.(id);
        // P3-2：立即刷新已跟随标签/卡片，不等下一次快照更新。
        flightsLayer.refreshTr3b?.(id);
      }
      return;
    }
    if (key === 'c') {
      cockpitOn = !cockpitOn;
      doc.body.classList.toggle('cockpit-mode', cockpitOn);
      win.dispatchEvent(
        new win.CustomEvent('gev:cockpit-mode-changed', {
          detail: {
            active: cockpitOn,
            on: cockpitOn,
            subjectId: flightsLayer?.getTrackedSubject?.()?.id || null,
          },
        }),
      );
    }
  };
  win.addEventListener('keydown', onEntryKey);
  return {
    isCockpitOn: () => cockpitOn,
    dispose() {
      win.removeEventListener('keydown', onEntryKey);
    },
  };
}
