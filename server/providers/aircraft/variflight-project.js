/**
 * Normalized Variflight upstream payload projections.
 *
 * Projection only copies real vendor fields and preserves null/empty values;
 * missing fields are never coerced to 0, false, "none" or a guessed time.
 * Altitude/speed/vertical-rate units are not converted here until the vendor
 * field dictionary confirms the source unit.
 */

function text(value) {
  if (value && typeof value === 'object') return null;
  const normalized = String(value ?? '').trim();
  return normalized || null;
}

function optionalArray(value) {
  return Array.isArray(value) ? value : [];
}

function optionalObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value
    : null;
}

function projectCurrentFlight(value) {
  const obj = optionalObject(value);
  if (!obj) return typeof value === 'string' ? text(value) : null;
  const flightNo = text(
    obj.flightNo ?? obj.flightNumber ?? obj.fnum ?? obj.code,
  );
  const dep = text(
    obj.depCode ?? obj.departureCode ?? obj.depAirport ?? obj.org ?? obj.origin,
  );
  const arr = text(
    obj.arrCode ??
      obj.arrivalCode ??
      obj.arrAirport ??
      obj.dst ??
      obj.destination,
  );
  const route = dep && arr ? `${dep}→${arr}` : (dep ?? arr);
  const status = text(obj.status ?? obj.flightStatus);
  return [flightNo, route, status].filter(Boolean).join(' · ') || null;
}

function projectCompleteness(value) {
  const obj = optionalObject(value);
  if (!obj) {
    return typeof value === 'string' || typeof value === 'number'
      ? text(value)
      : null;
  }
  const direct = text(
    obj.status ?? obj.level ?? obj.summary ?? obj.description,
  );
  if (direct) return direct;
  const missing = Array.isArray(obj.missingFields)
    ? obj.missingFields.map(text).filter(Boolean)
    : [];
  if (missing.length) return `missing: ${missing.join(', ')}`;
  if (typeof obj.complete === 'boolean')
    return obj.complete ? 'complete' : 'partial';
  const missingKeys = Object.keys(obj).filter((key) => obj[key] === false);
  if (missingKeys.length) return `missing: ${missingKeys.join(', ')}`;
  return Object.keys(obj).length ? 'complete' : null;
}

function projectFlightService(value) {
  if (!Array.isArray(value))
    return typeof value === 'string' ? text(value) : null;
  const items = value
    .map((item) => {
      if (typeof item === 'string') return text(item);
      const obj = optionalObject(item);
      return obj
        ? text(
            obj.name ??
              obj.serviceName ??
              obj.title ??
              obj.label ??
              obj.type ??
              obj.blueTag?.classifyName ??
              obj.fnum,
          )
        : null;
    })
    .filter(Boolean);
  return items.length ? [...new Set(items)].join(' · ') : null;
}

function projectSeatInfo(value) {
  if (typeof value === 'string') return text(value);
  return optionalObject(value);
}

/**
 * Preserve a rotation/aircraft row but add canonical UI fields when the vendor
 * used an alias (`fnum`, `depCode`, `arrCode`, …). Known fields are never
 * overwritten, so existing consumers keep their exact shape.
 */
