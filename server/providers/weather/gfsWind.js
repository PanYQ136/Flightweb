/**
 * NOAA GFS 10 m wind field provider (direct NOMADS, keyless).
 *
 * Upstream: https://nomads.ncep.noaa.gov/cgi-bin/filter_gfs_1p00.pl — GRIB2
 * cut down to UGRD/VGRD on the 1° lat/lon grid. GFS packs them with GRIB2
 * data representation template 5.3 (complex packing + spatial differencing),
 * decoded here and served as tenths of m/s, rows north to south.
 *
 *   GET /api/gfs-wind                 newest run + slider times (3h step)
 *   GET /api/gfs-wind?run=…&t=…       wind field at one of those times
 *
 * The past is older runs' own analyses; the future is the newest run's
 * forecast. Each decoded file is cached once, and NOMADS is used gently:
 * at most two downloads at a time.
 * Mounted at /api/gfs-wind.
 */

import { makeRateLimiter, clientNetworkKey } from '../common/rate-limit.js';
import { admitReadMethod } from '../common/method.js';
import { admitSameSiteKeyless } from '../common/same-site.js';
import { reportSourceResult } from '../common/source-chain.js';
import { sendJson } from '../common/http.js';
import { GFS_WIND_TIMEOUT_MS } from '../common/timeouts.js';

const SOURCE = 'noaa-gfs';
const CAPABILITY = 'gfs-wind';
const UPSTREAM_ID = 'noaa-nomads-gfs';
const SCOPE = 'GFS 1p00 · 10 m wind';
const HOUR = 3_600_000;
const RUN_TTL_MS = 30 * 60_000;
const MAX_FILES = 120;
const KEEP_MS = 9 * 24 * HOUR;
const MAX_DOWNLOADS = 2;
const MAX_GRIB_BYTES = 4 * 1024 * 1024;
export const WIND_STEP_H = 3;
export const WIND_PAST_H = 72;
export const WIND_AHEAD_H = 120;

/** GRIB2 stores signed integers as sign and magnitude, not two's complement. */
function signMag(value, bits) {
  const top = 2 ** (bits - 1);
  return value >= top ? -(value - top) : value;
}

class Bits {
  constructor(buf, byte) {
    this.buf = buf;
    this.byte = byte;
    this.bit = 0;
  }
  read(n) {
    let out = 0;
    for (let i = 0; i < n; i++) {
      const b = (this.buf[this.byte] >> (7 - this.bit)) & 1;
      out = out * 2 + b;
      if (++this.bit === 8) {
        this.bit = 0;
        this.byte++;
      }
    }
    return out;
  }
  align() {
    if (this.bit) {
      this.bit = 0;
      this.byte++;
    }
  }
}

function readUint(buf, at, n) {
  let out = 0;
  for (let i = 0; i < n; i++) out = out * 256 + buf[at + i];
  return out;
}

/** Template 5.3 / 7.3: grouped values, then the spatial differencing undone. */
function unpackComplex(buf, s5, s7, s7len) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const count = readUint(buf, s5 + 5, 4);
  const R = view.getFloat32(s5 + 11);
  const E = signMag(readUint(buf, s5 + 15, 2), 16);
  const D = signMag(readUint(buf, s5 + 17, 2), 16);
  const refBits = buf[s5 + 19];
  const missingMgmt = buf[s5 + 22];
  const NG = readUint(buf, s5 + 31, 4);
  const widthRef = buf[s5 + 35];
  const widthBits = buf[s5 + 36];
  const lenRef = readUint(buf, s5 + 37, 4);
  const lenInc = buf[s5 + 41];
  const lastLen = readUint(buf, s5 + 42, 4);
  const lenBits = buf[s5 + 46];
  const order = buf[s5 + 47];
  const extraOctets = buf[s5 + 48];
  if (missingMgmt !== 0) {
    throw new Error('GRIB2: missing-value groups are not supported');
  }
  if (order !== 1 && order !== 2) {
    throw new Error(`GRIB2: spatial differencing order ${order}`);
  }

  let at = s7 + 5;
  const extra = () => {
    const v = signMag(readUint(buf, at, extraOctets), extraOctets * 8);
    at += extraOctets;
    return v;
  };
  const ival1 = extra();
  const ival2 = order === 2 ? extra() : 0;
  const minsd = extra();

  const bits = new Bits(buf, at);
  const refs = new Array(NG);
  for (let g = 0; g < NG; g++) refs[g] = bits.read(refBits);
  bits.align();
  const widths = new Array(NG);
  for (let g = 0; g < NG; g++) widths[g] = widthRef + bits.read(widthBits);
  bits.align();
  const lens = new Array(NG);
  for (let g = 0; g < NG; g++) lens[g] = lenRef + lenInc * bits.read(lenBits);
  lens[NG - 1] = lastLen;
  bits.align();

  const ifld = new Float64Array(count);
  let n = 0;
  for (let g = 0; g < NG; g++) {
    const w = widths[g];
    for (let k = 0; k < lens[g] && n < count; k++)
      ifld[n++] = refs[g] + (w ? bits.read(w) : 0);
  }
  if (n !== count) throw new Error(`GRIB2: unpacked ${n} of ${count} values`);
  if (at > s7 + s7len) throw new Error('GRIB2: data section overrun');

  if (order === 1) {
    ifld[0] = ival1;
    for (let i = 1; i < count; i++) ifld[i] = ifld[i] + minsd + ifld[i - 1];
  } else {
    ifld[0] = ival1;
    ifld[1] = ival2;
    for (let i = 2; i < count; i++)
      ifld[i] = ifld[i] + minsd + 2 * ifld[i - 1] - ifld[i - 2];
  }

  const out = new Float32Array(count);
  const bin = 2 ** E;
  const dec = 10 ** -D;
  for (let i = 0; i < count; i++) out[i] = (R + ifld[i] * bin) * dec;
  return out;
}

