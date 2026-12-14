# Changelog

All notable changes to FlightWeb are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/), and versions follow
[Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-12-15

First public release of FlightWeb, a CesiumJS-based real-time flight-tracking
web app.

### Added

- Live flight rendering on a 3D globe: OpenSky viewport snapshots with
  adsb.fi regional fallback and adsb.lol military traffic; status bar shows
  the actual source and snapshot freshness.
- 3D aircraft presentation: 14 base models + 61 CSL type models, airline
  liveries, contrails, distance-aware labels, and a type → family → livery →
  primer → 2D-icon asset fallback chain.
- Follow and cockpit cameras with true-scale close-ups; click-to-select with
  flight detail cards (route, aircraft, registration-verified photos).
- History: local SQLite track store, OpenSky track backfill, 24-hour replay
  with timeline scrubber.
- Airport departure/arrival boards and aviation weather panels (METAR/TAF,
  live weather) with graceful degradation when optional sources are absent.
- Basemaps: Esri World Imagery (default), Tianditu (server-proxied), AMap,
  NASA GIBS.
- Offline demo mode (`?demo=1`): deterministic synthetic fleet, no API keys
  required, clearly labeled DEMO.
- Single-origin architecture: one provider registry
  (`server/providers/index.js`) shared by Vite dev/preview and the production
  server on fixed port 4325; same-origin checks, rate limiting, and timeout
  caps on API routes; secrets stay server-side.
- Quality gates in CI: `node:test` unit tests, ESLint strict, TypeScript,
  i18n key checks, Prettier, and production build.

### In development

- NOTAM/TFR layer backed by the FAA NMS-API (production access granted):
  airport/viewport queries with server-side caching aligned to FAA rate
  limits, geometry rendering on the globe, off by default.

[0.1.0]: https://github.com/PanYQ136/Flightweb/releases/tag/v0.1.0
