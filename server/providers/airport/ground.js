/**
 * X-Plane Scenery Gateway airport-ground provider.
 *
 * Upstream flow:
 *   GET /apiv1/airport/<ICAO>      → metadata + recommended scenery id
 *   GET /apiv1/scenery/<id>        → JSON containing masterZipBlob (base64 zip)
 *   zip → apt.dat                  → runway / pavement geometry
 *
 * The Gateway data is GPL-licensed airport data. We only parse the
 * deterministic subset needed by the map (runways, taxiway/apron pavement and
 * runway end labels); DSF scenery, objects and textures are not fetched.
 *
 * The route is lazy: it is only hit when an airport is selected, and the
 * parsed result is cached in memory so a detail-card refresh does not download
 * the same 1–2 MB pack again.
 */

import { inflateRawSync } from 'node:zlib';
import { readResponseJsonCapped } from '../common/http.js';
import { createResponseCache } from '../common/response-cache.js';
import { clientNetworkKey, makeRateLimiter } from '../common/rate-limit.js';
import { admitReadMethod } from '../common/method.js';
import { admitSameSiteKeyless } from '../common/same-site.js';
import { reportSourceResult } from '../common/source-chain.js';
import { XPLANE_GROUND_TIMEOUT_MS } from '../common/timeouts.js';

const AIRPORT_META_MAX_BYTES = 2 * 1024 * 1024;
const SCENERY_MAX_BYTES = 16 * 1024 * 1024;
const APT_MAX_BYTES = 8 * 1024 * 1024;
const ZIP_MAX_BYTES = 24 * 1024 * 1024;
const MAX_PAVEMENTS = 160;
const MAX_PAVEMENT_POINTS = 24000;
const TTL_MS = 6 * 60 * 60 * 1000;
const NEG_TTL_MS = 30 * 60 * 1000;
const UA =
  'FlightWeb/0.1 (airport ground lookup; https://github.com/PanYQ136/Flightweb)';

/** Strict 4-character ICAO boundary. */
export function validIcao(value) {
  return /^[A-Z0-9]{4}$/i.test(
    String(value || '')
      .trim()
      .toUpperCase(),
  );
}

const SURFACE_NAMES = Object.freeze({
  1: 'asphalt',
  2: 'concrete',
  3: 'turf',
  4: 'dirt',
  5: 'gravel',
  12: 'dry lakebed',
  13: 'water',
  14: 'snow/ice',
  15: 'transparent',
});

function surfaceName(code) {
  return (
    SURFACE_NAMES[Number(code)] ||
    (Number.isFinite(Number(code)) ? String(code) : null)
  );
}

function firstCode(line) {
  const token = String(line || '')
    .trim()
    .split(/\s+/)[0];
  const code = Number(token);
  return Number.isFinite(code) ? code : null;
}

function round(value, digits = 7) {
  const n = Number(value);
  return Number.isFinite(n) ? Number(n.toFixed(digits)) : null;
}

function haversineM(lat1, lon1, lat2, lon2) {
  const r = 6371008.8;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) ** 2;
  return 2 * r * Math.asin(Math.min(1, Math.sqrt(a)));
}