/** Every field in a GRIB2 file, one per message. */
export function decodeGrib2(input) {
  const buf = input;
  const fields = [];
  let offset = 0;
  while (offset + 16 <= buf.length) {
    if (
      String.fromCharCode(
        buf[offset],
        buf[offset + 1],
        buf[offset + 2],
        buf[offset + 3],
      ) !== 'GRIB'
    ) {
      throw new Error(`GRIB2: no message at byte ${offset}`);
    }
    if (buf[offset + 7] !== 2) throw new Error('GRIB2: not edition 2');
    const total = readUint(buf, offset + 8, 8);
    const end = offset + total;
    let p = offset + 16;
    let grid = null;
    let category = -1;
    let parameter = -1;
    let s5 = -1;
    while (p + 5 <= end - 4) {
      const len = readUint(buf, p, 4);
      const num = buf[p + 4];
      if (num === 3) {
        const template = readUint(buf, p + 12, 2);
        if (template !== 0) throw new Error(`GRIB2: grid template ${template}`);
        if (buf[p + 71] !== 0)
          throw new Error('GRIB2: unexpected scanning mode');
        grid = {
          ni: readUint(buf, p + 30, 4),
          nj: readUint(buf, p + 34, 4),
          la1: signMag(readUint(buf, p + 46, 4), 32) / 1e6,
          lo1: signMag(readUint(buf, p + 50, 4), 32) / 1e6,
          di: readUint(buf, p + 63, 4) / 1e6,
          dj: readUint(buf, p + 67, 4) / 1e6,
        };
      } else if (num === 4) {
        category = buf[p + 9];
        parameter = buf[p + 10];
      } else if (num === 5) {
        const template = readUint(buf, p + 9, 2);
        if (template !== 3) throw new Error(`GRIB2: data template ${template}`);
        s5 = p;
      } else if (num === 6) {
        if (buf[p + 5] !== 255)
          throw new Error('GRIB2: bitmaps are not supported');
      } else if (num === 7) {
        if (!grid || s5 < 0) throw new Error('GRIB2: data before its grid');
        fields.push({
          ...grid,
          category,
          parameter,
          values: unpackComplex(buf, s5, p, len),
        });
      }
      p += len;
    }
    offset = end;
  }
  return fields;
}

/** Tenths of a metre a second: plenty for drawing, and short in JSON. */
const tenths = (values) => Array.from(values, (v) => Math.round(v * 10));

export function toWindField(fields, refTime) {
  const u = fields.find((f) => f.category === 2 && f.parameter === 2);
  const v = fields.find((f) => f.category === 2 && f.parameter === 3);
  if (!u || !v) throw new Error('GRIB2: UGRD/VGRD not both present');
  if (u.values.length !== u.ni * u.nj || v.values.length !== u.values.length) {
    throw new Error('GRIB2: grid size mismatch');
  }
  return {
    refTime,
    ni: u.ni,
    nj: u.nj,
    la1: u.la1,
    lo1: u.lo1,
    dx: u.di,
    dy: u.dj,
    u: tenths(u.values),
    v: tenths(v.values),
  };
}

