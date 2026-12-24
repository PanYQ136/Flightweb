/**
 * Production loads Cesium through a tiny module boot shim (see
 * vite.config.js) that publishes the official ESM build as `globalThis.Cesium`
 * and dispatches `cesium-runtime-ready` / `cesium-runtime-error`. The app
 * modules that import `cesium` are evaluated only after this gate resolves, so
 * a slow or blocked runtime cannot leave a partially initialized Viewer.
 *
 * The classic `Cesium.js` script path is still recognized for compatibility.
 * Dev serves the package through Vite's module graph, not a global, so the
 * gate is a no-op there.
 */
export function waitForCesiumRuntime({
  timeoutMs = 30_000,
  intervalMs = 50,
  win = globalThis,
} = {}) {
  if (win.Cesium) return Promise.resolve(win.Cesium);
  if (import.meta.env?.DEV) return Promise.resolve(null);
  if (win.__cesiumRuntimeError)
    return Promise.reject(new Error('Cesium runtime script failed to load'));

  const script = win.document?.querySelector(
    'script[data-cesium-runtime], script[src*="/Cesium.js"]',
  );
  if (!script) {
    return Promise.reject(new Error('Cesium runtime script tag not found'));
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearInterval(poll);
      clearTimeout(timeout);
      script.removeEventListener('load', onLoad);
      script.removeEventListener('error', onError);
      win.removeEventListener?.('cesium-runtime-ready', onReady);
      win.removeEventListener?.('cesium-runtime-error', onRuntimeError);
    };
    const finish = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(win.Cesium);
    };
    const onLoad = () => {
      // A module boot script's `load` fires before its dynamic import resolves,
      // so only settle here when the global is already present; otherwise keep
      // waiting for `cesium-runtime-ready` / polling / timeout.
      if (win.Cesium) finish();
    };
    const onReady = () => {
      if (win.Cesium) finish();
    };
    const onError = () =>
      finish(new Error('Cesium runtime script failed to load'));
    const onRuntimeError = () =>
      finish(new Error('Cesium runtime script failed to load'));
    const poll = setInterval(() => {
      if (win.__cesiumRuntimeError) onRuntimeError();
      else if (win.Cesium) finish();
    }, intervalMs);
    const timeout = setTimeout(
      () =>
        finish(new Error(`Cesium runtime did not load within ${timeoutMs} ms`)),
      timeoutMs,
    );
    script.addEventListener('load', onLoad, { once: true });
    script.addEventListener('error', onError, { once: true });
    win.addEventListener?.('cesium-runtime-ready', onReady);
    win.addEventListener?.('cesium-runtime-error', onRuntimeError);
  });
}
