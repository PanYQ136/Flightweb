/**
 * server/providers/common/timeouts.js — 上游超时/预算常量的单一事实来源（E-6）。
 *
 * 纯集中化：数值与原先散落在各 provider 里的硬编码完全一致，只是改为从这里
 * 引用，避免同一上游的预算在多处漂移。各常量的实测依据注释随常量迁移。
 */

/**
 * Lifetime budget for one OpenSky global-snapshot attempt (head + ~0.7 MB body).
 * undici ties the response body to the request signal, so head and body must
 * share one budget. A throttled link trickles that payload at ~35 KB/s (>20 s)
 * while the head answers in ~1.5 s, so the previous 10 s budget aborted every
 * attempt and the proxy answered 502 "OpenSky proxy error" on an upstream 200.
 *
 * 2026-11-25 local measurement: the global /states/all?extended=1 head returns
 * 200, but the ~0.8 MB body was still incomplete after 65 s (654 KB received).
 * Waiting 60 s then retrying made the first cold request exceed 120 s, so the
 * app could not fall back at all. A bounded 15 s attempt now fails fast into the
 * regional snapshot; a timeout starts a cooldown instead of a second 15 s try.
 */
export const OPENSKY_SNAPSHOT_TIMEOUT_MS = process.env.VERCEL ? 10_000 : 15_000;
/** After a snapshot timeout, keep the next requests on the regional fallback. */
export const OPENSKY_TIMEOUT_COOLDOWN_MS = 5 * 60_000;
/** OAuth token endpoint budget; it answers in well under a second. */
export const OPENSKY_TOKEN_TIMEOUT_MS = 15_000;
/**
 * /api/flights/track backfill budget: matches the client's 8 s abandonment
 * contract (C12); token round-trip and upstream share this one signal (P1-5).
 */
export const OPENSKY_TRACK_TIMEOUT_MS = 8_000;
/** /v2/mil upstream deadline; the fetch previously had none and could hang a poll. */
export const ADSBLOL_MIL_TIMEOUT_MS = 12_000;
/**
 * adsb.lol regional point query. Fast on Vercel (fails at 13 ms) but measured
 * ~7.3 s from the self-hosted link on 2026-11-25. Three seconds made a manually
 * selected adsb.lol source silently fall through to adsb.fi even though the
 * source itself answered HTTP 200.
 */
export const ADSBLOL_POINT_TIMEOUT_MS = 8_000;
/** adsb.fi is reachable from Vercel egress (200/~2.5 s); adsb.lol fails in 13 ms. */
export const ADSBFI_TIMEOUT_MS = 6_000;
/** adsbdb.com route/aircraft lookup budget. */
export const ADSBDB_TIMEOUT_MS = 8_000;
/** HexDB route/aircraft fallback budget (reached through the local proxy). */
export const HEXDB_TIMEOUT_MS = 8_000;
/** OpenSky authenticated historical-flights/airport-flights budget. */
export const OPENSKY_HISTORY_TIMEOUT_MS = 10_000;
/** Local history SQLite query via python3 subprocess (count + track). */
export const HISTORY_QUERY_TIMEOUT_MS = 8_000;
/** planespotters photo-meta JSON round-trip (createPhoto fetchJson). */
export const PHOTO_JSON_TIMEOUT_MS = 10_000;
/** Photo image download from the allow-listed image hosts. */
export const PHOTO_IMAGE_TIMEOUT_MS = 12_000;
/** /api/photo-meta upstream JSON forward. */
export const PHOTO_META_TIMEOUT_MS = 10_000;
/** NOAA AWC METAR lookup budget. */
export const METAR_TIMEOUT_MS = 8_000;
/** Open-Meteo current-weather lookup budget. */
export const OPEN_METEO_TIMEOUT_MS = 8_000;
/**
 * QWeather current-weather lookup budget. The dedicated API Host answers
 * quickly in domestic network tests; the shorter budget leaves room for the
 * Seniverse/Open-Meteo fallback chain.
 */
