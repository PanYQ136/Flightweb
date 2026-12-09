# Demo 冷启动基准（P2-2）

## 结论

- 本机正常网络、7 次冷启动全部通过 3 s 门禁（2026-12-09 R-1 后复测）。
- P50 **2,129 ms**，P95 / max **2,987 ms**，min **1,993 ms**，首帧实体数 342，来源标记 `DEMO`（最终构建 7 次复测；首轮 2,987 ms 贴门禁通过）。
- 门禁保持不变：`firstFrameMs <= 3000`、`count >= 300`、`chip === DEMO`、控制台 0 error。

## 复测命令

```powershell
cd D:\FlightWeb\01-运行核心\flight-web
npm run test:server -- --port 4320 -- node scripts/run-ego.mjs scripts/bench-demo-ego.mjs --runs=7
```

弱网 / 低配复测：

```powershell
npm run test:server -- --port 4320 -- node scripts/run-ego.mjs scripts/bench-demo-ego.mjs --runs=3 --cpu=4 --network=slow
```

`--cpu=4` 对应 CDP `Emulation.setCPUThrottlingRate` 4 倍降速；`--network=slow` 对应 CDP `Network.emulateNetworkConditions`，延迟 200 ms、下行 1.5 Mbps、上行 750 kbps。两者均为 Chrome DevTools Protocol 官方能力。

## 基线与结果文件

- 入库基线：`docs/performance/demo-coldstart-baseline.json`
- 每次运行原始输出：`_logs/demo-coldstart-bench.json`（gitignore，不提交）

## 弱网 / 低配现状（门禁不降）

2026-12-09 R-1 后复测，3 次：

| 场景 | 结果 |
|---|---|
| 本地、CPU 4× 降速 | 首帧 **8,350 / 8,389 / 9,620 ms**；较拆包前 7,392 / 7,462 / 9,109 ms 无稳定改善（最终构建负载下反而更慢） |
| 弱网 1.5 Mbps / 200 ms、CPU 1× | 3/3 次 30 s 内无首帧，`count=0`、`chip=LIVE` |
| 弱网 + CPU 4× | 同样 3/3 次无首帧 |

结论：3 s 门禁只适用于正常网络与正常 CPU；低配/弱网当前仍不达标，按审查要求不降低门禁来“修绿”。R-1 已把机场库从 5.18 MB 单包拆成 52 个分片（最大 322 KB），高程从 2.77 MB 降到 173.85 KB；但 CPU 4× 最终复测 8.35–9.62 s，拆包没有带来稳定的冷启动改善，剩余瓶颈是 Cesium 运行时本身（约 5.7 MB）与初始化/解析，属于架构级限制。要过弱网 3 s，需要“无 Cesium 首屏”或离线缓存；要过 CPU 4× 3 s，需要减少 Cesium 首屏初始化工作，均不能靠继续拆业务 chunk 解决。

## 脚本行为

`scripts/bench-demo-ego.mjs` 每次运行新建页面，禁用缓存并清空浏览器缓存，固定 1280×800；导航 `?demo=1&verify=1` 后计时，到 `window.__flights.getStats().count > 0` 后再等一帧，读取 `#source-chip` 文本。输出含每次样本、P50/P95/min/max 与 `ok`。
