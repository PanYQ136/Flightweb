import {
  flightDetailModel,
  loadAirportLibrary,
} from '../data/flightDetailModel.js';
import { trackProfileSeries } from '../data/trackProfile.js';
import { createWeatherFetchers } from './flightDetailWeather.js';

const BEIJING_DATE_KEY = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function beijingDateKey(now = new Date()) {
  const parts = BEIJING_DATE_KEY.formatToParts(now);
  const values = Object.fromEntries(
    parts
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, part.value]),
  );
  return `${values.year}-${values.month}-${values.day}`;
}

/**
 * Data-source side of the flight detail card: OpenSky profile / daily flight
 * log, adsbdb metadata, Variflight rotation/cabin, airport library shards and
 * airport weather. No DOM reads or painting live here — callers pass a repaint
 * callback and state getters so the controller remains the single owner of
 * `last` / `lastDetail` and the card stays a strict one-way dependency.
 */
export function createFlightDetailSources({
  root,
  getLast,
  getLastDetail,
  setLast,
  getProfileSeries,
  repaint,
}) {
  const profileCache = new Map();
  let profileKey = null;
  let profileState = 'idle'; // idle | loading | done | empty | failed
  let profileSeq = 0;

  const flightLogCache = new Map();
  let flightLogKey = null;
  let flightLogState = 'idle'; // idle | loading | done | empty | failed
  let flightLogSeq = 0;

  const variflight = {
    ops: { cache: new Map(), key: null, query: null, state: 'idle', seq: 0 },
    cabin: {
      cache: new Map(),
      key: null,
      query: null,
      state: 'idle',
      seq: 0,
    },
  };

  const metaCache = new Map();
  let metaKey = null;

  let airportsRequested = false;
  let airportsKey = '';
  let airportsState = 'idle'; // idle | loading | done | failed

  const state = {
    weatherKey: null,
    weather: null,
    forecast: null,
    destWeatherKey: null,
    destWeather: null,
    destTaf: null,
    tafAutoIcao: null,
    destForecast: null,
    destForecastKey: null,
    forecastKey: null,
  };

  function rememberProfile(icao, rows) {
    profileCache.delete(icao);
    profileCache.set(icao, rows);
    while (profileCache.size > 12)
      profileCache.delete(profileCache.keys().next().value);
  }

  /**
   * 展开详情卡时按需取 OpenSky `/tracks/all`；服务端已有 60s 缓存与限流。
   * 只补剖面，地图主航迹仍由 tracking/historyTrack 自己维护。
   */
  function ensureProfile(icao) {
    if (!icao || profileKey === icao) return;
    profileKey = icao;
    if (profileCache.has(icao)) {
      profileState = 'done';
      return;
    }
    profileState = 'loading';
    const seq = ++profileSeq;
    fetch(`/api/flights/track?icao24=${encodeURIComponent(icao)}`, {
      signal: AbortSignal.timeout(8000),
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((payload) => {
        if (seq !== profileSeq) return;
        const rows = payload ? trackProfileSeries(payload) : [];
        if (rows.length >= 2) {
          rememberProfile(icao, rows);
          profileState = 'done';
        } else {
          profileState = 'empty';
        }
        if (getLast()?.icao24 === icao && !root.hidden) repaint();
      })
      .catch(() => {
        if (seq !== profileSeq) return;
        profileState = 'failed';
        if (getLast()?.icao24 === icao && !root.hidden) repaint();
      });
  }

  /** adsb.fi/HexDB 单机元数据只补空字段，绝不覆盖 adsbdb 已给的注册号/机型。 */
  function withLocalMeta(detail) {
    if (!detail || detail.sourceMode === 'demo') return detail;
    const meta = metaCache.get(detail.icao24);
    if (!meta) return detail;
    const patch = {};
    if (!detail.registration && meta.registration)
      patch.registration = meta.registration;
    if (!detail.typeCode && meta.typeCode) patch.typeCode = meta.typeCode;
    if (!detail.typeName && meta.typeName) patch.typeName = meta.typeName;
    if (detail.ageYears == null && Number.isFinite(meta.ageYears)) {
      patch.ageYears = meta.ageYears;
      patch.ageApproximate = true;
    } else if (detail.ageYears == null && Number.isFinite(meta.year)) {
      const age = new Date().getFullYear() - meta.year;
      if (age >= 0 && age < 100) {
        patch.ageYears = age;
        patch.ageApproximate = true;
      }
    }
    return Object.keys(patch).length ? { ...detail, ...patch } : detail;
  }

  function ensureMeta(icao) {
    if (!icao || metaKey === icao) return;
    // 演示机队的合成 hex 会撞真实飞机（a1e015 在 adsbdb 是 Diamond DA 40），
    // 详情卡不得用外部元数据覆盖演示机型/注册号，也不为此消耗上游额度。
    if (getLastDetail()?.sourceMode === 'demo') return;
    metaKey = icao;
    if (metaCache.has(icao)) return;
    // 一条链：adsbdb → HexDB → adsb.fi。服务端负责主备切换，前端不再单独
    // 打 /api/adsbfi/hex，避免同一架飞机两次请求、两套字段口径。
    fetch(`/api/adsbdb/type/${encodeURIComponent(icao)}`, {
      signal: AbortSignal.timeout(8000),
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((payload) => {
        if (!payload?.found) return;
        metaCache.set(icao, {
          registration: payload.registration,
          typeCode: payload.typeCode,
          typeName: payload.typeName,
          ageYears: payload.ageYears,
          year: payload.year,
          source: payload.source,
        });
        while (metaCache.size > 40)
          metaCache.delete(metaCache.keys().next().value);
        if (getLast()?.icao24 === icao) {
          setLast(flightDetailModel(withLocalMeta(getLastDetail())));
          if (!root.hidden) repaint();
        }
      })
      .catch(() => {
        /* 元数据是加分项；失败保持原字段的“源未提供”。 */
      });
  }

  function rememberFlightLog(icao, flights) {
    flightLogCache.delete(icao);
    flightLogCache.set(icao, flights);
    while (flightLogCache.size > 40)
      flightLogCache.delete(flightLogCache.keys().next().value);
  }

  /**
   * OpenSky `/flights/aircraft` is night-batched and only covers complete days,
   * so this is explicitly “yesterday”, not a live movement log. Fetch lazily
   * when the block is opened; cache per airframe for the card's lifetime.
   */
  function ensureFlightLog(icao) {
    if (!icao || flightLogKey === icao) return;
    flightLogKey = icao;
    if (flightLogCache.has(icao)) {
      flightLogState = 'done';
      return;
    }
    flightLogState = 'loading';
    const seq = ++flightLogSeq;
    fetch(`/api/flights/history?icao24=${encodeURIComponent(icao)}&days=1`, {
      signal: AbortSignal.timeout(10000),
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((payload) => {
        if (seq !== flightLogSeq) return;
        const flights = Array.isArray(payload?.flights) ? payload.flights : [];
        if (flights.length) {
          rememberFlightLog(icao, flights);
          flightLogState = 'done';
        } else {
          flightLogState = 'empty';
        }
        if (getLast()?.icao24 === icao && !root.hidden) repaint();
      })
      .catch(() => {
        if (seq !== flightLogSeq) return;
        flightLogState = 'failed';
        if (getLast()?.icao24 === icao && !root.hidden) repaint();
      });
  }

  function flightLookupParams(m) {
    const code = (end) => end?.iata || end?.icao || end?.code || '';
    const date = beijingDateKey();
    const params = new URLSearchParams();
    if (m?.icao24) params.set('icao24', m.icao24);
    params.set('callsign', m?.callsign || '');
    params.set('dep', code(m?.originDetail));
    params.set('arr', code(m?.destinationDetail));
    params.set('date', date);
    return params;
  }

  function ensureVariflight(kind, m) {
    const block = variflight[kind];
    if (!m?.icao24) return;
    // Route enrichment can add callsign/dep/arr after the panel opened. Key by
    // the actual query so a later, more complete lookup is not skipped.
    const query = flightLookupParams(m).toString();
    const cacheKey = `${m.icao24}:${query}`;
    if (block.key === m.icao24 && block.query === query) return;
    // Commit the new key before the cache-hit return so paint() sees the same
    // query as the cached entry instead of falling back to an idle state.
    block.key = m.icao24;
    block.query = query;
    // Any query switch invalidates the previous in-flight lookup; otherwise a
    // late failure from the old query can overwrite the cached new state.
    const seq = ++block.seq;
    if (block.cache.has(cacheKey)) {
      // Map preserves insertion order: re-insert the hit so the 20-entry cap
      // evicts the least-recently used query, not the hottest one.
      const hit = block.cache.get(cacheKey);
      block.cache.delete(cacheKey);
      block.cache.set(cacheKey, hit);
      block.state = 'done';
      return;
    }
    block.state = 'loading';
    fetch(`/api/variflight/${kind}?${flightLookupParams(m)}`, {
      signal: AbortSignal.timeout(kind === 'ops' ? 6000 : 5000),
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((payload) => {
        if (seq !== block.seq) return;
        if (payload?.ok && payload.data) {
          block.cache.delete(cacheKey);
          block.cache.set(cacheKey, payload.data);
          while (block.cache.size > 20)
            block.cache.delete(block.cache.keys().next().value);
          block.state = 'done';
        } else if (payload?.ok === false || payload === null) {
          // Server degradation is HTTP 200 + {ok:false,degraded:true}. It is
          // a failed request, not proof that the source has no data.
          block.state = 'failed';
        } else {
          block.state = 'empty';
        }
        if (getLast()?.icao24 === m.icao24 && !root.hidden) repaint();
      })
      .catch(() => {
        if (seq !== block.seq) return;
        block.state = 'failed';
        if (getLast()?.icao24 === m.icao24 && !root.hidden) repaint();
      });
  }

  function getProfile(icao) {
    return {
      cached: icao ? profileCache.get(icao) || null : null,
      state: icao && profileKey === icao ? profileState : 'idle',
    };
  }

  function resetProfileLookup() {
    profileKey = null;
    profileSeq += 1;
  }

  function getFlightLog(icao) {
    return {
      state: icao && flightLogKey === icao ? flightLogState : 'idle',
      flights: (icao && flightLogCache.get(icao)) || [],
    };
  }

  function getVariflight(kind, icao, query) {
    const block = variflight[kind];
    const match = block.key === icao && block.query === query;
    return {
      state: match ? block.state : 'idle',
      data: icao ? block.cache.get(`${icao}:${query}`) || null : null,
    };
  }

  const {
    fetchMetar,
    fetchForecast,
    fetchDestMetar,
    fetchTaf,
    fetchDestForecast,
  } = createWeatherFetchers({
    getWeatherKey: () => state.weatherKey,
    setWeather: (value) => {
      state.weather = value;
    },
    getForecastKey: () => state.forecastKey,
    setForecastKey: (value) => {
      state.forecastKey = value;
    },
    setForecast: (value) => {
      state.forecast = value;
    },
    getDestWeatherKey: () => state.destWeatherKey,
    setDestWeather: (value) => {
      state.destWeather = value;
    },
    setDestTaf: (value) => {
      state.destTaf = value;
    },
    getDestForecastKey: () => state.destForecastKey,
    setDestForecastKey: (value) => {
      state.destForecastKey = value;
    },
    setDestForecast: (value) => {
      state.destForecast = value;
    },
    isHidden: () => root.hidden,
    repaint,
  });

  /**
   * 机场库按起降机场代码懒加载：只拉 IATA/ICAO 首字母分片，不下载 5 MB
   * 全量包。详情卡先用占位符正常渲染（不因 await 卡住整张卡），所需分片
   * 到货后重算模型并重绘，英文名/坐标/频率随后补齐。
   */
  function ensureAirports() {
    const current = getLast();
    if (!current) return;
    const codes = [];
    for (const end of [current.originDetail, current.destinationDetail]) {
      if (!end) continue;
      for (const code of [end.iata, end.icao, end.code]) {
        if (code) codes.push(code);
      }
    }
    const key = codes.join('|');
    if (!key || (airportsRequested && key === airportsKey)) return;
    airportsKey = key;
    airportsRequested = true;
    airportsState = 'loading';
    loadAirportLibrary(codes)
      .then(() => {
        airportsState = 'done';
        const latestDetail = getLastDetail();
        if (!latestDetail) return;
        setLast(flightDetailModel(withLocalMeta(latestDetail)));
        const latest = getLast();
        fetchForecast(latest?.originDetail?.icao, latest?.originDetail?.open);
        fetchDestForecast(
          latest?.destinationDetail?.icao,
          latest?.destinationDetail?.open,
        );
        if (!root.hidden) repaint();
      })
      .catch(() => {
        // R6：chunk 加载失败（离线 / 部署错配）要能看见、能重试。
        airportsState = 'failed';
        if (!root.hidden) repaint();
      });
  }

  function retryAirports() {
    airportsRequested = false;
    airportsKey = '';
    airportsState = 'idle';
    ensureAirports();
    if (!root.hidden) repaint();
  }

  function clearWeatherState() {
    state.weatherKey = null;
    state.weather = null;
    state.forecast = null;
    state.forecastKey = null;
    state.destWeatherKey = null;
    state.destWeather = null;
    state.destTaf = null;
    state.destForecast = null;
    state.destForecastKey = null;
  }

  return {
    state,
    withLocalMeta,
    ensureMeta,
    ensureProfile,
    getProfile,
    resetProfileLookup,
    ensureFlightLog,
    getFlightLog,
    flightLookupParams,
    ensureVariflight,
    getVariflight,
    fetchMetar,
    fetchForecast,
    fetchDestMetar,
    fetchTaf,
    fetchDestForecast,
    ensureAirports,
    retryAirports,
    clearWeatherState,
    get airportsState() {
      return airportsState;
    },
  };
}
