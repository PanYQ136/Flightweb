# FlightWeb · Real-Time Flight Tracking

[![CI](https://github.com/PanYQ136/Flightweb/actions/workflows/ci.yml/badge.svg)](https://github.com/PanYQ136/Flightweb/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node](https://img.shields.io/badge/Node-%3E%3D20.11-brightgreen.svg)](https://nodejs.org/)

**English** | [中文文档](README.zh-CN.md)

FlightWeb is an open-source, real-time flight-tracking web app built on
[CesiumJS](https://cesium.com/platform/cesiumjs/): a 3D globe with live
aircraft, 3D models and liveries, flight trails, follow/cockpit cameras,
24-hour history replay, airport departure/arrival boards, flight details, and
aviation weather (METAR/TAF). The frontend and its API proxies are served
from a single origin on a single port (4325) in development, preview, and
production alike.

> **Disclaimer:** FlightWeb is for informational and educational use only. It
> is **not for operational use** in flight planning or navigation. Always
> consult official sources (e.g. FAA NOTAMs, ATC) for operational decisions.

## Features

- **Live flights** — OpenSky viewport snapshots as the primary source, with
  adsb.fi regional fallback and adsb.lol for military traffic. The status bar
  always shows the actual source and snapshot freshness; degraded data is
  never disguised as "no flights".
- **3D presentation** — CesiumJS globe, 14 base aircraft models plus 61 CSL
  type models, airline liveries, contrails, and distance-aware label scaling.
  Asset fallback chain: type → family → airline livery → neutral primer → 2D
  icon, so a missing asset never renders a blank entity.
- **Follow & close-up cameras** — click to select, chase camera, cockpit
  view; close-ups render at true airframe scale.
- **History & replay** — local SQLite track store, OpenSky track backfill,
  24-hour replay with a timeline scrubber.
- **Information panels** — flight detail cards (route, aircraft, photos
  verified against registration), airport boards, METAR/TAF and live weather.
- **Basemaps** — Esri World Imagery by default; Tianditu (WGS84, proxied
  server-side), AMap (GCJ-02), and NASA GIBS selectable.
- **Offline demo mode** — `?demo=1` runs a deterministic synthetic fleet with
  no API keys and no network; demo data is explicitly labeled `DEMO`.
- **NOTAM layer (in development)** — FAA NMS-API integration: NOTAM/TFR
  geometry by airport or map viewport, server-side cached within FAA rate
  limits, rendered as polygons/points/lines on the globe.
- **Engineering** — one provider registry shared by Vite middleware and the
  production server; `node:test` unit tests, ESLint/TypeScript/i18n static
  checks, and build gates in CI.

## Quick start

Requires Node.js `>= 20.11` (verified on `v22.23.2`).

```bash
npm ci
cp .env.example .env.local   # fill in the keys you need; .env.local is gitignored
npm run dev                  # http://127.0.0.1:4325
```

No keys at all? Start with the offline demo:

```text
http://127.0.0.1:4325/?demo=1
http://127.0.0.1:4325/?demo=480     # pick a demo fleet size
```

Production build and start (Node only, no Vite needed at runtime):

```bash
npm run build
npm start                           # http://127.0.0.1:4325
HOST=0.0.0.0 npm start              # same port, exposed to the LAN
```

The port is fixed at `4325` for dev / preview / production by design.

## Configuration

Configuration is read from `.env.local`; see `.env.example` for the full
template. Any `VITE_`-prefixed variable is baked into the frontend bundle —
**never put secrets behind a `VITE_` prefix**; keys stay server-side.

Highlights:

| Variable | Purpose |
| --- | --- |
| `VITE_CESIUM_ION_TOKEN` | Optional; Cesium ion basemap (`?basemap=ion`), falls back to GIBS |
| `TIANDITU_KEY` | Tianditu tiles, proxied server-side so the key never reaches the browser |
| `VARIFLIGHT_MCP_URL` / `VARIFLIGHT_MCP_TOKEN` | Optional VariFlight data (flight chains, cabin, airport boards); missing = graceful degradation |
| `QWEATHER_API_HOST` / `QWEATHER_API_KEY` | Optional QWeather live weather |
| `NMS_API_KEY` / `NMS_API_SECRET` | FAA NMS-API credentials for the NOTAM layer (server-side only) |
| `FLIGHTWEB_TRUST_PROXY` | Trusted reverse-proxy IPs (comma-separated IPs only, never `1`/`true`) |

Unconfigured optional sources degrade gracefully: panels show "source
unavailable" instead of failing or faking empty results.

## API & data sources

All API routes are registered once in `server/providers/index.js` and shared
by the Vite dev server and `server.mjs`, so behavior cannot drift between
environments. Key routes are same-origin checked, IP rate-limited, and
circuit-broken; upstream keys never leave the server.

| Route | Upstream / purpose |
| --- | --- |
| `/api/flights` | OpenSky viewport snapshot; adsb.fi regional fallback |
| `/api/military`, `/api/military/track` | adsb.lol military snapshot & tracks |
| `/api/flights/track`, `/api/flights/history` | OpenSky track backfill & history |
| `/api/flights/track/local` | Local SQLite track history |
| `/api/weather-current`, `/api/metar`, `/api/taf`, `/api/open-meteo` | Live weather, METAR, TAF, Open-Meteo |
| `/api/notams` | FAA NMS-API NOTAMs by airport or viewport (in development) |
| `/api/imagery/tianditu/*`, `/api/imagery/gibs/*` | Tile proxies; Esri is loaded directly by Cesium |
| `/api/terrain/heights` | Terrain heights for ground snapping / AGL |
| `/api/sources/health`, `/api/metrics` | Source health and metrics |

## Architecture

```text
src/main.js                 Entry: Cesium runtime gate → Viewer → app assembly
src/app/                    Polling, live/demo switching, status bar, BFCache/abort
src/layers/flights/         Flight layer: rendering, motion, follow, enrichment, history
src/layers/notams/          NOTAM layer (FAA NMS-API), toggleable, off by default
src/domain/                 Static domain data: types, airlines, airports, liveries
src/geo/                    Render-free math: coordinates, heights, headings
src/render/                 Cesium icons, models, contrails, lighting, presentation
src/view/                   Camera, selection, picking, label arbitration, follow
src/state/                  State containers, request chains, layer toggles
src/maps/                   Basemap resolution (Esri / Tianditu / AMap / GIBS)
src/sources/                Live/demo data sources and normalization
src/ui/                     Detail cards, status bar, panels, weather suite
server/providers/           Same-origin API proxies (flights, weather, imagery, NOTAM…)
server.mjs                  Production static hosting + the same providers
```

Design notes:

- **Single port, single proxy implementation** — `server/providers/index.js`
  is the one registry consumed by both Vite middleware and `server.mjs`.
- **Layer contract** — optional layers (weather radar, NOTAM) are off by
  default with zero boot requests; they fetch on open and refresh when the
  camera settles, and dispose their listeners on page hide.
- **Tunable thresholds are centralized** — layer budgets in
  `src/layers/flights/policy.js`, polling/degradation in
  `src/app/createFlightsApp.js`, demo contract in `src/sources/demo/fleet.js`.
- **Asset degradation** — type → family → airline livery → neutral primer →
  2D icon; families without UVs render primer-only instead of crashing the
  Cesium shader.

See `docs/` for module maps, data-source decisions, terrain integration, and
demo scenarios.

## Quality gates

```bash
npm run test:unit        # node:test unit tests
npm run verify:static    # ESLint strict + tsc + i18n keys
npm run build            # Vite production build
npm run format:check     # Prettier
npm test                 # full gate: model assets + format + unit + perf + API build
```

## Assets & licensing

- Code is MIT-licensed (see [LICENSE](LICENSE)).
- Base aircraft and CSL models are documented per-file in
  `public/models/README.md`; CSL geometry is Bluebell CC0.
- This public repository is a **source-only snapshot**: third-party livery
  textures whose licenses do not permit redistribution are excluded. Airline
  logos, where present, are used for identification only; trademarks belong
  to their owners.
- Upstream data and models remain subject to their own terms of service.

## Known limitations

- Some model families lack UV coordinates and render primer-only (no livery).
- A few rare types (ARJ21, C919, SSJ100, CRJ family…) fall back to generic
  silhouettes.
- Demo mode is a fixed-seed synthetic fleet — never compare it against real
  flights.
- The bundled UI locale is `zh-CN`; the i18n interface is in place and new
  locales can be added under `src/i18n/locales/`.

## Contributing

Issues and pull requests are welcome. Please read
[CONTRIBUTING.md](CONTRIBUTING.md) first — in short: run `npm test` before
opening a PR, and keep optional data sources gracefully degrading.

## License

[MIT](LICENSE) © 2026 Yuqiang Pan