/** NOMADS' filter for one GFS file, cut down to the 10 m wind. */
export function gfsUrl(cycle, fh) {
  const t = new Date(cycle);
  const ymd = t.toISOString().slice(0, 10).replace(/-/g, '');
  const hh = String(t.getUTCHours()).padStart(2, '0');
  const fff = String(fh).padStart(3, '0');
  return (
    'https://nomads.ncep.noaa.gov/cgi-bin/filter_gfs_1p00.pl' +
    `?dir=%2Fgfs.${ymd}%2F${hh}%2Fatmos&file=gfs.t${hh}z.pgrb2.1p00.f${fff}` +
    '&var_UGRD=on&var_VGRD=on&lev_10_m_above_ground=on'
  );
}

/** Newest GFS runs worth asking for, newest first (runs land ~4h after nominal). */
export function gfsRuns(now, count = 3) {
  const start = Math.floor((now - 5 * HOUR) / (6 * HOUR)) * 6 * HOUR;
  return Array.from({ length: count }, (_, i) => start - i * 6 * HOUR);
}

/** Every time the slider offers around a run, oldest first. */
export function windTimes(run) {
  const out = [];
  for (let h = -WIND_PAST_H; h <= WIND_AHEAD_H; h += WIND_STEP_H) {
    out.push(run + h * HOUR);
  }
  return out;
}

/** The GFS file (cycle, forecast hour) that holds the wind at `t`. */
export function frameSource(t, run) {
  const cycle = t >= run ? run : Math.floor(t / (6 * HOUR)) * 6 * HOUR;
  return { cycle, fh: Math.round((t - cycle) / HOUR) };
}

const iso = (t) => new Date(t).toISOString();

function parseTime(value) {
  if (value === null || value === undefined || value === '') return NaN;
  if (/^-?\d+$/.test(String(value).trim())) return Number(value);
  return Date.parse(String(value));
}

/**
 * @param {object} [options]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {() => number} [options.now]
 */