function scalarSummary(obj) {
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
    const value = text(obj[key]);
    if (value && !values.includes(value)) values.push(value);
    if (values.length === 3) return values.join(' · ');
  }
  for (const [key, raw] of Object.entries(obj)) {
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

function projectFlightRef(value) {
  if (typeof value === 'string') {
    const flightNumber = text(value);
    return flightNumber ? { flightNumber } : null;
  }
  const obj = optionalObject(value);
  if (!obj) return null;
  const out = { ...obj };
  if (out.flightNumber == null) {
    const flightNumber = text(
      obj.flightNo ?? obj.fnum ?? obj.flight_number ?? obj.code,
    );
    if (flightNumber) out.flightNumber = flightNumber;
  }
  if (out.departureCode == null) {
    const departureCode = text(
      obj.depCode ??
        obj.depAirportCode ??
        obj.departureAirportCode ??
        obj.org ??
        obj.origin,
    );
    if (departureCode) out.departureCode = departureCode;
  }
  if (out.arrivalCode == null) {
    const arrivalCode = text(
      obj.arrCode ??
        obj.arrAirportCode ??
        obj.arrivalAirportCode ??
        obj.dst ??
        obj.destination,
    );
    if (arrivalCode) out.arrivalCode = arrivalCode;
  }
  if (out.status == null) {
    const status = text(obj.flightStatus);
    if (status) out.status = status;
  }
  if (
    out.flightNumber == null &&
    out.departureCode == null &&
    out.arrivalCode == null &&
    out.summary == null
  ) {
    const summary = scalarSummary(obj);
    if (summary) out.summary = summary;
  }
  return out;
}

function rowList(payload) {
  if (Array.isArray(payload)) return payload;
  if (payload && typeof payload === 'object') {
    for (const key of ['flights', 'list', 'rows', 'data']) {
      if (Array.isArray(payload[key])) return payload[key];
    }
  }
  return [];
}

/**
 * Project track points without unit conversion; source units are unconfirmed.
 * @param {unknown} payload
 * @returns {{lines: Array<unknown>, flightFlow: Array<unknown>}}
 */
export function projectTrack(payload) {
  const source = optionalObject(payload) ?? {};
  return {
    lines: optionalArray(source.lines),
    flightFlow: optionalArray(source.flight_flow),
    status: text(source.status),
    landedAt: text(source.landedAt ?? source.arrivalTime ?? source.landingTime),
    unitStatus: 'unconfirmed',
  };
}

/**
 * Project rotation/predecessor chain fields. Assessment and completeness codes
 * are copied verbatim, not translated into high/medium/low UI labels here.
 * @param {unknown} payload
 * @returns {Record<string, unknown>}
 */
export function projectRotation(payload) {
  const source = optionalObject(payload) ?? {};
  return {
    currentFlight: projectCurrentFlight(source.currentFlight),
    aircraftNumber: text(source.aircraftNumber),
    impact: text(source.impactAssessment),
    completeness: projectCompleteness(source.dataCompleteness),
    aircraftFlights: optionalArray(source.aircraftFlights)
      .map(projectFlightRef)
      .filter(Boolean),
    predecessorFlights: optionalArray(source.predecessorFlights)
      .map(projectFlightRef)
      .filter(Boolean),
  };
}

/**
 * Project cabin/service profile fields. wifi/meal/comfortScore keep their
 * vendor raw values; 0/1/-1 are not coerced to yes/no/unknown, and empty fields
 * remain null instead of becoming 0 or “no”.
 * @param {unknown} payload
 * @returns {Record<string, unknown>}
 */
export function projectCabin(payload) {
  const source = optionalObject(payload) ?? {};
  return {
    flightService: projectFlightService(source.flightService),
    wifi: source.wifi ?? null,
    meal: source.meal ?? null,
    aircraftType: text(source.aircraftType),
    aircraftAge: source.aircraftAge ?? null,
    comfortScore: source.comfortScore ?? null,
    seatInfo: projectSeatInfo(source.seatInfo),
    arrivalRemoteStandRate: source.arrivalRemoteStandRate ?? null,
    completeness: projectCompleteness(source.serviceDataCompleteness),
  };
}

/**
 * Project an airport board payload into stable row fields.
 * @param {unknown} payload
 * @returns {Array<Record<string, string|null>>}
 */
export function projectAirportBoard(payload) {
  return rowList(payload)
    .map((row) => {
      if (!row || typeof row !== 'object') return null;
      return {
        flightNumber: text(row.flightNumber),
        departure: text(row.departure),
        arrival: text(row.arrival),
        status: text(row.flightStatus ?? row.status),
        departureCode: text(row.departureCode),
        arrivalCode: text(row.arrivalCode),
        depTerminal: text(row.depTerminal),
        arrTerminal: text(row.arrTerminal),
        depDate: text(row.depDate),
        arrDate: text(row.arrDate),
        depPlanHour: text(row.depPlanHour),
        depActHour: text(row.depActHour),
        arrPlanHour: text(row.arrPlanHour),
        arrActHour: text(row.arrActHour),
        airlineCode: text(row.airlineCode),
        arrEstHour: text(row.arrEstHour),
        depEstHour: text(row.depEstHour),
      };
    })
    .filter((row) => row !== null);
}
