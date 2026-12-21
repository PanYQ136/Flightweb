// @ts-check
// src/geo/geoid.js — bundled EGM96 geoid-undulation lookup.
//
// h = H + N: the globe (Cesium ellipsoid) needs ELLIPSOIDAL height (h);
// most real-world elevation sources (barometric altitude, MSL survey data,
// Caltrans/TfL camera priors) give ORTHOMETRIC height (H, "height above mean
// sea level"). N is the local geoid undulation — the gap between the WGS84
// ellipsoid and the geoid (~mean sea level) surface, ranging roughly
// -106..+85 m worldwide. See docs/plans/2026-07-05-entity-height-datum-fix.md.
//
// Decision rule (task brief): try `egm96-universal` (npm, MIT, embeds the NGA
// EGM96 15' grid) as a lazy dynamic import so its ~2.7 MB grid data-chunk
// never lands in the eager Vite bundle. Only fall back to vendoring the NGA
// grid ourselves if the package fails tests, isn't browser-safe, or bloats
// the eager bundle. `egm96-universal` passed all three checks (see the
// task report), so this file is a thin wrapper around it — no vendored
// fallback was needed.
//
// egm96-universal's `meanSeaLevel(lat, lon)` already returns exactly N in
// metres (relative to WGS84 ellipsoid) with internal longitude
// normalization (wraps to [-180, 180) before the grid lookup), so no extra
// wrap/interpolation logic is needed here.

let egm96Module = null;
let readyPromise = null;

/*
 * Start-up cover gate (perf wave D5).
 *
 * The ~2.7 MB grid used to start downloading the moment a layer enabled,
 * which on a cold start lands inside the window where the entry/Cesium chunks
 * are still competing for bandwidth — the first thing a user on a real
 * network sees is slower because of a grid nothing on screen needs yet. Every
 * caller below is already fire-and-forget (or a late trajectory parse), so the
 * grid can wait until the cover is gone without changing any behaviour.
 *
 * Both gates degrade to "go now" outside a browser (node test runner) and when
 * there is no cover to wait for, so `ensureGeoidReady()` keeps its documented
 * "resolves once the grid is available" contract everywhere.
 */
const STARTUP_REVEAL_EVENT = 'gev:startup-revealed';
/** If the reveal event never arrives (cover removed by other code), unblock. */
const REVEAL_FALLBACK_MS = 8000;
/** Idle callback ceiling, so a busy-but-visible page still gets the grid. */
const IDLE_TIMEOUT_MS = 2000;

function whenStartupRevealed() {
  if (typeof window === 'undefined' || typeof document === 'undefined')
    return Promise.resolve();
  if (/** @type {any} */ (window).__gevStartupRevealed === true)
    return Promise.resolve();
  const cover = document.getElementById?.('loading-screen');
  // No cover, or it is already on its way out: nothing to yield to.
  if (!cover || cover.classList?.contains('hidden')) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    let timer;
    const done = () => {
      if (settled) return;
      settled = true;
      window.removeEventListener?.(STARTUP_REVEAL_EVENT, done);
      if (timer !== undefined) clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(done, REVEAL_FALLBACK_MS);
    window.addEventListener?.(STARTUP_REVEAL_EVENT, done, { once: true });
  });
}

function whenBrowserIdle() {
  if (
    typeof window === 'undefined' ||
    typeof window.requestIdleCallback !== 'function'
  )
    return Promise.resolve();
  return new Promise((resolve) => {
    window.requestIdleCallback(() => resolve(), { timeout: IDLE_TIMEOUT_MS });
  });
}

/**
 * Lazily loads the 1° EGM96 grid (dynamic import — code-split by Vite so the
 * ~174 KB generated module stays out of the eager main bundle). Safe to call
 * many times; the underlying import only happens once and subsequent calls
 * resolve immediately from the cached promise.
 *
 * 1° is deliberate: the grid is only used for MSL↔WGS84 display conversion,
 * where centimetre-level geoid precision is invisible. It replaces the 2.77 MB
 * 15′ package chunk and keeps the cold-start/weak-network path small.
 *
 * The import itself is deferred past the start-up cover and into an idle
 * slice (perf wave D5) so it never competes with the first-paint chunks.
 * @returns {Promise<void>}
 */
export async function ensureGeoidReady() {
  if (!readyPromise) {
    readyPromise = whenStartupRevealed()
      .then(whenBrowserIdle)
      .then(() => import('./egm96-1deg.js'))
      .then((mod) => {
        egm96Module = createGrid(mod.EGM96_1DEG);
      })
      // A failed chunk load (offline start, deploy that dropped the old hash,
      // transient 5xx) must not be terminal: caching the rejected promise would
      // re-throw the same failure for the rest of the session. Drop it so the
      // next caller starts a real retry.
      .catch((error) => {
        readyPromise = null;
        throw error;
      });
  }
  return readyPromise;
}

