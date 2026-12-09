/**
 * @module worldOverlay/activity
 * @description Per-frame paint-work and animation activity probes for the
 * shared world-overlay host. Extracted mechanically from worldOverlay.js.
 */

import { state } from './state.js';
import { sourceActive } from './cohorts.js';
import { nowMs } from '../worldOverlayPrimitives.js';
import { LABEL_ARBITER_TIMING } from '../../view/labelArbiter.js';

export function activeEntryCount() {
  let count = 0;
  for (let i = 0; i < state._sourceList.length; i++) {
    const source = state._sourceList[i];
    if (sourceActive(source)) count += source.entries.size;
  }
  return count;
}

export function activeFadeCount(timestamp) {
  let count = 0;
  for (let d = 0; d < state._domainList.length; d++) {
    const arbiter = state._domainList[d].arbiter;
    const stateCount = arbiter.activeStateCount();
    for (let i = 0; i < stateCount; i++) {
      const entryState = arbiter.activeStateAt(i);
      if (entryState.selected) {
        if (
          timestamp - entryState.enterStartedAt <
          LABEL_ARBITER_TIMING.fadeInMs
        )
          count++;
      } else if (
        timestamp - entryState.exitStartedAt <
        LABEL_ARBITER_TIMING.fadeOutMs
      ) {
        count++;
      }
    }
  }
  return count;
}

// C-15: expire finished leader reveals from the per-source animation index.
// The sweep timestamp lives at module scope so the Map#forEach callback is a
// single named function instead of a per-frame closure allocation.
let _leaderAnimSweepNow = 0;
function expireLeaderAnimation(endAt, entryId, anims) {
  if (endAt <= _leaderAnimSweepNow) anims.delete(entryId);
}

export function activeLeaderAnimationCount(timestamp) {
  _leaderAnimSweepNow = timestamp;
  let count = 0;
  for (let i = 0; i < state._sourceList.length; i++) {
    const source = state._sourceList[i];
    if (!sourceActive(source)) continue;
    source.leaderAnims.forEach(expireLeaderAnimation);
    count += source.leaderAnims.size;
  }
  return count;
}

export function overlayHasPaintWork(timestamp = nowMs()) {
  if (activeEntryCount() > 0) return true;
  if (!state._solveDirty) return activeFadeCount(timestamp) > 0;
  for (let d = 0; d < state._domainList.length; d++) {
    if (state._domainList[d].arbiter.states.size > 0) return true;
  }
  return false;
}
