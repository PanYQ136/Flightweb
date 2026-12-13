/**
 * 详情卡照片灯箱：候选数组、上一张/下一张、灯箱键盘与焦点归还。
 * 只负责 DOM 与图片序号；请求竞态由调用方通过 nextRequest/isCurrent 判断。
 */
export function createFlightDetailCardLightbox({
  doc,
  lightbox,
  photo,
  photoLarge,
  photoCredit,
  photoOpen,
  photoCountMini,
  photoTools,
  photoCountHero,
  photoPrev,
  photoNext,
  t,
}) {
  /** @type {Array<{src:string, photographer:string|null, link:string|null, source:string, registration:string|null}>} */
  let list = [];
  let index = 0;
  let current = null;
  let returnFocus = null;
  let requestSeq = 0;

  const setCredit = (entry, target = photoCredit) => {
    if (!entry) {
      target.hidden = true;
      target.removeAttribute('href');
      target.textContent = '';
      return;
    }
    const source = entry.source || 'Planespotters';
    const author = entry.photographer
      ? `© ${entry.photographer} · ${source}`
      : source;
    target.textContent = author;
    target.hidden = false;
    if (entry.link) {
      target.href = entry.link;
      target.title = t('Open original photo');
    } else {
      target.removeAttribute('href');
      target.removeAttribute('title');
    }
  };

  const updateChrome = () => {
    const total = list.length;
    const active = current?.src ? index + 1 : 0;
    const label = total > 1 && active ? `${active} / ${total}` : '';
    if (photoCountMini) {
      photoCountMini.textContent = label;
      photoCountMini.hidden = total < 2;
    }
    if (photoTools) photoTools.hidden = total < 2;
    if (photoCountHero) photoCountHero.textContent = label;
    if (photoPrev) photoPrev.disabled = total < 2;
    if (photoNext) photoNext.disabled = total < 2;
    const aria =
      total > 1 && active
        ? `${t('Aircraft photo')} ${active} / ${total}`
        : null;
    if (aria) {
      photoOpen?.setAttribute('aria-label', aria);
      photoLarge.setAttribute('aria-label', aria);
    } else {
      photoOpen?.setAttribute('aria-label', 'Open photo');
      photoLarge.removeAttribute('aria-label');
    }
  };

  const showAt = (nextIndex) => {
    const entry = list[nextIndex];
    if (entry?.src) {
      index = nextIndex;
      current = entry;
      photo.src = entry.src;
      photoLarge.src = entry.src;
      photoLarge.classList.remove('is-placeholder');
      setCredit(entry);
    } else {
      index = nextIndex;
      current = null;
      photo.removeAttribute('src');
      photo.classList.add('is-placeholder');
      photoLarge.removeAttribute('src');
      photoLarge.classList.add('is-placeholder');
      setCredit(null);
    }
    updateChrome();
  };

  const parts = {
    box: lightbox,
    img: lightbox.querySelector('.fd-lightbox-img'),
    credit: lightbox.querySelector('.fd-lightbox-credit'),
    count: lightbox.querySelector('.fd-lightbox-count'),
    close: lightbox.querySelector('.fd-lightbox-close'),
    prev: lightbox.querySelector('.fd-lightbox-prev'),
    next: lightbox.querySelector('.fd-lightbox-next'),
  };

  const paint = () => {
    updateChrome();
    if (lightbox.hidden) return;
    const entry = list[index] || current;
    if (!entry?.src) {
      parts.img.removeAttribute('src');
      parts.credit.hidden = true;
      parts.count.textContent = '';
      return;
    }
    parts.img.src = entry.src;
    parts.img.alt = photoLarge.alt || t('Aircraft photo');
    setCredit(entry, parts.credit);
    parts.count.textContent = `${index + 1} / ${list.length || 1}`;
    parts.prev.disabled = list.length < 2;
    parts.next.disabled = list.length < 2;
  };

  function open() {
    if (!current?.src) return;
    returnFocus = doc.activeElement;
    lightbox.hidden = false;
    parts.box.classList.add('is-open');
    paint();
    parts.close.focus();
  }

  function close() {
    if (lightbox.hidden) return;
    lightbox.hidden = true;
    parts.box.classList.remove('is-open');
    parts.img.removeAttribute('src');
    if (returnFocus?.focus) returnFocus.focus();
    returnFocus = null;
  }

  const step = (delta) => {
    if (list.length < 2) return;
    index = (index + delta + list.length) % list.length;
    showAt(index);
    paint();
  };

  const advance = () => {
    requestSeq++;
    index += 1;
    if (index >= list.length) {
      index = list.length;
      showAt(index);
      return;
    }
    showAt(index);
  };

  const onKey = (event) => {
    if (lightbox.hidden) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      step(-1);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      step(1);
    }
  };

  let swipe = null;
  let suppressClick = false;
  const bindSwipe = (element) => {
    if (!element) return;
    element.addEventListener('pointerdown', (event) => {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      swipe = { x: event.clientX, y: event.clientY };
      try {
        element.setPointerCapture(event.pointerId);
      } catch {
        /* pointer capture is optional */
      }
    });
    element.addEventListener('pointermove', (event) => {
      if (!swipe) return;
      if (
        Math.abs(event.clientX - swipe.x) > Math.abs(event.clientY - swipe.y)
      ) {
        event.preventDefault();
      }
    });
    element.addEventListener('pointerup', (event) => {
      if (!swipe) return;
      const dx = event.clientX - swipe.x;
      const dy = event.clientY - swipe.y;
      swipe = null;
      if (Math.abs(dx) < 30 || Math.abs(dx) <= Math.abs(dy) * 1.2) return;
      suppressClick = true;
      step(dx < 0 ? 1 : -1);
      setTimeout(() => {
        suppressClick = false;
      }, 0);
    });
    element.addEventListener('pointercancel', () => {
      swipe = null;
    });
  };
  bindSwipe(photoOpen);
  bindSwipe(photoLarge);

  const openFromClick = (event) => {
    if (suppressClick) {
      event.preventDefault();
      event.stopPropagation();
      suppressClick = false;
      return;
    }
    open();
  };

  parts.close.addEventListener('click', close);
  parts.prev.addEventListener('click', () => step(-1));
  parts.next.addEventListener('click', () => step(1));
  photoPrev?.addEventListener('click', () => step(-1));
  photoNext?.addEventListener('click', () => step(1));
  lightbox.addEventListener('click', (event) => {
    if (event.target === lightbox) close();
  });
  doc.addEventListener('keydown', onKey);
  photoOpen?.addEventListener('click', openFromClick);
  photoLarge.addEventListener('click', openFromClick);
  photoLarge.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      open();
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      step(-1);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      step(1);
    }
  });
  photo.addEventListener('error', advance);
  photo.addEventListener('load', () => {
    if (photo.naturalWidth <= 1 || photo.naturalHeight <= 1) {
      advance();
      return;
    }
    photo.classList.remove('is-placeholder');
  });
  photoLarge.addEventListener('error', () => {
    photoLarge.removeAttribute('src');
    photoLarge.classList.add('is-placeholder');
  });
  photoLarge.addEventListener('load', () => {
    if (photoLarge.naturalWidth <= 1 || photoLarge.naturalHeight <= 1) {
      photoLarge.removeAttribute('src');
      photoLarge.classList.add('is-placeholder');
      return;
    }
    photoLarge.classList.remove('is-placeholder');
  });

  return {
    get requestSeq() {
      return requestSeq;
    },
    nextRequest() {
      return ++requestSeq;
    },
    isCurrent(seq) {
      return seq === requestSeq;
    },
    reset() {
      list = [];
      index = 0;
      current = null;
      close();
      photo.removeAttribute('src');
      photo.classList.remove('is-placeholder');
      photoLarge.removeAttribute('src');
      photoLarge.classList.remove('is-placeholder');
      photoCredit.hidden = true;
      photoCredit.removeAttribute('href');
      photoCredit.textContent = '';
      updateChrome();
    },
    setEntries(entries) {
      list = Array.isArray(entries) ? entries : [];
      index = 0;
      current = null;
      showAt(0);
    },
    open,
    close,
    dispose() {
      doc.removeEventListener('keydown', onKey);
    },
  };
}