function bearingDeg(lat1, lon1, lat2, lon2) {
  const y =
    Math.sin(((lon2 - lon1) * Math.PI) / 180) *
    Math.cos((lat2 * Math.PI) / 180);
  const x =
    Math.cos((lat1 * Math.PI) / 180) * Math.sin((lat2 * Math.PI) / 180) -
    Math.sin((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.cos(((lon2 - lon1) * Math.PI) / 180);
  return (Math.atan2(y, x) * 180) / Math.PI + 360;
}

/**
 * Build a four-corner runway polygon from its two surveyed ends. This is a
 * local tangent-plane approximation: exact enough at runway width scale and
 * avoids adding a geodesy dependency to the server.
 */
export function runwayPolygon(end1, end2, widthM) {
  const lat1 = Number(end1?.lat);
  const lon1 = Number(end1?.lon);
  const lat2 = Number(end2?.lat);
  const lon2 = Number(end2?.lon);
  const width = Number(widthM);
  if (
    !Number.isFinite(lat1) ||
    !Number.isFinite(lon1) ||
    !Number.isFinite(lat2) ||
    !Number.isFinite(lon2) ||
    !Number.isFinite(width) ||
    width <= 0
  ) {
    return null;
  }
  const metersPerDegLat = 111_320;
  const metersPerDegLon =
    111_320 * Math.cos((((lat1 + lat2) / 2) * Math.PI) / 180);
  const dx = (lon2 - lon1) * metersPerDegLon;
  const dy = (lat2 - lat1) * metersPerDegLat;
  const length = Math.hypot(dx, dy);
  if (length < 1) return null;
  const ux = dx / length;
  const uy = dy / length;
  const px = -uy;
  const py = ux;
  const half = width / 2;
  const offset = (point, deltaX, deltaY) => [
    round(point.lon + deltaX / metersPerDegLon),
    round(point.lat + deltaY / metersPerDegLat),
  ];
  return [
    offset(end1, px * half, py * half),
    offset(end1, -px * half, -py * half),
    offset(end2, -px * half, -py * half),
    offset(end2, px * half, py * half),
  ];
}

function parseRunway(line) {
  const fields = String(line || '')
    .trim()
    .split(/\s+/);
  const widthM = Number(fields[1]);
  const surface = surfaceName(fields[2]);
  const ends = [];
  // Each runway end record is nine fields: ident, lat, lon, elevation,
  // heading/transition data, then runway-end attributes. The first record
  // starts at field 8.
  for (let base = 8; base + 2 < fields.length; base += 9) {
    const ident = String(fields[base] || '').trim();
    const lat = Number(fields[base + 1]);
    const lon = Number(fields[base + 2]);
    if (!ident || !Number.isFinite(lat) || !Number.isFinite(lon)) break;
    ends.push({
      ident,
      lat: round(lat),
      lon: round(lon),
      elevationFt: Number.isFinite(Number(fields[base + 3]))
        ? Number(fields[base + 3])
        : null,
    });
  }
  if (ends.length < 2) return null;
  const lengthM = haversineM(
    ends[0].lat,
    ends[0].lon,
    ends[1].lat,
    ends[1].lon,
  );
  const headingDeg = bearingDeg(
    ends[0].lat,
    ends[0].lon,
    ends[1].lat,
    ends[1].lon,
  );
  return {
    idents: [ends[0].ident, ends[1].ident],
    ident: `${ends[0].ident}/${ends[1].ident}`,
    widthM: Number.isFinite(widthM) ? round(widthM, 2) : null,
    lengthM: Math.round(lengthM),
    headingDeg: Math.round(headingDeg),
    surface,
    ends: ends.map((end) => ({
      ident: end.ident,
      lat: end.lat,
      lon: end.lon,
      elevationFt: end.elevationFt,
    })),
    polygon: runwayPolygon(ends[0], ends[1], widthM),
  };
}

function polygonAreaSqM(points) {
  if (!Array.isArray(points) || points.length < 3) return 0;
  const lat0 = points.reduce((sum, p) => sum + p[1], 0) / points.length;
  const metersPerDegLat = 111_320;
  const metersPerDegLon = 111_320 * Math.cos((lat0 * Math.PI) / 180);
  let area = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    area +=
      a[0] * metersPerDegLon * (b[1] * metersPerDegLat) -
      b[0] * metersPerDegLon * (a[1] * metersPerDegLat);
  }
  return Math.abs(area) / 2;
}

function parsePavement(lines) {
  if (!Array.isArray(lines) || !lines.length) return null;
  const header = String(lines[0] || '')
    .trim()
    .split(/\s+/);
  const surface = surfaceName(header[1]);
  const name = header.slice(4).join(' ').trim() || null;
  const rings = [];
  let ring = null;
  for (const raw of lines.slice(1)) {
    const fields = String(raw || '')
      .trim()
      .split(/\s+/);
    const code = Number(fields[0]);
    const lat = Number(fields[1]);
    const lon = Number(fields[2]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    if (!ring) ring = [];
    ring.push([round(lon), round(lat)]);
    if (code === 113 || code === 114) {
      if (ring.length >= 3) rings.push(ring);
      ring = null;
    }
  }
  if (ring && ring.length >= 3) rings.push(ring);
  if (!rings.length) return null;
  const outer = rings[0];
  const holes = rings.slice(1);
  const areaSqM = polygonAreaSqM(outer);
  return {
    surface,
    name,
    points: outer,
    holes,
    areaSqM: Math.round(areaSqM),
  };
}

function parseHeader(line) {
  const fields = String(line || '')
    .trim()
    .split(/\s+/);
  const icao = String(fields[4] || '')
    .trim()
    .toUpperCase();
  return {
    icao,
    name: fields.slice(5).join(' ').trim() || null,
    elevationFt: Number.isFinite(Number(fields[1])) ? Number(fields[1]) : null,
  };
}

function collectMetadata(lines) {
  const meta = {};
  for (const raw of lines) {
    const fields = String(raw || '')
      .trim()
      .split(/\s+/);
    if (Number(fields[0]) !== 1302) continue;
    const key = String(fields[1] || '').trim();
    if (key) meta[key] = fields.slice(2).join(' ').trim();
  }
  return meta;
}

/**
 * Parse one apt.dat text. Only the requested airport is serialized; other
 * airports in the file are skipped. Unknown rows are ignored by design.
 */
export function parseAptDat(text, wantedIcao) {
  const wanted = String(wantedIcao || '')
    .trim()
    .toUpperCase();
  if (!wanted) return null;
  const lines = String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n');
  let current = null;
  let selected = null;

  const finish = () => {
    if (!current) return;
    if (current.icao === wanted) selected = current;
    current = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#')) continue;
    const code = firstCode(line);
    if (code === 1 || code === 16 || code === 17) {
      finish();
      if (code !== 1) continue;
      current = {
        ...parseHeader(line),
        runways: [],
        pavements: [],
        pavementsTotal: 0,
      };
      continue;
    }
    if (!current) continue;
    if (code === 99) break;
    if (code === 100) {
      const runway = parseRunway(line);
      if (runway) current.runways.push(runway);
      continue;
    }
    if (code === 110) {
      const block = [line];
      let j = i;
      while (j + 1 < lines.length) {
        const next = lines[j + 1].trim();
        const nextCode = firstCode(next);
        if (
          !next ||
          next.startsWith('#') ||
          nextCode == null ||
          nextCode < 111 ||
          nextCode > 114
        ) {
          break;
        }
        block.push(next);
        j += 1;
      }
      i = j;
      const pavement = parsePavement(block);
      if (pavement) {
        current.pavements.push(pavement);
        current.pavementsTotal += 1;
      }
      continue;
    }
  }
  finish();
  if (!selected) return null;

  // Keep the response bounded. Large hubs can carry hundreds of tiny painted
  // pavement islands; the largest surfaces are the ones visible at overview
  // scale, so sort by area and then enforce a node budget.
  const sorted = selected.pavements
    .slice()
    .sort((a, b) => b.areaSqM - a.areaSqM);
  const kept = [];
  let nodeCount = 0;
  let truncated = sorted.length > MAX_PAVEMENTS;
  for (const pavement of sorted) {
    if (kept.length >= MAX_PAVEMENTS) {
      truncated = true;
      break;
    }
    const points =
      pavement.points.length +
      pavement.holes.reduce((sum, hole) => sum + hole.length, 0);
    if (nodeCount + points > MAX_PAVEMENT_POINTS) {
      truncated = true;
      continue;
    }
    kept.push(pavement);
    nodeCount += points;
  }
  if (!kept.length && selected.pavements.length) truncated = true;

  const bounds = selected.runways
    .flatMap((runway) => runway.ends)
    .reduce(
      (box, end) => ({
        minLat: Math.min(box.minLat, end.lat),
        minLon: Math.min(box.minLon, end.lon),
        maxLat: Math.max(box.maxLat, end.lat),
        maxLon: Math.max(box.maxLon, end.lon),
      }),
      {
        minLat: Number.POSITIVE_INFINITY,
        minLon: Number.POSITIVE_INFINITY,
        maxLat: Number.NEGATIVE_INFINITY,
        maxLon: Number.NEGATIVE_INFINITY,
      },
    );
  if (!Number.isFinite(bounds.minLat)) {
    return {
      icao: selected.icao,
      name: selected.name,
      elevationFt: selected.elevationFt,
      meta: collectMetadata(lines),
      runways: [],
      pavements: [],
      counts: { runways: 0, pavements: 0 },
      truncated: false,
      bounds: null,
    };
  }

  return {
    icao: selected.icao,
    name: selected.name,
    elevationFt: selected.elevationFt,
    meta: collectMetadata(lines),
    runways: selected.runways,
    pavements: kept,
    counts: {
      runways: selected.runways.length,
      pavements: kept.length,
      pavementsTotal: selected.pavementsTotal,
    },
    truncated,
    bounds: bounds,
  };
}

function readUInt32(buffer, offset) {
  return buffer.readUInt32LE(offset);
}

function readUInt16(buffer, offset) {
  return buffer.readUInt16LE(offset);
}

/**
 * Minimal ZIP central-directory reader. The Gateway master zip is small and
 * uses ordinary deflate entries; ZIP64 is intentionally unsupported because
 * every relevant pack is far below the 4 GiB boundary.
 *
 * @param {Buffer} buffer
 * @returns {Array<{name:string,data:Buffer}>}
 */
export function decodeZipEntries(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
    throw new Error('zip too small');
  }
  let eocd = -1;
  const start = Math.max(0, buffer.length - 0xffff - 22);
  for (let i = buffer.length - 22; i >= start; i--) {
    if (readUInt32(buffer, i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('zip eocd not found');
  const count = readUInt16(buffer, eocd + 10);
  const cdOffset = readUInt32(buffer, eocd + 16);
  if (count > 256 || cdOffset + 46 > buffer.length) {
    throw new Error('zip directory invalid');
  }

  const entries = [];
  let totalUncompressed = 0;
  let cursor = cdOffset;
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > buffer.length) throw new Error('zip entry truncated');
    if (readUInt32(buffer, cursor) !== 0x02014b50) {
      throw new Error('zip central signature');
    }
    const method = readUInt16(buffer, cursor + 10);
    const compressedSize = readUInt32(buffer, cursor + 20);
    const uncompressedSize = readUInt32(buffer, cursor + 24);
    const nameLength = readUInt16(buffer, cursor + 28);
    const extraLength = readUInt16(buffer, cursor + 30);
    const commentLength = readUInt16(buffer, cursor + 32);
    const localOffset = readUInt32(buffer, cursor + 42);
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength);
    if (uncompressedSize > ZIP_MAX_BYTES || compressedSize > ZIP_MAX_BYTES) {
      throw new Error('zip entry too large');
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > ZIP_MAX_BYTES) {
      throw new Error('zip total size too large');
    }
    if (localOffset + 30 > buffer.length) throw new Error('zip local offset');
    if (readUInt32(buffer, localOffset) !== 0x04034b50) {
      throw new Error('zip local signature');
    }
    const localNameLength = readUInt16(buffer, localOffset + 26);
    const localExtraLength = readUInt16(buffer, localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    if (dataStart + compressedSize > buffer.length) {
      throw new Error('zip data truncated');
    }
    let data = null;
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize);
    if (method === 0) {
      data = compressed;
    } else if (method === 8) {
      const before = totalUncompressed - uncompressedSize;
      const remaining = ZIP_MAX_BYTES - before;
      if (remaining <= 0) throw new Error('zip total size too large');
      data = inflateRawSync(compressed, { maxOutputLength: remaining });
    } else {
      // 未支持的压缩方法也必须推进中央目录游标，否则会反复解析同一条目。
      cursor += 46 + nameLength + extraLength + commentLength;
      continue;
    }
    // 中央目录的 uncompressedSize 可伪造；按实际 data.length 重新累计。
    totalUncompressed = totalUncompressed - uncompressedSize + data.length;
    if (totalUncompressed > ZIP_MAX_BYTES) {
      throw new Error('zip total size too large');
    }
    entries.push({ name, data });
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function isAptDatEntry(entry) {
  const name = String(entry?.name || '').toLowerCase();
  if (!name.endsWith('.dat') && !name.endsWith('apt.dat')) return false;
  const text = entry.data.toString('utf8', 0, Math.min(64, entry.data.length));
  return (
    /^I\s*\r?\n/.test(text) ||
    /\n1\s+\d+\s+\d+\s+\d+\s+[A-Z0-9]{3,4}/.test(text)
  );
}

/**
 * Find apt.dat inside the Gateway master zip. Some packs carry a raw
 * `<ICAO>.dat` at the top level; others wrap the real pack in a nested zip.
 * Both layouts are accepted, with a hard depth limit.
 */
export function extractAptDat(buffer, depth = 0) {
  if (depth > 2) return null;
  const entries = decodeZipEntries(buffer);
  for (const entry of entries) {
    if (isAptDatEntry(entry) && entry.data.length <= APT_MAX_BYTES) {
      return entry.data.toString('utf8');
    }
  }
  for (const entry of entries) {
    if (
      String(entry.name || '')
        .toLowerCase()
        .endsWith('.zip')
    ) {
      try {
        const nested = extractAptDat(entry.data, depth + 1);
        if (nested) return nested;
      } catch {
        /* try the next nested archive */
      }
    }
  }
  return null;
}

export function createAirportGround({
  fetchImpl = globalThis.fetch,
  timeoutMs = XPLANE_GROUND_TIMEOUT_MS,
} = {}) {
  const cache = createResponseCache({ maxEntries: 256 });

  async function fetchJson(url, maxBytes, budgetMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), budgetMs);
    try {
      const res = await fetchImpl(url, {
        signal: controller.signal,
        headers: {
          'user-agent': UA,
          accept: 'application/json',
        },
      });
      if (!res.ok) throw new Error(`Gateway HTTP ${res.status}`);
      return await readResponseJsonCapped(res, maxBytes, controller.signal);
    } finally {
      clearTimeout(timer);
    }
  }

  async function resolve(icao) {
    const started = Date.now();
    try {
      const directory = await fetchJson(
        `https://gateway.x-plane.com/apiv1/airport/${icao}`,
        AIRPORT_META_MAX_BYTES,
        timeoutMs,
      );
      const airport = directory?.airport;
      if (!airport || String(airport.icao || '').toUpperCase() !== icao) {
        throw new Error('Gateway airport not found');
      }
      const recommended = Number(airport.recommendedSceneryId);
      let sceneryId = Number.isInteger(recommended) ? recommended : null;
      if (!sceneryId) {
        const candidates = Array.isArray(airport.scenery)
          ? airport.scenery
              .filter((item) => {
                const status = String(item?.Status || '');
                return status === 'Approved' || status === 'Recommended';
              })
              .sort((a, b) => Number(b?.sceneryId) - Number(a?.sceneryId))
          : [];
        sceneryId = candidates.length ? Number(candidates[0].sceneryId) : null;
      }
      if (!sceneryId) throw new Error('Gateway recommended scenery missing');

      const scenery = await fetchJson(
        `https://gateway.x-plane.com/apiv1/scenery/${sceneryId}`,
        SCENERY_MAX_BYTES,
        timeoutMs,
      );
      const blob = scenery?.scenery?.masterZipBlob;
      if (typeof blob !== 'string' || !blob.length) {
        throw new Error('Gateway scenery blob missing');
      }
      const zip = Buffer.from(blob, 'base64');
      const apt = extractAptDat(zip);
      if (!apt) throw new Error('Gateway apt.dat missing');
      const parsed = parseAptDat(apt, icao);
      if (!parsed) throw new Error('Gateway apt.dat has no airport');
      reportSourceResult('airport-ground', 'xplane-gateway', {
        ok: true,
        ms: Date.now() - started,
      });
      return {
        ok: true,
        source: 'xplane-gateway',
        sceneryId,
        sceneryType: String(scenery?.scenery?.type || '') || null,
        fetchedAt: new Date().toISOString(),
        attribution: {
          name: 'X-Plane Scenery Gateway',
          licence: 'GNU GPL',
          url: `https://gateway.x-plane.com/airports/${icao}/show`,
        },
        ...parsed,
      };
    } catch (error) {
      reportSourceResult('airport-ground', 'xplane-gateway', {
        ok: false,
        error,
        ms: Date.now() - started,
        cooldownMs: 30_000,
      });
      return {
        ok: false,
        source: 'xplane-gateway',
        icao,
        error: 'unavailable',
        fetchedAt: new Date().toISOString(),
      };
    }
  }

  async function get(rawIcao) {
    const icao = String(rawIcao || '')
      .trim()
      .toUpperCase();
    if (!validIcao(icao)) {
      return {
        ok: false,
        source: 'xplane-gateway',
        icao: null,
        error: 'invalid-icao',
        fetchedAt: new Date().toISOString(),
      };
    }
    const hit = cache.get(icao);
    if (hit) return hit.data;
    const inflight = cache.inflightGet(icao);
    if (inflight) return inflight;
    const promise = resolve(icao)
      .then((result) => {
        cache.put(icao, result, {
          negative: result.ok !== true,
          ttlMs: result.ok ? TTL_MS : NEG_TTL_MS,
        });
        return result;
      })
      .finally(() => cache.inflightDelete(icao));
    cache.inflightSet(icao, promise);
    return promise;
  }

  return { get, cache };
}

export function airportGroundProxy({ fetchImpl = globalThis.fetch } = {}) {
  const ground = createAirportGround({ fetchImpl });
  const allow = makeRateLimiter({
    windowMs: 60_000,
    max: 20,
    globalMax: 80,
  });

  function install(server) {
    server.middlewares.use('/api/airport/ground', async (req, res) => {
      if (admitReadMethod(req, res)) return;
      if (admitSameSiteKeyless(req, res)) return;
      if (!allow(clientNetworkKey(req))) {
        res.writeHead(429, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'retry-after': '10',
        });
        res.end(
          req.method === 'HEAD'
            ? undefined
            : JSON.stringify({ ok: false, error: 'Rate limit exceeded' }),
        );
        return;
      }
      let icao = null;
      try {
        icao = new URL(req.url || '/', 'http://localhost').searchParams.get(
          'icao',
        );
      } catch {
        /* invalid URL → invalid ICAO */
      }
      const result = await ground.get(icao);
      const status = result.error === 'invalid-icao' ? 400 : 200;
      const body = JSON.stringify({
        ...result,
        generatedAt: new Date().toISOString(),
      });
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': result.ok ? 'private, max-age=21600' : 'no-store',
        'x-content-type-options': 'nosniff',
        'x-source': 'xplane-gateway',
        'x-source-license': 'GPL',
      });
      res.end(req.method === 'HEAD' ? undefined : body);
    });
  }

  return {
    name: 'airport-ground',
    configureServer: install,
    configurePreviewServer: install,
  };
}
