/**
 * Lazy facade for the flight detail card.
 *
 * The app shell only needs `update/setOnClose/dispose` + state getters, so the
 * actual DOM controller is loaded on demand. A single in-flight load is shared
 * by all callers; updates before load are buffered (null means explicit close
 * and never triggers loading on its own).
 */

const DEFAULT_LOADER = () => import('../ui/flightDetailCard.js');

export function createLazyFlightDetailCard(options = {}, deps = {}) {
  const {
    loader = DEFAULT_LOADER,
    preload = false,
    onError = (err) =>
      console.warn('[flightDetailCard] lazy load failed:', err),
  } = deps;

  let instance = null;
  let loadPromise = null;
  let disposed = false;
  let pendingDetail = undefined; // undefined=从未 update；null=明确关闭
  let hasPendingOnClose = false;
  let pendingOnClose = null;

  function ensureLoaded() {
    if (disposed) return Promise.resolve(null);
    if (instance) return Promise.resolve(instance);
    if (loadPromise) return loadPromise;

    loadPromise = Promise.resolve()
      .then(() => loader())
      .then((mod) => {
        if (disposed) return null;

        const factory = mod?.createFlightDetailCard;
        if (typeof factory !== 'function') {
          throw new Error('createFlightDetailCard export not found');
        }

        instance = factory(options);

        if (hasPendingOnClose) {
          const cb = pendingOnClose;
          hasPendingOnClose = false;
          pendingOnClose = null;
          instance.setOnClose(cb);
        }

        if (disposed) return null;

        if (pendingDetail !== undefined) {
          const detailToReplay = pendingDetail;
          pendingDetail = undefined;
          instance.update(detailToReplay);
        }

        return instance;
      })
      .catch((err) => {
        loadPromise = null;
        if (!disposed) onError(err);
        return null;
      });

    return loadPromise;
  }

  if (preload) void ensureLoaded();

  return {
    update(detail) {
      if (disposed) return;
      if (instance) {
        instance.update(detail);
        return;
      }
      pendingDetail = detail;
      if (detail !== null || loadPromise) void ensureLoaded();
    },

    setOnClose(fn) {
      if (disposed) return;
      if (instance) instance.setOnClose(fn);
      else {
        hasPendingOnClose = true;
        pendingOnClose = fn;
      }
    },

    get expanded() {
      return instance ? Boolean(instance.expanded) : false;
    },

    get folded() {
      return instance ? Boolean(instance.folded) : false;
    },

    get visible() {
      return instance ? Boolean(instance.visible) : false;
    },

    whenReady() {
      return ensureLoaded();
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      pendingDetail = undefined;
      hasPendingOnClose = false;
      pendingOnClose = null;
      if (instance) {
        instance.dispose();
        instance = null;
      }
    },
  };
}
