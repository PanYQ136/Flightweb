/**
 * Format one Variflight predecessor/rotation row for the detail card.
 *
 * Upstream rows are not guaranteed to use `flightNumber/departureCode/
 * arrivalCode`; older samples contain `fnum/depCode/arrCode`, and some rows
 * only carry a free-text note. Rendering `— · — → —` for those rows makes a
 * successful upstream response look empty, so this formatter degrades by
 * showing whichever identity fields exist and finally a scalar summary.
 */

function text(value) {
  if (value && typeof value === 'object') return null;
  const normalized = String(value ?? '').trim();
  return normalized || null;
}

function scalarSummary(row) {
  const preferred = [
    'summary',
    'note',
    'remark',
    'description',
    'label',
    'text',
  ];
  const values = [];
  for (const key of preferred) {
    const value = text(row[key]);
    if (value && !values.includes(value)) values.push(value);
    if (values.length === 3) return values.join(' · ');
  }
  for (const [key, raw] of Object.entries(row)) {
    if (preferred.includes(key)) continue;
    if (
      key === 'flightNumber' ||
      key === 'flightNo' ||
      key === 'fnum' ||
      key === 'departureCode' ||
      key === 'depCode' ||
      key === 'arrivalCode' ||
      key === 'arrCode'
    ) {
      continue;
    }
    const value = text(raw);
    if (value && !values.includes(value)) values.push(value);
    if (values.length === 3) break;
  }
  return values.length ? values.join(' · ') : null;
}

/**
 * @param {unknown} flight
 * @returns {string|null} display text, or null when the row has nothing usable.
 */
export function formatPredecessorFlight(flight) {
  if (typeof flight === 'string') return text(flight);
  if (!flight || typeof flight !== 'object' || Array.isArray(flight))
    return null;

  const flightNumber =
    text(flight.flightNumber) ?? text(flight.flightNo) ?? text(flight.fnum);
  const departure =
    text(flight.departureCode) ??
    text(flight.depCode) ??
    text(flight.depAirportCode);
  const arrival =
    text(flight.arrivalCode) ??
    text(flight.arrCode) ??
    text(flight.arrAirportCode);

  if (flightNumber && departure && arrival) {
    return `${flightNumber} · ${departure} → ${arrival}`;
  }
  if (flightNumber && departure) return `${flightNumber} · ${departure}`;
  if (flightNumber && arrival) return `${flightNumber} → ${arrival}`;
  if (departure && arrival) return `${departure} → ${arrival}`;
  if (flightNumber || departure || arrival) {
    return flightNumber ?? departure ?? arrival;
  }
  return scalarSummary(flight);
}