export const QWEATHER_TIMEOUT_MS = 6_000;
/** Seniverse current-weather fallback budget (free account, city/coordinates). */
export const SENIVERSE_TIMEOUT_MS = 5_000;
/** WeatherCN (华风爱科) current-weather fallback budget; location lookup + observation share one signal. */
export const WEATHERCN_TIMEOUT_MS = 6_000;
/** NASA GIBS / 天地图 tile fetch budget (both imagery proxies). */
export const IMAGERY_TILE_TIMEOUT_MS = 15_000;
/**
 * X-Plane Scenery Gateway airport metadata + master zip. Domestic direct
 * measurements were ~2.4 s for the airport page and ~3–5 s for the pack; the
 * 20 s budget leaves room for a cold 1–2 MB zip without retrying blindly.
 */
export const XPLANE_GROUND_TIMEOUT_MS = 20_000;
/** FAA TFR keyless list; measured 200 / 14.7 KB / ~2.6 s. */
export const FAA_TFR_TIMEOUT_MS = 12_000;
/**
 * FAA NMS NOTAM lookup. ZSSS measured ~42 KB and KDFW ~1.0 MB; the token
 * endpoint answers in under a second. Keep the data budget generous enough
 * for a large US hub without retrying blindly.
 */
export const FAA_NMS_TIMEOUT_MS = 15_000;
export const FAA_NMS_TOKEN_TIMEOUT_MS = 10_000;

/**
 * 飞常准（Variflight）四类能力的上游单次预算。P0 骨架阶段上游报文契约尚未
 * 定稿，预算口径沿用方案确认文档：轨迹 8 s、运营态势（风险/前序链）6 s、
 * 机场大屏 6 s、舱内舒适度 5 s。
 */
export const VARIFLIGHT_TRACK_TIMEOUT_MS = 8_000;
export const VARIFLIGHT_OPS_TIMEOUT_MS = 6_000;
export const VARIFLIGHT_AIRPORT_BOARD_TIMEOUT_MS = 6_000;
export const VARIFLIGHT_CABIN_TIMEOUT_MS = 5_000;
/**
 * 熔断器：连续失败/超时达到阈值后进入开路状态，冷却期内直接返回降级桩，
 * 不再消耗上游配额；冷却结束后允许下一次试探请求。
 */
export const VARIFLIGHT_BREAKER_FAIL_THRESHOLD = 3;
export const VARIFLIGHT_BREAKER_COOLDOWN_MS = 60_000;
/** Measured baseline: USGS 2.5_day GeoJSON (~31-120 KB), fast CDN edge. */
export const USGS_QUAKES_TIMEOUT_MS = 5_000;
/** Measured baseline: NOAA AWC isigmet (~127 KB) + airsigmet (~8 KB) concurrent JSON fetch. */
export const AWC_SIGMET_TIMEOUT_MS = 6_000;
/** NOAA NHC CurrentStorms.json (small JSON; same-origin proxy for the weather suite). */
export const TYPHOON_TIMEOUT_MS = 8_000;
/** NASA EONET + GDACS RSS + NOAA/NWS active alerts (parallel, per-source budget). */
export const HAZARD_ALERTS_TIMEOUT_MS = 12_000;
/** NOAA SWPC space weather JSON trio (Kp / alerts / X-ray flares). */
export const SPACE_WEATHER_TIMEOUT_MS = 8_000;
/** NASA FIRMS MODIS global 24h active fire CSV (~770 KB keyless). */
export const FIRMS_TIMEOUT_MS = 20_000;
/** Georgia Tech IODA country outage events. */
export const IODA_TIMEOUT_MS = 12_000;
/** Element84 Earth Search / Copernicus Data Space STAC catalogue search. */
export const SENTINEL_TIMEOUT_MS = 15_000;
/** Mexico SSN últimos sismos page (plain HTTP, ~164 KB HTML). */
export const SSN_TIMEOUT_MS = 12_000;
/** NOAA NOMADS GFS 1-degree 10 m wind GRIB2 file. */
export const GFS_WIND_TIMEOUT_MS = 25_000;
/** NOAA nowCOAST GMGSI WMS tile fetch. */
export const CLOUD_TILE_TIMEOUT_MS = 15_000;
/** adsb.lol keyless point query (replaces paid airplanes.live). */
export const ADSB_LOL_POINT_TIMEOUT_MS = 10_000;
/** Camera snapshot/frame proxy budget (single upstream image). */
export const CCTV_FRAME_TIMEOUT_MS = 12_000;
