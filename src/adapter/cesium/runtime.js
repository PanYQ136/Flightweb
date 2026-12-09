/**
 * Cesium is injected as a classic async script in production (see
 * vite.config.js). The app modules that import `cesium` are evaluated only
 * after this gate resolves, so a slow or blocked runtime cannot leave a
 * partially initialized Viewer.
 *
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

  const script = win.document?.querySelector('script[src*="/Cesium.js"]');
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
    };
    const finish = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(win.Cesium);
    };
    const onLoad = () => {
      if (!win.Cesium)
        finish(new Error('Cesium runtime loaded without exposing Cesium'));
      else finish();
    };
    const onError = () =>
      finish(new Error('Cesium runtime script failed to load'));
    const poll = setInterval(() => {
      if (win.Cesium) finish();
    }, intervalMs);
    const timeout = setTimeout(
      () =>
        finish(new Error(`Cesium runtime did not load within ${timeoutMs} ms`)),
      timeoutMs,
    );
    script.addEventListener('load', onLoad, { once: true });
    script.addEventListener('error', onError, { once: true });
  });
}
