/**
 * 被跟踪目标的航线合理性判定、共享上下文摘要与多行标签模型组装。
 * 无 DOM 副作用，不回引 tracking.js。
 */
import * as Cesium from 'cesium';
import { formatNumber, t } from '../../i18n/index.js';
import { unitLabel } from '../../ui/unitLabels.js';
import { routePlausible } from '../../domain/routePlausible.js';
import { roundHeadingDegrees } from '../../geo/headingDegrees.js';
import { trackedLabelStaleActive } from './policy.js';

export function createTrackingLabels({ flightState, parts, services }) {
  const { refreshTrackedSubjectContext } = services.context;
  const { isTr3b, tr3bTypeLabel } = services.presentation.aircraftPresentation;
  const { trackedLabelModelFromText, refreshTrackedReadout } =
    services.presentation.readout;

  /** Plausibility check anchored to the plane's billboard position (coarse is
   *  fine here — this gates a LABEL, and it must not touch the tracked frame
   *  cache). Missing data → true (never hide what we can't judge). */
  function _routeIsPlausible(icao24, route) {
    const info = flightState.store.records.data.get(icao24);
    const bb = flightState.fleetView.billboards.get(icao24);
    if (!info || !bb || !bb.position) return true;
    const carto = Cesium.Cartographic.fromCartesian(
      bb.position,
      Cesium.Ellipsoid.WGS84,
      flightState._scratchCarto,
    );
    if (!carto) return true;
    return routePlausible({
      latDeg: Cesium.Math.toDegrees(carto.latitude),
      lonDeg: Cesium.Math.toDegrees(carto.longitude),
      altitudeM: info.altitude ?? null,
      verticalRateMps: info.verticalRate ?? null,
      origin: route.origin,
      destination: route.destination,
    });
  }

  /**
   * Describe the selected contact for the shared context slot the voice tools
   * and Cockpit read. Values are the LIVE descriptor, not a selection-time
   * snapshot, so a long follow never narrates a position the plane has left.
   * @param {string} icao24 Contact identity.
   * @returns {object|null} Context metadata, or null when the contact is gone.
   */
  function _contextSubjectMetadata(icao24) {
    const described = parts.queries._describeFlight(icao24);
    if (!described) return null;
    const altFt = Math.round((described.altitudeM || 0) * 3.28084);
    const route =
      described.route && _routeIsPlausible(icao24, described.route)
        ? `${described.route.origin.code} → ${described.route.destination.code}`
        : null;
    return {
      id: icao24,
      layerId: 'flights',
      layerName: 'Live Flights',
      source: flightState.store.feed._lastSource,
      label: parts.queries._contactLabel(
        icao24,
        flightState.store.records.data.get(icao24),
      ),
      latitude: described.latitude,
      longitude: described.longitude,
      // Flat text only: the voice payload compacts properties through a
      // string cleaner that drops nested objects.
      properties: {
        name: parts.queries._contactLabel(
          icao24,
          flightState.store.records.data.get(icao24),
        ),
        operator: described.airline || '',
        callsign: described.callsign || '',
        registration: described.registration || '',
        type: described.typeName || described.typeCode || '',
        altitude: described.onGround
          ? 'on ground'
          : `${altFt.toLocaleString('en-US')} ft`,
        speed: Number.isFinite(described.velocityMps)
          ? `${Math.round(described.velocityMps * 1.944)} kt`
          : '',
        heading: Number.isFinite(described.track)
          ? `${roundHeadingDegrees(described.track)}°`
          : '',
        route: route || '',
        icao24,
        // Honesty cue: the contact is coasting on dead reckoning, so the
        // narrated position/velocity are last-known rather than live.
        // i18n-ignore: voice-context data, English for the model
        status: described.stale ? 'stale (missed polls)' : 'live',
      },
    };
  }

  /** Multi-line tracked presentation text: "CS · FL · kts" + "Airline · Type" +
   *  "ORIG → DEST". */
  function _trackedLabelParts(icao24) {
    const info = flightState.store.records.data.get(icao24);
    if (!info)
      return { text: icao24, segments: [{ text: icao24, dim: false }] };
    const cs = parts.queries._contactLabel(icao24, info);
    const altFt = Math.round((info.altitude || 0) * 3.28084);
    const quantity = (value, unit) =>
      `${formatNumber(value, { useGrouping: false })} ${unitLabel(unit)}`;
    const fl =
      altFt >= 18000 ? `FL${Math.round(altFt / 100)}` : quantity(altFt, 'ft');
    const spd = info.velocity
      ? quantity(Math.round(info.velocity * 1.944), 'kts')
      : '';
    const staleActive = trackedLabelStaleActive({
      missing: Boolean(flightState.store.records.missingPolls.get(icao24)),
      staleVisual: flightState.store.records.isStaleVisual(icao24),
      lastContactEpochMs: info.lastContactEpochMs,
    });
    const stale = staleActive ? t('STALE') : '';
    const tokens = [cs, fl, spd, stale].filter(Boolean);
    const segments = tokens.map((text, i) => ({
      text: i < tokens.length - 1 ? `${text} · ` : text,
      dim: staleActive && spd !== '' && text === spd,
    }));
    const lines = [tokens.join(' · ')];
    const ident = isTr3b(icao24)
      ? tr3bTypeLabel(icao24)
      : [info.airline, info.typeName || info.typeCode]
          .filter(Boolean)
          .join(' · ');
    if (ident) lines.push(ident);
    if (info.route && _routeIsPlausible(icao24, info.route)) {
      lines.push(`${info.route.origin.code} → ${info.route.destination.code}`);
    }
    return { text: lines.join('\n'), segments };
  }

  function _trackedLabelText(icao24) {
    return _trackedLabelParts(icao24).text;
  }

  /** Write the explicit tracked presentation model and refresh its host entry. */
  function _updateTrackedLabelModel(icao24) {
    if (!flightState.tracking.entity || icao24 !== flightState.tracking.icao)
      return;
    const label = _trackedLabelParts(icao24);
    flightState.tracking.entity.gevLabelModel = trackedLabelModelFromText(
      label.text,
      '#39d0ff',
      { titleSegments: label.segments },
    );
    refreshTrackedReadout(flightState.tracking.entity);
    refreshTrackedSubjectContext(_contextSubjectMetadata(icao24));
  }

  return {
    _routeIsPlausible,
    _contextSubjectMetadata,
    _trackedLabelParts,
    _trackedLabelText,
    _updateTrackedLabelModel,
  };
}
