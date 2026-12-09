export function createTesting({ flightState }) {
  /** Test hook: drops the per-contact display-floor state (hysteresis + rebuild
   *  cache) so each case starts clean. There is no cross-contact state to reset —
   *  the clamp is per-contact all the way down.
   *
   *  G-2: the other 14 seams this factory used to expose had no consumer in
   *  src/server/test/scripts/tools and were removed rather than relocated. */

  function _clearDisplayFloorStateForTest() {
    flightState._displayFloorState.clear();
  }

  return { _clearDisplayFloorStateForTest };
}
