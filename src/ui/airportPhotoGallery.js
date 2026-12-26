/**
 * 机场详情卡照片画廊：横向滑动、拖拽、前后按钮与键盘切换。
 * 返回一个清理函数；没有画廊或只有一张照片时返回 null。
 *
 * @param {HTMLElement} body
 * @returns {(() => void) | null}
 */
export function bindAirportPhotoGallery(body) {
  const gallery = body.querySelector('.ad-photo.has-gallery');
  if (!gallery) return null;
  const track = gallery.querySelector('.ad-photo-track');
  const slides = track ? [...track.querySelectorAll('.ad-photo-slide')] : [];
  if (!track || slides.length < 2) return null;
  const count = gallery.querySelector('.ad-photo-count');
  const caption = gallery.querySelector('.ad-photo-credit-line');
  const prev = gallery.querySelector('.ad-photo-prev');
  const next = gallery.querySelector('.ad-photo-next');
  let index = 0;
  let drag = null;
  let rafId = 0;

  const paint = () => {
    if (count) count.textContent = `${index + 1} / ${slides.length}`;
    if (caption) caption.textContent = slides[index]?.dataset.credit || '';
  };
  const update = () => {
    const width = track.clientWidth || 1;
    const visible = Math.max(
      0,
      Math.min(slides.length - 1, Math.round(track.scrollLeft / width)),
    );
    if (visible === index) return;
    index = visible;
    paint();
  };
  const goTo = (target) => {
    const bounded = Math.max(0, Math.min(slides.length - 1, target));
    track.scrollTo({ left: bounded * track.clientWidth, behavior: 'smooth' });
  };
  const onScroll = () => {
    if (rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      update();
    });
  };
  const onPrev = () => goTo(index - 1);
  const onNext = () => goTo(index + 1);
  const onPointerDown = (event) => {
    if (event.pointerType !== 'mouse' || event.button !== 0) return;
    drag = { x: event.clientX, left: track.scrollLeft };
    track.classList.add('is-dragging');
    try {
      track.setPointerCapture(event.pointerId);
    } catch {
      /* pointer capture is optional */
    }
  };
  const onPointerMove = (event) => {
    if (!drag) return;
    event.preventDefault();
    track.scrollLeft = drag.left - (event.clientX - drag.x);
  };
  const onPointerEnd = () => {
    if (!drag) return;
    drag = null;
    track.classList.remove('is-dragging');
    goTo(Math.round(track.scrollLeft / (track.clientWidth || 1)));
  };
  const onKey = (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    goTo(index + (event.key === 'ArrowLeft' ? -1 : 1));
  };

  track.addEventListener('scroll', onScroll, { passive: true });
  track.addEventListener('pointerdown', onPointerDown);
  track.addEventListener('pointermove', onPointerMove);
  track.addEventListener('pointerup', onPointerEnd);
  track.addEventListener('pointercancel', onPointerEnd);
  track.addEventListener('keydown', onKey);
  prev?.addEventListener('click', onPrev);
  next?.addEventListener('click', onNext);
  paint();

  return () => {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    track.removeEventListener('scroll', onScroll);
    track.removeEventListener('pointerdown', onPointerDown);
    track.removeEventListener('pointermove', onPointerMove);
    track.removeEventListener('pointerup', onPointerEnd);
    track.removeEventListener('pointercancel', onPointerEnd);
    track.removeEventListener('keydown', onKey);
    prev?.removeEventListener('click', onPrev);
    next?.removeEventListener('click', onNext);
  };
}
