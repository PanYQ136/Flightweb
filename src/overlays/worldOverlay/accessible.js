/**
 * @module worldOverlay/accessible
 * @description Accessible action mirror of painted actionable cards. The bus
 * is a reserved capability: subscribers receive the visible target list and
 * can activate a target as its button does. Extracted mechanically from
 * worldOverlay.js.
 */

import { state } from './state.js';
import { t } from '../../i18n/index.js';

/** Publish the action list to every subscriber. */
export function presentActions(next) {
  state._actions = next && Object.freeze(next);
  for (const listener of state._actionsListeners) listener(state._actions);
}

/**
 * Receive the visible map target list now and after every change.
 * @param {(view: ?object) => void} listener
 * @returns {() => void} Unsubscribe.
 */
export function subscribeWorldOverlayActions(listener) {
  state._actionsListeners.add(listener);
  listener(state._actions);
  return () => state._actionsListeners.delete(listener);
}

/**
 * Focus a listed target, as its button does, announcing an accepted focus.
 * @param {object} owner The `owner` of the list the button belongs to.
 * @param {string} key The item's key.
 */
export function activateWorldOverlayAction(owner, key) {
  if (!state._actions || owner !== state._actions.owner) return;
  const item = state._actions.items.find((candidate) => candidate.key === key);
  const activate = state._accessibleActivatorByKey.get(key);
  if (!item || !activate) return;
  const accepted = activate();
  if (accepted !== false && state._actions?.owner === owner) {
    presentActions({
      ...state._actions,
      status: t('Focusing {label}', { label: item.label }),
      announced: state._actions.announced + 1,
    });
  }
}

/**
 * Keep a stable, bounded accessible mirror of currently painted actions.
 * A-3: the signature/items rebuild is lazy — with zero subscribers the bus is
 * a reserved capability, so the per-frame walk and string build are skipped
 * entirely. The first subscriber is primed by `subscribeWorldOverlayActions`
 * and receives the synced list on the next painted frame.
 */
export function syncAccessibleActions() {
  if (!state._actions || state._actionsListeners.size === 0) return;
  state._accessibleActivatorByKey.clear();
  const items = [];
  for (let i = state._hitRectCount - 1; i >= 0; i--) {
    const rect = state._hitRects[i];
    const entry = rect.entry;
    if (!entry?.accessibilityLabel || typeof entry.activate !== 'function')
      continue;
    if (state._accessibleActivatorByKey.has(rect.key)) continue;
    state._accessibleActivatorByKey.set(rect.key, entry.activate);
    items.push({
      key: rect.key,
      label: entry.accessibilityLabel,
      selected: entry.selected === true,
    });
  }
  const signature = items
    .map(
      (item) =>
        `${item.key}\u0000${item.label}\u0000${item.selected ? '1' : '0'}`,
    )
    .join('\u0001');
  if (signature === state._accessibilitySignature) return;
  state._accessibilitySignature = signature;
  presentActions({ ...state._actions, items });
}
