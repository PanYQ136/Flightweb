/**
 * Small disposable registry for page/layer lifetime.
 *
 * Adding after disposal runs the disposer immediately, which keeps late
 * callbacks from registering against a dead page.
 */
export function createLifecycleScope() {
  const disposers = new Set();
  let disposed = false;

  function add(dispose) {
    if (typeof dispose !== 'function') return () => {};
    if (disposed) {
      try {
        dispose();
      } catch {
        /* best-effort teardown */
      }
      return () => {};
    }
    disposers.add(dispose);
    return () => {
      if (disposers.delete(dispose)) dispose();
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const disposeOne of [...disposers]) {
      try {
        disposeOne();
      } catch {
        /* keep tearing down the rest */
      }
    }
    disposers.clear();
  }

  return {
    add,
    dispose,
    get disposed() {
      return disposed;
    },
  };
}
