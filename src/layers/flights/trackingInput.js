/**
 * 航班跟踪的画布点击拾取、键盘 Esc 与跨图层 trackedEntityChanged 监听。
 * 回调动作由 tracking.js 注入，不回引 tracking.js。
 */
import * as Cesium from 'cesium';
import {
  bindTrackingClickGesture,
  isTrackingSelectionGesture,
  isTrackingClickGesture,
} from '../../view/trackingClickGesture.js';

export function createTrackingInput({ flightState, services, trail, actions }) {
  const { resolvePickId, isOwnedByOtherLayer, pickContact } = services.picking;

  /**
   * Global keydown handler — Escape deselects the tracked flight.
   *
   * R1：键盘 Esc 归「当前最上层」所有。搜索框/下拉/可编辑元素先消费的事件
   * （preventDefault 或已阻止冒泡）不得再取消航班跟踪。
   * @param {KeyboardEvent} e
   */
  function _onKeyDown(e) {
    if (e.key !== 'Escape') return;
    if (e.defaultPrevented) return;
    const target = e.target;
    const editable = target?.closest?.(
      'input, select, textarea, [contenteditable=""], [contenteditable="true"]',
    );
    if (editable) return;
    if (!flightState.tracking.icao) return;
    actions._cancelPendingTrackingRestore();
    actions._clearTracking(false, { origin: 'user' });
  }

  /**
   * Install a LEFT_CLICK handler on the scene canvas for flight selection.
   * Idempotent — returns immediately if a handler is already installed.
   *
   * @param {Cesium.Viewer} viewer
   */
  function _installClickHandler(viewer) {
    if (flightState._clickHandler) return;

    if (!flightState.tracking.entityChangedRemove) {
      flightState.tracking.entityChangedRemove =
        viewer.trackedEntityChanged.addEventListener(() => {
          if (
            flightState.tracking.icao &&
            flightState._viewer &&
            flightState._viewer.trackedEntity &&
            flightState._viewer.trackedEntity !== flightState.tracking.entity &&
            flightState.tracking.scrub?.active !== true
          ) {
            actions._clearTracking(true, {
              origin:
                flightState._viewer.trackedEntity?.gevSelectionOrigin ||
                'programmatic',
            });
          }
        });
    }

    flightState._clickHandler = new Cesium.ScreenSpaceEventHandler(
      viewer.scene.canvas,
    );
    trail.scrub.attachInput();
    bindTrackingClickGesture(flightState._clickHandler, (click, gesture) => {
      if (viewer.__mapMeasurePicking) return;
      if (!isTrackingSelectionGesture(gesture)) return;
      if (document.body.classList.contains('cockpit-mode')) return;
      if (
        typeof flightState.tracking.scrub?.consumeClick === 'function' &&
        flightState.tracking.scrub.consumeClick()
      )
        return;
      const picked = pickContact
        ? pickContact(viewer.scene, click.position)
        : viewer.scene.pick(click.position);

      if (picked) {
        if (picked.id === flightState.tracking.entity) return;

        if (flightState.tracking.icao) {
          const rawPick =
            typeof picked.id === 'string' ? picked.id : picked.primitive?.id;
          if (
            picked.primitive === flightState.tracking.model ||
            rawPick === flightState.tracking.icao
          )
            return;
        }

        const billboard = picked.primitive;
        if (
          billboard &&
          billboard.id &&
          flightState.fleetView.billboards.has(billboard.id)
        ) {
          actions._cancelPendingTrackingRestore();
          actions._trackFlight(billboard.id, { origin: 'user' });
          return;
        }
        if (
          picked.id &&
          typeof picked.id === 'string' &&
          flightState.fleetView.billboards.has(picked.id)
        ) {
          actions._cancelPendingTrackingRestore();
          actions._trackFlight(picked.id, { origin: 'user' });
          return;
        }
      }

      // A pick that belongs to a sibling layer (satellite,
      // vessel, station, CCTV camera…) is not "empty space" — leave tracking
      // alone and let that layer handle it. resolvePickId String()-coerces the
      // heterogeneous pick ids (numeric NORAD ids, AIS record objects) so the
      // registry predicates can recognize them (H2).
      if (picked) {
        const pickedId = resolvePickId(picked);
        if (pickedId && isOwnedByOtherLayer('flights', pickedId)) return;
      }

      if (!isTrackingClickGesture(gesture)) return;
      if (flightState.tracking.icao) {
        actions._cancelPendingTrackingRestore();
        actions._clearTracking(false, { origin: 'user' });
      }
    });

    document.addEventListener('keydown', _onKeyDown);
  }

  return {
    _onKeyDown,
    _installClickHandler,
  };
}
