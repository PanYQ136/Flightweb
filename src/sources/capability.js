/** A permanent session capability miss; clients must not schedule background retries. */
export function isUnavailableCapability(value) {
  return (
    value?.code === 'OVERPASS_NOT_CONFIGURED' ||
    value?.unavailable === true ||
    value?.retryable === false
  );
}
