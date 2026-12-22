# 数据管道 SLO 与指标（P2-4）

## 范围

FlightWeb 是实时 ADS-B 流，不承担历史回填/批处理幂等职责。SLO 只覆盖：

1. 浏览器 30 s 轮询能否拿到新鲜快照；
2. 多源链（OpenSky → adsb.lol → adsb.fi，及各类 route/aircraft/track 链）能否在单源失败时继续出数；
3. 单源尝试延迟与冷却是否能被观测。

## SLO

| 指标 | 目标 | 实现依据 |
|---|---|---|
| 轮询间隔 | 30 s | `src/app/createFlightsApp.js` 的 `REFRESH_MS` |
| 快照新鲜度 | 正常轮询下 p95 ≤ 30 s；超过 600 s 视为 stale | `src/layers/flights/policy.js` 的 `SNAPSHOT_STALE_MS` |
| 源链可用率 | 滚动 24 h ≥ 99% | `/api/metrics` 的 `flightweb_source_attempts_total` |
| 单源尝试延迟 | p95 ≤ 8 s | `runSourceChain` 默认 `timeoutMs=8_000` |
| 失败冷却 | 默认 30 s | `source-chain.js` 的 `DEFAULT_COOLDOWN_MS` |
| 正常网络首帧 | ≤ 3 s | `bench:demo` / `verify:demo` 门禁，不因弱网降低 |

弱网/低配实测不达标的结果记在 `docs/performance/DEMO_COLDSTART_BASELINE.md`，不在这里伪装成 SLO 通过。

### OpenSky 快照弹性（R26）

`server/providers/aircraft/opensky.js` 的 `/api/flights` 主链在 2026-12-22 加固：

- **冷启动首帧预算**：无缓存且请求带视口锚点（`lat/lon/height`）时，最多等待
  `OPENSKY_COLD_START_BUDGET_MS`（默认 2500 ms）；超时即与 250 nm 区域兜底
  （adsb.lol → adsb.fi）竞速，OpenSky 的共享 Promise 不取消，完成后在后台写缓存，
  下一次轮询直接 `HIT`。设 0 可关闭竞速。
- **Stale-While-Revalidate**：缓存超过自适应 TTL（9/30/90/300 s）但仍在
  `OPENSKY_MAX_STALE_MS`（默认 600 s）内且未冷却时，立即返回旧快照并标
  `X-OpenSky-Cache: STALE`、`X-OpenSky-Refresh: background`，同时单飞触发后台刷新；
  并发轮询看到 `X-OpenSky-Refresh: in_flight` 且不重复扣上游预算。
- **配额闸门修正**：只有真正新发起刷新才扣 `_openskyUpstreamAllow` 的 12/min 预算；
  命中 in-flight 或缓存不扣。`X-Rate-Limit-Remaining` 缺失时按未知处理（基础 TTL），
  不再因 `Number(null)=0` 误落 300 s 档。
- **正交诊断头**：`X-Flight-Requested`、`X-Flight-Source`、
  `X-Flight-Fallback-Reason`、`X-OpenSky-Cache`、`X-OpenSky-Refresh`、
  `X-OpenSky-Upstream-Ms`、`Server-Timing: opensky;dur=...` 互不覆盖。手动选源
  `src=adsblol|adsbfi` 缺坐标返回 `manual_<src>_missing_bounds`，区域源失败回落
  `manual_<src>_upstream_unavailable`；前端 `standalone.js` 把它们写入
  `degradedReason` 并沿用 `degraded` 标记。
- 单元测试：`test/unit-opensky-resilience.test.js`（4 项：手动缺坐标原因、
  SWR 合并刷新、冷启动竞速暖缓存、前端 degradedReason）。

## 指标端点

### `GET /api/sources/health`

JSON 诊断面，包含：

- `chains`：静态源链顺序；
- `slo`：`pollIntervalMs`、`snapshotStaleMs`、`sourceTimeoutMs`、`targetAvailability`、`targetP95Ms`、`defaultCooldownMs`；
- `health`：每个源的最后一次尝试、最后成功、错误、冷却剩余；
- `metrics`：每个源的累计 attempts/ok/failed/skippedCooldown、累计/最大耗时。

### `GET /api/metrics`

Prometheus text（`text/plain; version=0.0.4`），主要指标：

```text
flightweb_up 1
flightweb_slo_poll_interval_seconds 30
flightweb_slo_snapshot_stale_seconds 600
flightweb_slo_source_timeout_seconds 8
flightweb_source_attempts_total{capability="route",source="primary",result="ok"} 12
flightweb_source_attempts_total{capability="route",source="primary",result="failed"} 1
flightweb_source_attempts_total{capability="route",source="primary",result="skipped_cooldown"} 2
flightweb_source_duration_ms_bucket{capability="route",source="primary",le="500"} 9
flightweb_source_duration_ms_bucket{capability="route",source="primary",le="+Inf"} 12
flightweb_source_duration_ms_count{capability="route",source="primary"} 12
flightweb_source_duration_ms_sum{capability="route",source="primary"} 1234
flightweb_source_duration_ms_total{capability="route",source="primary"} 1234
flightweb_source_duration_ms_max{capability="route",source="primary"} 412
flightweb_source_last_ok_timestamp_seconds{capability="route",source="primary"} 1796200000
flightweb_source_cooldown_seconds{capability="route",source="primary"} 0
```

计数器随进程重启归零；这是 Prometheus counter 的正常语义，不表示数据丢失。

### 鉴权（R-3）

`/api/sources/health` 与 `/api/metrics` 共用同一套规则（`server/providers/common/source-health.js`）：

- 设置 `FLIGHTWEB_METRICS_TOKEN` 时，必须带 `Authorization: Bearer <token>` 或 `x-metrics-token: <token>`；缺失/错误返回 `401` + `WWW-Authenticate: Bearer`。
- 未设置 token 时，只允许回环地址（`127.0.0.1`、`::1`、`::ffff:127.0.0.1`）；非回环返回 `403`。
- 比对使用 `crypto.timingSafeEqual`，不接受查询参数传 token（避免出现在访问日志/Referer）。
- 生产部署（`0.0.0.0`）必须设置 `FLIGHTWEB_METRICS_TOKEN`，否则外部请求一律 403；反向代理不要把该端点公开到公网。

## 告警建议

| 告警 | 条件 | 级别 |
|---|---|---|
| 服务不可用 | `flightweb_up == 0` 持续 1 min | critical |
| 源链可用率下降 | 15 min 窗口 `ok / (ok+failed) < 0.95` | warning |
| 源链持续失败 | 15 min 窗口可用率 `< 0.80` | critical |
| 单源延迟劣化 | `histogram_quantile(0.95, sum by (le,capability,source) (rate(flightweb_source_duration_ms_bucket[10m]))) > 8000` | warning |
| 冷却频繁 | `rate(flightweb_source_attempts_total{result="skipped_cooldown"}[10m]) > 0.2` | warning |

快照 stale 目前由前端状态栏/`data-field="freshness"` 展示；若需服务端告警，应在轮询响应中另加 `snapshotAgeMs` 指标，属于后续扩展。

## 验证

```powershell
npm run test:unit -- --test-name-pattern="source-chain metrics|health endpoint|metrics endpoint"
npm run test:server -- --port 4320 -- node -e "fetch('http://127.0.0.1:4320/api/metrics').then(r=>r.text()).then(t=>console.log(t.slice(0,400)))"
```

自动化测试文件：`test/unit-pipeline-slo.test.js`（3 项）。
