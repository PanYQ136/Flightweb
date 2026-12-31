import { normalizeSquawk } from '../../domain/aircraftEmergency.js';
import {
  admitRecords,
  cleanText,
  coordinates,
  epoch,
  finite,
} from './contract.js';
import { readAdsbVerticalRateFpm } from '../adsbFields.js';
import { SNAPSHOT_STALE_MS } from '../../layers/flights/policy.js';

const openSkyId = (row) =>
  Array.isArray(row) ? cleanText(row[0]).toLowerCase() : '';

/** Normalize the OpenSky state-vector route, including its regional fallback. */
function normalizeOpenSkyAircraft(row) {
  const id = openSkyId(row);
  if (!id || !coordinates(row[6], row[5])) return null;
  return {
    id,
    reference: id,
    latitude: row[6],
    longitude: row[5],
    callsign: cleanText(row[1]),
    originCountry: cleanText(row[2]),
    positionTimeMs: epoch(row[3], 1000),
    contactTimeMs: epoch(row[4], 1000),
    baroAltitudeM: finite(row[7]),
    ellipsoidAltitudeM: finite(row[13]),
    onGround: row[8] === true,
    speedMps: finite(row[9]),
    courseDeg: finite(row[10]),
    verticalRateMps: finite(row[11]),
    category: finite(row[17]),
    typeCode: null,
    registration: null,
    operator: null,
    squawk: normalizeSquawk(row[14]),
    // State vectors carry no ADS-B emergency field; the squawk stands alone.
    emergency: undefined,
  };
}

const readsbId = (row) => cleanText(row?.hex).toLowerCase();

/** Normalize readsb observations. The caller supplies the source snapshot epoch. */
function normalizeReadsbAircraft(row, snapshotTimeMs) {
  const id = readsbId(row);
  const latitude = finite(row?.lat),
    longitude = finite(row?.lon);
  if (!id || !coordinates(latitude, longitude)) return null;
  const baroFt = finite(row.alt_baro),
    geoFt = finite(row.alt_geom);
  const speedKts = finite(row.gs),
    rateFtMin = readAdsbVerticalRateFpm(row);
  const seen = finite(row.seen),
    seenPos = finite(row.seen_pos);
  return {
    id,
    reference: id,
    latitude,
    longitude,
    callsign: cleanText(row.flight),
    originCountry: null,
    positionTimeMs:
      snapshotTimeMs == null ? null : snapshotTimeMs - (seenPos ?? 0) * 1000,
    contactTimeMs:
      snapshotTimeMs == null || seen == null
        ? null
        : snapshotTimeMs - seen * 1000,
    baroAltitudeM: baroFt == null ? null : baroFt * 0.3048,
    ellipsoidAltitudeM: geoFt == null ? null : geoFt * 0.3048,
    onGround: cleanText(row.alt_baro).toLowerCase() === 'ground',
    speedMps: speedKts == null ? null : speedKts * 0.514444,
    courseDeg: finite(row.track),
    verticalRateMps: rateFtMin == null ? null : rateFtMin * 0.00508,
    category: row.category ?? null,
    typeCode: cleanText(row.t),
    registration: cleanText(row.r),
    operator: cleanText(row.ownOp),
    // Demo probes may pin a formal FSLTL livery when their synthetic callsign
    // has no airline registry entry (e.g. XTR1 / ATT1).
    airlineIcao: cleanText(row.airlineIcao).toUpperCase() || null,
    squawk: normalizeSquawk(row.squawk),
    emergency: cleanText(row.emergency).toLowerCase() || null,
    // Offline demo only: scripted maneuvering probes opt into the wider
    // visual pose caps. Live feeds never set this field.
    aerobatic: row.aerobatic === true,
  };
}

/**
 * OpenSky allows null longitude/latitude for a contact that is still
 * broadcasting. Strict nulls also reject rows truncated before the position.
 */
function openSkyUnpositionedId(row) {
  return Array.isArray(row) && row[5] === null && row[6] === null
    ? openSkyId(row)
    : '';
}

