@echo off
chcp 65001 >nul
title flight-web dev server
setlocal
REM NODE_USE_ENV_PROXY is read by Node at PROCESS START, so the proxy env must be
REM set here - setting it inside vite.config.js is too late for undici's global
REM fetch, and the upstream providers (OpenSky / adsb.lol / adsbdb) would fail.
set "NODE_USE_ENV_PROXY=1"
set "HTTP_PROXY=http://127.0.0.1:7890"
set "HTTPS_PROXY=http://127.0.0.1:7890"
REM Direct-reachable upstreams must bypass the proxy, or they look "down" while
REM the proxy is really the thing resetting them. Keep this line machine-friendly:
REM tools/net_route_audit.mjs --sync rewrites it in place (add-only, never deletes).
set "NO_PROXY=localhost,127.0.0.1,::1,.adsb.lol,api.adsb.lol,.adsb.fi,opendata.adsb.fi,terrain.reearth.land"
cd /d "%~dp0"
echo [start-dev] HOST=%HOST% PORT=%PORT% >> dev_proxy.log
REM --host 0.0.0.0: reachable from the LAN and from the phone, not just localhost.
node "node_modules\vite\bin\vite.js" --host 0.0.0.0 --port 4325 --strictPort >> dev_proxy.log 2>&1
endlocal