/** Decode the generated base64 int16 grid once. */
function createGrid(spec) {
  const { rows, cols, data } = spec;
  const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
  if (bytes.length !== rows * cols * 2) {
    throw new Error('geoid.js: EGM96 grid byte length mismatch');
  }
  const view = new DataView(bytes.buffer);
  const values = new Int16Array(rows * cols);
  for (let i = 0; i < values.length; i++) {
    values[i] = view.getInt16(i * 2, false);
  }
  return { rows, cols, values };
}

/** Bilinear sample of the 1° grid; N in metres. */
function sampleGrid(grid, latDeg, lonDeg) {
  const { rows, cols, values } = grid;
  const lat = Math.max(-90, Math.min(90, Number(latDeg) || 0));
  // Row 0 = 90N, row 180 = 90S. Clamp the top row so bottomRow exists at -90.
  const topRow = Math.min(rows - 2, Math.floor(90 - lat));
  const bottomRow = topRow + 1;
  const topProp = Math.max(0, Math.min(1, 90 - lat - topRow));
  // Normalize longitude to [0, 360) with 0 = 180W; col 359 = 179E.
  const lon = ((Number(lonDeg) || 0) + 180) % 360;
  const lonNormalized = (lon + 360) % 360;
  const leftCol = Math.floor(lonNormalized);
  const rightCol = (leftCol + 1) % cols;
  const leftProp = lonNormalized - leftCol;
  const at = (row, col) => values[row * cols + col] / 100;
  const top =
    at(topRow, leftCol) * (1 - leftProp) + at(topRow, rightCol) * leftProp;
  const bottom =
    at(bottomRow, leftCol) * (1 - leftProp) +
    at(bottomRow, rightCol) * leftProp;
  return top * (1 - topProp) + bottom * topProp;
}

/**
 * Geoid undulation N at a given point, in metres, relative to the WGS84
 * ellipsoid (positive = geoid above ellipsoid). Throws if
 * `ensureGeoidReady()` has not resolved yet.
 * @param {number} latDeg
 * @param {number} lonDeg
 * @returns {number}
 */
export function geoidHeight(latDeg, lonDeg) {
  if (!egm96Module) {
    throw new Error(
      'geoid.js: geoidHeight() called before ensureGeoidReady() resolved — ' +
        'await ensureGeoidReady() first.',
    );
  }
  return sampleGrid(egm96Module, latDeg, lonDeg);
}

/**
 * Converts an orthometric (mean-sea-level) height to an ellipsoidal
 * (WGS84 globe-relative) height: h = H + N.
 * @param {number} hMslM - orthometric height in metres (height above MSL)
 * @param {number} latDeg
 * @param {number} lonDeg
 * @returns {number} ellipsoidal height in metres
 */
export function orthometricToEllipsoidal(hMslM, latDeg, lonDeg) {
  return hMslM + geoidHeight(latDeg, lonDeg);
}

/**
 * READOUT-ONLY inverse of {@link orthometricToEllipsoidal}: H = h - N.
 *
 * Cesium reports camera and entity heights against the WGS84 ELLIPSOID, but a
 * viewer reads "ALT" as height above mean sea level — so over San Francisco
 * (N ≈ -32 m) a camera sitting 17 m above the SFO deck reports a startling
 * -15 m until the undulation is taken back out.
 *
 * Takes N as an argument instead of calling {@link geoidHeight} itself, so it
 * stays a pure function a display surface can call every tick against a cached
 * cell, and so it degrades safely: a non-finite N (grid still loading, or the
 * lazy import failed) returns the UNCORRECTED height rather than NaN — a
 * readout that is ~30 m off for a beat beats a readout that blanks.
 *
 * This converts the DATUM of a height that is ALREADY ellipsoidal. It must
 * never be applied to a barometric/aviation altitude: those are MSL-referenced
 * already, and subtracting N there would introduce the very error it removes
 * here, sign-flipped.
 *
 * @param {number} hEllipsoidalM - height above the WGS84 ellipsoid, in metres
 * @param {number|null|undefined} geoidUndulationM - N at that point, in metres
 * @returns {number} height above MSL in metres, or the input when N is unknown
 */
export function ellipsoidalToMslDisplayM(hEllipsoidalM, geoidUndulationM) {
  if (!Number.isFinite(hEllipsoidalM)) return hEllipsoidalM;
  if (!Number.isFinite(geoidUndulationM)) return hEllipsoidalM;
  return hEllipsoidalM - geoidUndulationM;
}