export function createGfsWind({
  fetchImpl = globalThis.fetch,
  now = Date.now,
} = {}) {
  let newest = null;
  let probing = null;
  const files = new Map();
  const inflight = new Map();
  let downloads = 0;
  const waiting = [];

  async function gently(job) {
    while (downloads >= MAX_DOWNLOADS) {
      await new Promise((resolve) => waiting.push(resolve));
    }
    downloads++;
    try {
      return await job();
    } finally {
      downloads--;
      waiting.shift()?.();
    }
  }

  /** Decoded GFS file; null when NOMADS doesn't have it yet / any more. */
  function gfsFile(cycle, fh) {
    const key = `${cycle}/${fh}`;
    const hit = files.get(key);
    if (hit) {
      files.delete(key);
      files.set(key, hit);
      return Promise.resolve(hit);
    }
    let job = inflight.get(key);
    if (!job) {
      const startedAt = now();
      job = gently(async () => {
        const signal = AbortSignal.timeout(GFS_WIND_TIMEOUT_MS);
        const res = await fetchImpl(gfsUrl(cycle, fh), {
          signal,
          headers: {
            'user-agent':
              'FlightWeb/0.1 (GFS wind field; https://github.com/PanYQ136/Flightweb)',
          },
        });
        // 403 is NOMADS' "Request for Future Data"; 404 is a file it no longer has.
        if (res.status === 403 || res.status === 404) {
          res.body?.cancel?.().catch(() => {});
          return null;
        }
        if (!res.ok) {
          res.body?.cancel?.().catch(() => {});
          throw new Error(`NOMADS ${res.status}`);
        }
        const raw = new Uint8Array(await res.arrayBuffer());
        if (raw.byteLength > MAX_GRIB_BYTES)
          throw new Error('NOMADS file too large');
        return toWindField(decodeGrib2(raw), iso(cycle));
      })
        .then((field) => {
          reportSourceResult(CAPABILITY, UPSTREAM_ID, {
            ok: Boolean(field),
            error: field ? undefined : 'not_on_nomads',
            ms: now() - startedAt,
            cooldownMs: 60_000,
          });
          if (field) {
            files.set(key, field);
            while (files.size > MAX_FILES)
              files.delete(files.keys().next().value);
          }
          return field;
        })
        .catch((error) => {
          reportSourceResult(CAPABILITY, UPSTREAM_ID, {
            ok: false,
            error: error?.message || String(error),
            ms: now() - startedAt,
            cooldownMs: 60_000,
          });
          throw error;
        })
        .finally(() => inflight.delete(key));
      inflight.set(key, job);
    }
    return job;
  }

  /** Newest run on NOMADS. A failed check keeps the run already known. */
  function newestRun() {
    if (newest && now() - newest.checkedAt < RUN_TTL_MS) {
      return Promise.resolve(newest.run);
    }
    if (probing) return probing;
    probing = (async () => {
      let lastError = null;
      for (const run of gfsRuns(now())) {
        if (newest && run <= newest.run) return newest.run;
        try {
          if (await gfsFile(run, 0)) return run;
        } catch (error) {
          lastError = error;
        }
      }
      if (newest) return newest.run;
      throw lastError ?? new Error('No GFS run available');
    })()
      .then((run) => {
        newest = { run, checkedAt: now() };
        return run;
      })
      .finally(() => {
        probing = null;
      });
    return probing;
  }

  /** @returns {Promise<{ status: number, body: object }>} */
  async function answer(params) {
    let run;
    try {
      run = await newestRun();
    } catch {
      return { status: 502, body: { ok: false, error: 'wind_unavailable' } };
    }
    if (!params.has('t')) {
      return {
        status: 200,
        body: {
          ok: true,
          source: SOURCE,
          scope: SCOPE,
          run: iso(run),
          times: windTimes(run).map(iso),
          fetchedAt: iso(now()),
        },
      };
    }
    const asked = parseTime(params.get('run'));
    const t = parseTime(params.get('t'));
    if (
      !Number.isFinite(asked) ||
      asked % (6 * HOUR) !== 0 ||
      asked > run ||
      !windTimes(asked).includes(t)
    ) {
      return { status: 400, body: { ok: false, error: 'not_a_wind_time' } };
    }
    const { cycle, fh } = frameSource(t, asked);
    if (cycle < now() - KEEP_MS) {
      return {
        status: 404,
        body: { ok: false, error: 'older_than_nomads_keeps' },
      };
    }
    try {
      // A file not posted yet (or already cleared) is also in the run 6h before.
      const exact = await gfsFile(cycle, fh);
      const field = exact ?? (await gfsFile(cycle - 6 * HOUR, fh + 6));
      if (!field) {
        return { status: 404, body: { ok: false, error: 'not_on_nomads' } };
      }
      return {
        status: 200,
        body: {
          ok: true,
          source: SOURCE,
          scope: SCOPE,
          run: iso(asked),
          exact: Boolean(exact),
          fetchedAt: iso(now()),
          ...field,
        },
      };
    } catch (error) {
      return {
        status: 502,
        body: { ok: false, error: 'wind_unavailable', detail: error?.message },
      };
    }
  }

  return {
    newestRun,
    answer,
    _reset() {
      newest = null;
      probing = null;
      files.clear();
      inflight.clear();
      downloads = 0;
      waiting.length = 0;
    },
  };
}

export function gfsWindProxy(options = {}) {
  const provider = createGfsWind(options);
  const allow = makeRateLimiter({ windowMs: 60_000, max: 60, globalMax: 240 });

  async function handler(req, res) {
    if (admitReadMethod(req, res)) return;
    if (admitSameSiteKeyless(req, res)) return;
    if (!allow(clientNetworkKey(req))) {
      sendJson(
        req,
        res,
        429,
        { ok: false, error: 'Rate limit exceeded' },
        { 'cache-control': 'no-store', 'retry-after': '10' },
      );
      return;
    }
    req.resume?.();
    let params;
    try {
      params = new URL(req.url || '/', 'http://localhost').searchParams;
    } catch {
      params = new URLSearchParams();
    }
    const { status, body } = await provider.answer(params);
    const cacheControl =
      status === 200
        ? params.has('t')
          ? 'private, max-age=1800'
          : 'private, max-age=300'
        : 'no-store';
    sendJson(req, res, status, body, {
      'x-source': SOURCE,
      'cache-control': cacheControl,
    });
  }

  function install(server) {
    server.middlewares.use('/api/gfs-wind', handler);
  }

  return {
    name: 'gfs-wind',
    configureServer: install,
    configurePreviewServer: install,
    provider,
  };
}
