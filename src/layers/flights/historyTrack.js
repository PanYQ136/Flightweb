/**
 * 增强 A：本地历史航迹（按需加载，boot 零请求）。
 *
 * 契约：/api/flights/track/local 返回 path=[[epochSec,lat,lon,altM,trk,0],...]。
 * LRU ≤20 条 (icao24:hours)；>400 点等距降采样且保首尾；entity id 前缀 hist-<icao24>。
 * Cesium 懒加载：单测可注入 toPosition/fetchImpl，node 测试图不拉 Cesium。
 */
const MAX_ENTRIES = 20;
const MAX_POINTS = 400;

/** 等距降采样，保首尾；n<=max 原样返回。 */
export function downsamplePath(path, max = MAX_POINTS) {
  if (!Array.isArray(path) || path.length <= max) return path || [];
  const stride = (path.length - 1) / (max - 1);
  const out = [];
  for (let i = 0; i < max; i++) out.push(path[Math.round(i * stride)]);
  out[0] = path[0];
  out[max - 1] = path[path.length - 1];
  return out;
}

export function createHistoryTrack(viewer, { fetchImpl, toPosition } = {}) {
  const doFetch = fetchImpl || ((...a) => fetch(...a));
  const lru = new Map(); // key → { entities, positions, count, at, rows }
  const inFlight = new Map();
  const activeEntityByIcao = new Map();
  const loadGenByIcao = new Map();
  let clearGen = 0;

  const positionOf = async (lon, lat, alt) => {
    if (toPosition) return toPosition(lon, lat, alt);
    const Cesium = await import('cesium');
    return Cesium.Cartesian3.fromDegrees(lon, lat, alt);
  };

  function removeActiveEntity(id) {
    const prev = activeEntityByIcao.get(id);
    if (prev) {
      viewer.entities.remove(prev);
      activeEntityByIcao.delete(id);
    }
  }

  async function showEntity(id, positions, source = 'local') {
    const prev = activeEntityByIcao.get(id);
    if (prev) viewer.entities.remove(prev);
    const Cesium = toPosition ? null : await import('cesium');
    const cesiumColor = toPosition
      ? null
      : source === 'variflight'
        ? Cesium.Color.ORANGE
        : Cesium.Color.CYAN;
    let entity;
    try {
      entity = viewer.entities.add({
        id: `hist-${id}`,
        polyline: {
          positions,
          width: 2,
          material: toPosition
            ? { color: source === 'variflight' ? 'orange' : 'cyan' }
            : cesiumColor.withAlpha(0.7),
          arcType: toPosition ? 'geodesic' : Cesium.ArcType.GEODESIC,
        },
      });
    } catch (err) {
      if (prev) {
        try {
          viewer.entities.add(prev);
          activeEntityByIcao.set(id, prev);
        } catch {
          activeEntityByIcao.delete(id);
        }
      }
      throw err;
    }
    activeEntityByIcao.set(id, entity);
    return entity;
  }

  function evictIfNeeded() {
    while (lru.size > MAX_ENTRIES) {
      const oldest = [...lru.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (!oldest) break;
      const [oldKey, oldEntry] = oldest;
      const oldId = oldKey.split(':')[0];
      for (const e of oldEntry.entities) {
        if (activeEntityByIcao.get(oldId) === e)
          activeEntityByIcao.delete(oldId);
        viewer.entities.remove(e);
      }
      lru.delete(oldKey);
    }
  }

  function clear(icao24) {
    if (!icao24) {
      clearGen += 1;
      for (const id of [...activeEntityByIcao.keys()]) removeActiveEntity(id);
    } else {
      const id = String(icao24).toLowerCase();
      loadGenByIcao.set(id, (loadGenByIcao.get(id) || 0) + 1);
      removeActiveEntity(id);
    }
    for (const [key, entry] of [...lru.entries()]) {
      if (!icao24 || key.startsWith(`${String(icao24).toLowerCase()}:`)) {
        for (const e of entry.entities) viewer.entities.remove(e);
        lru.delete(key);
      }
    }
  }

  function supplementalUrl(id, context) {
    const params = new URLSearchParams({ icao24: id });
    for (const field of [
      'callsign',
      'fnum',
      'dep',
      'arr',
      'date',
      'lat',
      'lon',
    ]) {
      const value = String(context?.[field] ?? '').trim();
      if (value) params.set(field, value);
    }
    return `/api/variflight/track?${params}`;
  }

  async function load(icao24, hours = 24, context = {}) {
    const id = String(icao24 || '').toLowerCase();
    if (!/^[0-9a-f]{6}$/.test(id)) return { ok: false, reason: 'bad-id' };
    const h = [6, 24, 72].includes(Number(hours)) ? Number(hours) : 24;
    const key = `${id}:${h}`;
    const cGen = clearGen;
    const gen = (loadGenByIcao.get(id) || 0) + 1;
    loadGenByIcao.set(id, gen);
    const hit = lru.get(key);
    if (hit) {
      hit.at = Date.now();
      if (
        hit.positions?.length >= 2 &&
        activeEntityByIcao.get(id) !== hit.entities[0]
      ) {
        const entity = await showEntity(id, hit.positions, hit.source);
        if (clearGen !== cGen || loadGenByIcao.get(id) !== gen) {
          viewer.entities.remove(entity);
          if (activeEntityByIcao.get(id) === entity)
            activeEntityByIcao.delete(id);
          return { ok: false, reason: 'superseded' };
        }
        hit.entities = [entity];
      }
      return {
        ok: true,
        cached: true,
        count: hit.count,
        source: hit.source,
      };
    }
    let promise = inFlight.get(key);
    if (!promise) {
      promise = (async () => {
        let body;
        try {
          const res = await doFetch(
            `/api/flights/track/local?icao24=${id}&hours=${h}`,
            { signal: AbortSignal.timeout(8000) },
          );
          if (!res.ok) return { ok: false, reason: `http-${res.status}` };
          body = await res.json();
        } catch (err) {
          return { ok: false, reason: err?.name || 'fetch-failed' };
        }
        const path = Array.isArray(body?.path) ? body.path : [];
        let pts = path.length ? downsamplePath(path, MAX_POINTS) : null;
        let source = 'local';
        if (!pts) {
          if (!context?.callsign && !context?.fnum)
            return { ok: false, reason: 'empty' };
          let supplementalBody;
          try {
            const supplementalRes = await doFetch(
              supplementalUrl(id, context),
              { signal: AbortSignal.timeout(8000) },
            );
            if (!supplementalRes.ok)
              return { ok: false, reason: `http-${supplementalRes.status}` };
            supplementalBody = await supplementalRes.json();
            if (supplementalBody?.ok !== true)
              return {
                ok: false,
                reason: supplementalBody?.reason || 'upstream-error',
              };
          } catch (err) {
            return { ok: false, reason: err?.name || 'fetch-failed' };
          }
          const lines = Array.isArray(supplementalBody?.data?.lines)
            ? supplementalBody.data.lines
            : [];
          const rows = lines
            .filter(
              (row) =>
                row &&
                Number.isFinite(Number(row.lat ?? row.latitude)) &&
                Number.isFinite(Number(row.lon ?? row.longitude)),
            )
            .map((row) => [
              null,
              Number(row.lat ?? row.latitude),
              Number(row.lon ?? row.longitude),
              0,
              null,
              null,
            ]);
          if (rows.length < 2) return { ok: false, reason: 'empty' };
          pts = downsamplePath(rows, MAX_POINTS);
          source = 'variflight';
        }
        const positions = [];
        for (const r of pts) {
          if (
            !Array.isArray(r) ||
            !Number.isFinite(r[1]) ||
            !Number.isFinite(r[2])
          )
            continue;
          positions.push(await positionOf(r[2], r[1], Number(r[3]) || 0));
        }
        if (positions.length < 2)
          return { ok: false, reason: 'too-few-points' };
        return { ok: true, positions, pts, source };
      })().finally(() => {
        if (inFlight.get(key) === promise) inFlight.delete(key);
      });
      inFlight.set(key, promise);
    }
    const res = await promise;
    if (!res.ok) return res;
    if (clearGen !== cGen || loadGenByIcao.get(id) !== gen) {
      return { ok: false, reason: 'superseded' };
    }
    const entity = await showEntity(id, res.positions, res.source);
    if (clearGen !== cGen || loadGenByIcao.get(id) !== gen) {
      viewer.entities.remove(entity);
      if (activeEntityByIcao.get(id) === entity) activeEntityByIcao.delete(id);
      return { ok: false, reason: 'superseded' };
    }
    lru.set(key, {
      entities: [entity],
      positions: res.positions,
      count: res.positions.length,
      at: Date.now(),
      rows: res.pts,
      source: res.source,
    });
    evictIfNeeded();
    return {
      ok: true,
      cached: false,
      count: res.positions.length,
      source: res.source,
    };
  }

  function dispose() {
    clear(null);
  }

  function series(icao24, hours = 24) {
    const id = String(icao24 || '').toLowerCase();
    const h = [6, 24, 72].includes(Number(hours)) ? Number(hours) : 24;
    const hit = lru.get(`${id}:${h}`);
    return hit ? profileFromRows(hit.rows) : null;
  }

  /** Verify-only: seed rows into LRU (no fetch, no Cesium entity). */
  function seedRows(icao24, rows, hours = 24) {
    const id = String(icao24 || '').toLowerCase();
    if (!/^[0-9a-f]{6}$/.test(id) || !Array.isArray(rows) || rows.length < 2)
      return { ok: false, reason: 'bad-seed' };
    const h = [6, 24, 72].includes(Number(hours)) ? Number(hours) : 24;
    lru.set(`${id}:${h}`, {
      entities: [],
      count: rows.length,
      at: Date.now(),
      rows,
    });
    evictIfNeeded();
    return { ok: true, count: rows.length };
  }

  return { load, clear, dispose, size: () => lru.size, series, seedRows };
}

/** 球面距离（m），剖面速度推导用；纯函数可单测。 */
export function haversineM(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

/**
 * R8：高度/速度剖面序列（仅读 LRU 缓存，不发请求）。
 * 速度由相邻航迹点球面距离/时间差推导（标注为推导值），缺失点跳过。
 * @returns {Array<{tMs:number,altM:number|null,speedKmh:number|null}>|null}
 */
export function profileFromRows(rows, max = 60) {
  if (!Array.isArray(rows) || rows.length < 2) return null;
  const pts = downsamplePath(rows, max);
  const out = [];
  for (let i = 0; i < pts.length; i++) {
    const r = pts[i];
    if (!Array.isArray(r) || !Number.isFinite(r[0])) continue;
    const altM = Number.isFinite(r[3]) ? r[3] : null;
    let speedKmh = null;
    const p = pts[i - 1];
    if (
      p &&
      Number.isFinite(p[0]) &&
      Number.isFinite(p[1]) &&
      Number.isFinite(p[2]) &&
      Number.isFinite(r[1]) &&
      Number.isFinite(r[2]) &&
      r[0] > p[0]
    ) {
      speedKmh = Math.round(
        (haversineM(p[1], p[2], r[1], r[2]) / (r[0] - p[0])) * 3.6,
      );
    }
    // UI 广度扩展（回放）：additive 暴露经纬度航点；剖面消费者只读
    // tMs/altM/speedKmh，新增字段不影响既有口径与断言。
    out.push({
      tMs: r[0] * 1000,
      altM,
      speedKmh,
      lat: Number.isFinite(r[1]) ? r[1] : null,
      lon: Number.isFinite(r[2]) ? r[2] : null,
    });
  }
  return out.length >= 2 ? out : null;
}
