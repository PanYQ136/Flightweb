/**
 * 统一功能按钮果冻反馈。
 *
 * 不逐个改按钮工厂：在 document 上捕获 pointerdown / Enter / Space，
 * 给最近的 button 重新挂一次 `gev-jelly`。CSS 用独立的 `scale` 长属性做
 * 压缩-回弹，不覆盖按钮已有的 transform（例如位置微调），也不会改动点击语义。
 */

const JELLY_CLASS = 'gev-jelly';
const JELLY_ANIMATION = 'gev-button-jelly';

function jellyButton(button) {
  if (
    !button ||
    button.disabled ||
    button.getAttribute?.('aria-disabled') === 'true'
  )
    return;
  // 重新挂类并强制读一次布局，连续快速点击也能重新播放。
  button.classList.remove(JELLY_CLASS);
  void button.offsetWidth;
  button.classList.add(JELLY_CLASS);
}

/**
 * @param {Document} [doc]
 * @returns {() => void} 解绑函数
 */
export function installButtonJelly(doc = globalThis.document) {
  if (!doc?.addEventListener) return () => {};

  const onPointerDown = (event) => {
    if (event.button !== 0) return;
    jellyButton(event.target?.closest?.('button'));
  };
  const onKeyDown = (event) => {
    if (event.repeat || (event.key !== 'Enter' && event.key !== ' ')) return;
    jellyButton(event.target?.closest?.('button'));
  };
  const onAnimationEnd = (event) => {
    if (event.animationName !== JELLY_ANIMATION) return;
    event.target?.closest?.('button')?.classList.remove(JELLY_CLASS);
  };

  doc.addEventListener('pointerdown', onPointerDown, true);
  doc.addEventListener('keydown', onKeyDown, true);
  doc.addEventListener('animationend', onAnimationEnd, true);
  return () => {
    doc.removeEventListener('pointerdown', onPointerDown, true);
    doc.removeEventListener('keydown', onKeyDown, true);
    doc.removeEventListener('animationend', onAnimationEnd, true);
  };
}
