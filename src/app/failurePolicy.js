/**
 * Classify a failed live snapshot by its HTTP status.
 *
 * A missing status means the request never reached the server (proxy/CORS/
 * offline), so retrying is pointless. 401/403/5xx are fatal too; only
 * transient edge statuses get the fallback streak.
 *
 * Pure module: imported by the composition root and by unit tests without
 * dragging Cesium or the browser into the test process.
 */
export function isFatalStatus(httpStatus) {
  if (httpStatus == null || httpStatus === '') return true;
  const code = Number(httpStatus);
  if (!Number.isFinite(code) || code <= 0) return true;
  return code === 401 || code === 403 || code >= 500;
}
