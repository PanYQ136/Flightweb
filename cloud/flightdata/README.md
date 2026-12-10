# FlightWeb 航班数据代理（Tiana Function）

`main.go` 是已部署的 Tiana Function：读取密钥库中的 AirLabs / AviationStack
密钥，查询单班航班并按 FlightWeb 的路由格式返回。密钥不进入本仓库、前端包或
日志。

## 接口

- `GET /health`：健康检查，不需要令牌。
- `GET /lookup?icao=CES2501&iata=MU2501`：按 ICAO 优先、IATA 备用查询。
  - `Authorization: Bearer <Tiana 实例令牌>`
  - `X-FlightWeb-Token: <函数侧校验令牌>`

返回示例：

```json
{
  "found": true,
  "source": "airlabs",
  "callsign": "CES2501",
  "flightIcao": "CES2501",
  "flightIata": "MU2501",
  "status": "landed",
  "origin": { "iata": "WUH", "icao": "ZHHH", "sched": "2026-12-10 08:30" },
  "destination": { "iata": "SHA", "icao": "ZSSS", "sched": "2026-12-10 10:05" }
}
```

## 密钥引用

函数参数全部使用 Tiana 密钥引用，不填明文：

| 参数 | 密钥引用 |
| --- | --- |
| `AIRLABS_API_KEY` | `flightweb/airlabs-api-key` |
| `AVIATIONSTACK_API_KEY` | `flightweb/aviationstack-api-key` |
| `PROXY_TOKEN` | `flightweb/flightinfo-proxy-token` |

本地 FlightWeb 只填 `.env.local` 的 `FLIGHTINFO_PROXY_URL`、
`FLIGHTINFO_PROXY_AUTH`（Tiana 实例令牌）和 `FLIGHTINFO_PROXY_TOKEN`
（函数侧校验令牌）。三项缺一即跳过，不影响 adsbdb → HexDB 既有路由补全。
