/**
 * D-4：共享 toast 助手。原先 mapControls / commandDock / dockExtras /
 * mapTools / weatherSuite 各自复制同一份 'map-controls-toast' 逻辑，现收口于此。
 *
 * 行为契约（与拆分前逐位一致）：
 *  - 提示条是 body 级浮层 span#map-controls-toast（role=status），由
 *    mapControls 创建并持有；其余组件只按 id 查找复用，找不到则静默跳过。
 *  - 显示 = textContent → hidden=false → 移除 is-on → 强制 reflow → 加回
 *    is-on，用 CSS animation + animationend 自隐，不新增任何定时器。
 */

export const MAP_CONTROLS_TOAST_ID = 'map-controls-toast';

/** 在既有 toast 上播报一条消息；宿主不存在时静默跳过（原各副本同语义）。 */
export function notifyMapControlsToast(msg, doc = globalThis.document) {
  const toast = doc.getElementById(MAP_CONTROLS_TOAST_ID);
  if (!toast) return;
  playToast(toast, msg);
}

/** 显示序列：textContent → hidden=false → 移除 is-on → 强制 reflow → 加回。 */
function playToast(toast, msg) {
  toast.textContent = msg;
  toast.hidden = false;
  toast.classList.remove('is-on');
  // 重启动画（无定时器）：强制 reflow 后加类。
  void toast.offsetWidth;
  toast.classList.add('is-on');
}

/**
 * 创建 toast 本体（仅 mapControls 使用）：animationend 自隐，dispose 时
 * 移除监听与节点。挂载位置由调用方决定（document.body || host）。
 */
export function createMapControlsToast(doc = globalThis.document) {
  const toast = doc.createElement('span');
  toast.id = MAP_CONTROLS_TOAST_ID;
  toast.setAttribute('role', 'status');
  toast.hidden = true;
  const onToastEnd = () => {
    toast.hidden = true;
    toast.classList.remove('is-on');
    // 复位：下一条提示必须从 running 开始，不能继承上一条的暂停态。
    toast.style.animationPlayState = '';
  };
  toast.addEventListener('animationend', onToastEnd);

  /* 016/2A：toast 不接管指针（pointer-events:none，避免挡住地图），所以
     「悬停暂停」改成「你正在操作时暂停」——按下/按键即冻结，松手或停止
     输入 1.5s 后继续走完剩余时长。一次性 setTimeout，dispose 时清掉。 */
  let resumeTimer = 0;
  const showing = () => !toast.hidden && toast.classList.contains('is-on');
  const pause = () => {
    if (!showing()) return;
    if (resumeTimer) {
      clearTimeout(resumeTimer);
      resumeTimer = 0;
    }
    toast.style.animationPlayState = 'paused';
  };
  const scheduleResume = () => {
    if (!showing()) return;
    if (resumeTimer) clearTimeout(resumeTimer);
    resumeTimer = setTimeout(() => {
      resumeTimer = 0;
      toast.style.animationPlayState = 'running';
    }, 1500);
  };
  doc.addEventListener?.('pointerdown', pause, true);
  doc.addEventListener?.('keydown', pause, true);
  doc.addEventListener?.('pointerup', scheduleResume, true);
  doc.addEventListener?.('pointercancel', scheduleResume, true);
  doc.addEventListener?.('keyup', scheduleResume, true);

  return {
    element: toast,
    // 持有者直接操作自己的节点（与原 mapControls 内联实现逐位一致）。
    notify: (msg) => playToast(toast, msg),
    dispose() {
      toast.removeEventListener('animationend', onToastEnd);
      doc.removeEventListener?.('pointerdown', pause, true);
      doc.removeEventListener?.('keydown', pause, true);
      doc.removeEventListener?.('pointerup', scheduleResume, true);
      doc.removeEventListener?.('pointercancel', scheduleResume, true);
      doc.removeEventListener?.('keyup', scheduleResume, true);
      if (resumeTimer) clearTimeout(resumeTimer);
      resumeTimer = 0;
      toast.remove();
    },
  };
}
