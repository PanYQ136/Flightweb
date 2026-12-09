/**
 * Create the poll interval only when the app is allowed to run and no timer is
 * already owned. Extracted as a pure seam so unit tests can prove that aborted
 * controllers and existing handles never create a second interval.
 *
 * @param {object} options
 * @param {AbortController|null} options.controller
 * @param {*} options.timer
 * @param {Function} options.pump
 * @param {number} options.refreshMs
 * @param {boolean} [options.allowed]
 * @param {Function} [options.createInterval]
 * @returns {*}
 */
export function ensureTimerOnce({
  controller,
  timer,
  pump,
  refreshMs,
  allowed = true,
  createInterval = setInterval,
}) {
  if (!allowed || !controller?.signal || controller.signal.aborted) {
    return timer;
  }
  if (timer != null) return timer;
  return createInterval(pump, refreshMs);
}
