/**
 * OurAirports 静态库访问器（按首字母分片，懒加载）。
 *
 * 只提供英文/代码/坐标/跑道信息，中文名仍由 airportNamesZh.js（R8）提供。
 * 数据文件缺失或 JSON 为空时所有函数返回 null，绝不抛异常。
 *
 * 原实现把 5.18 MB 的 airportsOpen.json 作为单个动态 chunk；即使不进首屏，
 * 详情卡第一次出现仍要下载整包。按 ICAO/IATA 首字母拆成 26 个分片后，
 * 详情卡只请求起降机场所在的首字母分片（最大 K 约 513 KB，多数 < 400 KB）。
 *
 * 同步查询只读已加载分片；调用方必须先 await loadAirport(code) 或
 * loadAirportLibrary(codes)。loadAirports() 保留为“全量装载”兼容入口，
 * 仅测试/离线工具使用，生产路径不得调用。
 */

const LETTERS = Object.freeze(
  Array.from({ length: 26 }, (_, i) => String.fromCharCode(65 + i)),
);
/** 每个首字母再按第二字符 A–M / N–Z 分两片；最大 K 片约 256 KB。 */
const SHARD_KEYS = Object.freeze(
  LETTERS.flatMap((letter) => [`${letter}A`, `${letter}B`]),
);

/** @type {Map<string, Record<string, object>>} 首字母 → code → 机场条目。 */
const shards = new Map();
/** @type {Map<string, Promise<Record<string, object>>>} 首字母 → 进行中的载入。 */
const pending = new Map();

/** 统一代码：去空白、转大写；非法返回 ''。 */
function normalizeCode(code) {
  return String(code || '')
    .trim()
    .toUpperCase();
}

/** 代码分片键：首字母 + 第二字符 A–M/N–Z；非法返回 ''。 */
function shardKey(code) {
  const c = normalizeCode(code);
  if (c.length < 3) return '';
  const first = c[0];
  if (!LETTERS.includes(first)) return '';
  return `${first}${c[1] <= 'M' ? 'A' : 'B'}`;
}

/**
 * 载入单个首字母分片；并发调用共享同一个 Promise，失败降级为空分片并缓存，
 * 避免详情卡因一次 chunk 失败反复重试同一路径。
 * @param {string} code ICAO/IATA
 * @returns {Promise<Record<string, object>>}
 */
export function loadAirport(code) {
  const key = shardKey(code);
  return key ? loadShard(key) : Promise.resolve({});
}

/**
 * 载入单个首字母分片；并发调用共享同一个 Promise，失败降级为空分片并缓存，
 * 避免详情卡因一次 chunk 失败反复重试同一路径。
 * @param {string} letter A-Z
 * @returns {Promise<Record<string, object>>}
 */
function loadShard(letter) {
  const cached = shards.get(letter);
  if (cached) return Promise.resolve(cached);
  const inflight = pending.get(letter);
  if (inflight) return inflight;

  const promise = import(`./airportsOpen/${letter}.json`)
    .then((mod) => {
      const data = mod?.default ?? mod;
      const airports = data?.airports || {};
      shards.set(letter, airports);
      return airports;
    })
    .catch(() => {
      const empty = {};
      shards.set(letter, empty);
      return empty;
    })
    .finally(() => {
      pending.delete(letter);
    });
  pending.set(letter, promise);
  return promise;
}

/**
 * 按代码列表批量载入所需分片。空/非法代码直接跳过，不触发请求。
 * @param {Iterable<string|null|undefined>} codes
 * @returns {Promise<void>}
 */
export function loadAirportLibrary(codes) {
  const keys = new Set();
  for (const code of codes || []) {
    const key = shardKey(code);
    if (key) keys.add(key);
  }
  return Promise.all([...keys].map((key) => loadShard(key))).then(
    () => undefined,
  );
}

/**
 * 全量载入所有分片（兼容测试与离线工具；生产调用方按代码懒加载）。
 * @returns {Promise<void>}
 */
export function loadAirports() {
  return Promise.all(SHARD_KEYS.map((key) => loadShard(key))).then(
    () => undefined,
  );
}

/** 任一分片已载入即视为可用；未载入时同步查询返回 null。 */
export function airportsLoaded() {
  return shards.size > 0;
}

/** IATA/ICAO → 精简机场条目；分片未载入或未知返回 null。 */
export function findOpenAirport(code) {
  const c = normalizeCode(code);
  if (!c) return null;
  const airports = shards.get(shardKey(c));
  return airports?.[c] || null;
}

/**
 * 面向详情卡的补充字段；缺失一律 null，不编造。
 * @returns {{nameEn:string|null, lat:number|null, lon:number|null, elevFt:number|null, runways:number|null, frequencies:Array<{type:string|null,description:string|null, mhz:number}>, country:string|null, scheduled:boolean|null}|null}
 */
export function airportOpenInfo(code) {
  const a = findOpenAirport(code);
  if (!a) return null;
  return {
    nameEn: a.name || null,
    lat: Number.isFinite(a.lat) ? a.lat : null,
    lon: Number.isFinite(a.lon) ? a.lon : null,
    elevFt: Number.isFinite(a.elevFt) ? a.elevFt : null,
    runways: Number.isFinite(a.runways) ? a.runways : null,
    frequencies: Array.isArray(a.frequencies)
      ? a.frequencies.filter(
          (f) => f && Number.isFinite(f.mhz) && f.mhz > 0 && f.mhz <= 999,
        )
      : [],
    country: a.country || null,
    scheduled: a.scheduled === true,
  };
}