export function openSkySnapshot(
  payload,
  {
    source = 'OpenSky Network',
    coverage = 'worldwide upstream snapshot',
    now = Date.now(),
    stale = false,
    // 服务端缓存可能把同一个 payload 反复发出；payload.time 是首次抓取时间，
    // 但缓存年龄只有 X-Feed-Age-Ms 知道。显式传入时以它为准，避免把旧快照
    // 当成新鲜数据。
    observedAtMs = null,
  } = {},
) {
  const admitted = admitRecords(
    payload?.states,
    (row) => {
      const record = normalizeOpenSkyAircraft(row);
      const statuses = payload?.emergencyByIcao;
      if (record && statuses && Object.hasOwn(statuses, record.id))
        record.emergency = cleanText(statuses[record.id]).toLowerCase() || null;
      return record;
    },
    'OpenSky',
    openSkyUnpositionedId,
  );
  const payloadAtMs = epoch(payload?.time, 1000);
  const resolvedAtMs =
    Number.isFinite(observedAtMs) && observedAtMs > 0
      ? observedAtMs
      : payloadAtMs;
  const ageMs = resolvedAtMs == null ? null : Math.max(0, now - resolvedAtMs);
  return {
    ...admitted,
    source,
    coverage,
    observedAtMs: resolvedAtMs,
    ageMs,
    stale: stale || (ageMs != null && ageMs > SNAPSHOT_STALE_MS),
    freshness:
      resolvedAtMs == null
        ? 'unknown'
        : stale || ageMs > SNAPSHOT_STALE_MS
          ? 'stale'
          : 'current',
  };
}

/**
 * readsb omits lat/lon for a contact heard without a current position. Both
 * must be absent; a half or unreadable position still marks the row malformed.
 */
function readsbUnpositionedId(row) {
  return row?.lat == null && row?.lon == null ? readsbId(row) : '';
}

export function readsbSnapshot(
  payload,
  {
    observedAtMs,
    source = 'adsb.lol',
    coverage = 'military upstream snapshot',
    now = Date.now(),
    stale = false,
  } = {},
) {
  const admitted = admitRecords(
    payload?.ac,
    (row) => normalizeReadsbAircraft(row, observedAtMs),
    'adsb.lol',
    readsbUnpositionedId,
  );
  const ageMs = observedAtMs == null ? null : Math.max(0, now - observedAtMs);
  return {
    ...admitted,
    source,
    coverage,
    observedAtMs,
    ageMs,
    stale,
    freshness: observedAtMs == null ? 'unknown' : stale ? 'stale' : 'current',
  };
}

/** Track altitude remains barometric; renderers choose a visual ground fallback. */
export function normalizeAircraftTrack(
  rows,
  { baseTimeMs = 0, readsb = false } = {},
) {
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row) => {
    if (!Array.isArray(row)) return [];
    const latitude = finite(row[1]),
      longitude = finite(row[2]);
    const offset = finite(row[0]);
    const observedAtMs =
      offset == null ? null : epoch(baseTimeMs + offset * 1000);
    if (
      !coordinates(latitude, longitude) ||
      observedAtMs == null ||
      observedAtMs <= 0
    )
      return [];
    const altitude = finite(row[3]);
    return [
      {
        latitude,
        longitude,
        observedAtMs,
        baroAltitudeM:
          altitude == null ? null : altitude * (readsb ? 0.3048 : 1),
        ellipsoidAltitudeM: null,
        onGround: readsb
          ? cleanText(row[3]).toLowerCase() === 'ground'
          : row[5] === true,
      },
    ];
  });
}

/** Known source identities are useful for classification even without positions. */
export function readsbIdentities(payload) {
  const admitted = admitRecords(
    payload?.ac,
    (row) => {
      const id = cleanText(row?.hex).toLowerCase();
      return id ? { id } : null;
    },
    'aircraft identities',
  );
  return admitted.records.map((record) => record.id);
}
