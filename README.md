# FlightWeb · 实时航班

基于 CesiumJS 的实时航班可视化网页：三维地球、飞机模型与涂装、实时航迹、跟随/座舱视角、历史回放、机场大屏、航班详情与气象信息。前后端同源，开发、预览和生产共用一套 API 代理与 4325 端口。

> **使用边界**：本项目是钰强本机自用工程，不用于商业用途。工程内的 Bluebell 受限涂装贴图只保留在本机，**不入库、不推送**（由 `.gitignore` 排除）；GitHub 仓库只包含源码与普通素材，源码改动正常推送。详见[资产与授权](#资产与授权)。

## 功能

- **实时航班**：OpenSky 快照为主源，adsb.fi 区域回退；首帧冷启动 2.5 s 预算竞速区域源、过期快照 STALE-While-Revalidate 后台刷新，手动选源失败原因经 `X-Flight-Fallback-Reason` 显式回报；状态栏显示实际来源与快照新鲜度。
- **三维呈现**：CesiumJS 地球、94 个机型家族远景模型（`data/model-assets.json`）+ 63 个 FSLTL 官方近景底模与 190 套 baked 整机涂装（`verify:assets` 注册表口径）、航司涂装、尾迹、标签分级与远近缩放。
- **跟随与近景**：点击选中、相机跟随、座舱视角、TR-3B 入口；近景按真实机体比例显示，不按像素缩模型。
- **历史与回放**：本地 SQLite 航迹、OpenSky 轨迹回填、24 小时回放与时间轴。
- **信息面板**：航班详情卡、机场进离港大屏、飞常准执飞链/客舱（可选）、METAR/TAF/实时天气。
- **底图**：默认 Esri World Imagery；可切天地图（WGS84，国内走服务端代理）、高德（GCJ-02）与 NASA GIBS。
- **离线演示**：`?demo=1` 使用确定性合成机队，无 API Key、断网也可演示；演示态明确标 `DEMO`，不伪装成实时。
- **工程化**：单一 4325 端口、同一套 provider registry；`node:test` 单测、ESLint/TypeScript/i18n 静态校验、构建门禁。

## 快速开始

要求 Node.js `>= 20.11`（当前验证版本 `v22.23.2`）。

```powershell
npm ci
Copy-Item .env.example .env.local   # 填入需要的 key；.env.local 已被 gitignore
npm run dev                         # http://127.0.0.1:4325
```

不配任何 key 也可以先看离线演示：

```text
http://127.0.0.1:4325/?demo=1
http://127.0.0.1:4325/?demo=480     # 指定演示基准规模
```

生产构建与启动（只需要 Node，不需要 Vite）：

```powershell
npm run build
npm start                           # http://127.0.0.1:4325
$env:HOST = '0.0.0.0'; npm start     # 仍为 4325，仅把监听地址暴露到局域网
```

固定端口策略：`PORT` 不再生效，dev / preview / production 都是 `4325`。只有测试可用
`FLIGHTWEB_TEST_PORT` 显式覆盖，并应通过 `npm run test:server -- ...` 包装器启动，确保退出时清理进程和端口。

网络受限环境：若直连 `api.adsbdb.com` 出现 TLS reset，可让服务端出站走本机代理：

```powershell
$env:HTTPS_PROXY = 'http://127.0.0.1:7890'
npm run start:proxy
```

`start:proxy` 使用 Node 官方 `--use-env-proxy`，只影响本进程的出站请求，不是应用内代理。

## 配置

配置从 `.env.local` 读取，模板见 `.env.example`。所有 `VITE_` 变量会进入前端包，**密钥不要加 `VITE_` 前缀**。

### 地图与影像

| 变量                                 | 作用                                                      |
| ------------------------------------ | --------------------------------------------------------- |
| `VITE_CESIUM_ION_TOKEN`              | 可选；`?basemap=ion` 时使用 Cesium ion，失败自动回退 GIBS |
| `VITE_AMAP_KEY`                      | 可选；高德卫星底图，GCJ-02                                |
| `TIANDITU_KEY` / `VITE_TIANDITU_KEY` | 天地图 tk；服务端优先读前者，浏览器不接触密钥             |
| `VITE_TIANDITU_ENABLED`              | 前端开关；不设置则天地图层不加载，默认仍为 Esri           |

天地图瓦片由服务端代理到 `t*.tianditu.gov.cn`，浏览器只请求同源
`/api/imagery/tianditu/...`。国内 IDC 可直接出网；境外出口需保证该域名可达，否则表现为
上游超时/502，不是同源 403。

### 航班与天气数据

| 变量                                                                        | 作用                                         |
| --------------------------------------------------------------------------- | -------------------------------------------- |
| `VARIFLIGHT_MCP_URL` / `VARIFLIGHT_MCP_TOKEN`                               | 飞常准主 MCP；缺一即禁用，数据路由返回降级桩 |
| `VARIFLIGHT_BACKUP_MCP_URL` / `VARIFLIGHT_BACKUP_API_KEY`                   | 备用 Aviation MCP；工具集较小，仅作次要链路  |
| `QWEATHER_API_HOST` / `QWEATHER_API_KEY`                                    | 和风天气                                     |
| `SENIVERSE_API_KEY`                                                         | 心知天气                                     |
| `WEATHERCN_OPENAPI_KEY`                                                     | 中国天气网                                   |
| `FLIGHTINFO_PROXY_URL` / `FLIGHTINFO_PROXY_TOKEN` / `FLIGHTINFO_PROXY_AUTH` | FlightInfo 代理                              |

天气源未配置时自动降级；飞常准不可用时详情卡显示“数据源不可用”或“源未提供”，不会把降级响应伪装成“无航班”。

### 反向代理

`FLIGHTWEB_TRUST_PROXY`（兼容旧名 `TRUSTED_PROXY`）只接受**具体反代出口 IP**，逗号分隔。
本机回环反代（Nginx / Cloudflare Tunnel 连到 `127.0.0.1`）自动可信；跨机反代必须填该机内网 IP。
**不要写 `1` / `true`**：代码会忽略布尔值，布尔信任等于允许任何直连者伪造 XFF。

同源/无密钥接口另有 Host 守卫用于阻断 DNS rebinding：直连时上游 `Host` 必须是回环、内网/链路本地 IP、`.localhost` / `.local` / `.lan` / `.home.arpa` / `.internal` 或单标签主机名。反向代理转发公网域名时，推荐设置 `FLIGHTWEB_ALLOWED_HOSTS=flightweb.example.com`（逗号分隔，仅写域名、不带端口）并透传公网 `Host`；若把上游 `Host` 固定为 `127.0.0.1:4325`，请同时转发 `X-Forwarded-Host` 与 `X-Forwarded-Proto`（若未转发 `X-Forwarded-Host`，同源 `Origin` 命中 `FLIGHTWEB_ALLOWED_HOSTS` 时也会按白名单放行）。`X-Forwarded-Host` 仅在单值且主机名命中 `FLIGHTWEB_ALLOWED_HOSTS` 时被信任；未配置白名单或值不在白名单内会直接 403，不能借转发头把任意公网域名伪装成同源。`X-Forwarded-Host` 与 `Origin` 不一致时仍返回 403。

本机 Nginx 最小配置（Node 在 `127.0.0.1:4325` 同机）：

```nginx
location / {
    proxy_pass http://127.0.0.1:4325;
    proxy_http_version 1.1;
    proxy_set_header Host 127.0.0.1:4325;
    proxy_set_header X-Forwarded-Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    # 若改为透传 Host：proxy_set_header Host $host; 并设置
    # FLIGHTWEB_ALLOWED_HOSTS=flightweb.example.com；带非标端口时用 $http_host。
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
}
```

跨机反代示例：

```powershell
$env:FLIGHTWEB_TRUST_PROXY = '192.168.1.50'
npm start
```

验证（天气路由是 `/api/weather-current`，不是 `/api/weather/current`）：

```powershell
curl.exe -H "Host: 127.0.0.1:4325" -H "Origin: https://flightweb.example.com" `
  -H "X-Forwarded-Host: flightweb.example.com" -H "X-Forwarded-Proto: https" `
  "http://127.0.0.1:4325/api/imagery/tianditu/img/2/1/2.jpg"
curl.exe -H "Host: 127.0.0.1:4325" -H "Origin: https://flightweb.example.com" `
  -H "X-Forwarded-Host: flightweb.example.com" -H "X-Forwarded-Proto: https" `
  "http://127.0.0.1:4325/api/weather-current?lat=31.23&lon=121.47"
```

两条都应返回 200（若改为把上游 `Host` 设为公网域名，请先配置 `FLIGHTWEB_ALLOWED_HOSTS`；若 Host 固定为 127.0.0.1 但漏转 `X-Forwarded-Host`，同源 Origin 命中白名单也可放行）。403 时先看 JSON `error` 指出的 `Host is not allowed`，或 `X-Forwarded-Host` / `X-Forwarded-Proto` / `Origin` 具体不一致项。

其他运维/工具变量：

- `CORS_ORIGINS`：逗号分隔的跨域白名单；默认同源关闭。
- `FLIGHTWEB_METRICS_TOKEN`：`/api/metrics` 非回环访问令牌；回环免令牌。
- `FLIGHTWEB_EXPOSE_TOOLS`：是否暴露调试工具路由，默认关闭。
- `FLIGHTWEB_ARTIFACT_DIR` / `FLIGHTWEB_TMP_DIR`：验收证据与临时目录覆盖。
- `FLIGHTWEB_PYTHON` / `PYTHON`：FSLTL 工具链的 Python 解释器覆盖。

## API 与数据源

服务端在 `server/providers/index.js` 注册同一组 Connect 插件，dev / preview / `server.mjs` 共用，避免三套接口行为漂移。

| 路由                                                                | 上游 / 用途                                 |
| ------------------------------------------------------------------- | ------------------------------------------- |
| `/api/flights`                                                      | OpenSky 视口快照；不可用时区域回退 adsb.fi  |
| `/api/adsbfi/flights`、`/api/adsbfi/hex`                            | adsb.fi 回退与单机元数据                    |
| `/api/military`、`/api/military/track`                              | adsb.lol 军机快照与轨迹                     |
| `/api/adsbdb/*`                                                     | 航线、机型富化                              |
| `/api/flights/track`、`/api/flights/history`                        | OpenSky 轨迹回填与历史                      |
| `/api/flights/track/local`                                          | 本地 SQLite 历史航迹                        |
| `/api/variflight/track`、`/ops`、`/cabin`、`/airport-board`         | 飞常准轨迹/执飞链/客舱/机场大屏；可降级     |
| `/api/weather-current`、`/api/metar`、`/api/taf`、`/api/open-meteo` | 实时天气、METAR、TAF、Open-Meteo            |
| `/api/imagery/tianditu/*`、`/api/imagery/gibs/*`                    | 天地图与 GIBS 瓦片代理；Esri 由 Cesium 直连 |
| `/api/terrain/heights`                                              | 地形高程，用于地面吸附与离地高度            |
| `/api/photo`、`/api/photo-meta`                                     | 飞机照片与元数据转发                        |
| `/api/airport-photo`                                                | Airport-Data 图片同源流式代理（防盗链）     |
| `/api/sources/health`、`/api/metrics`、`/api/gpu-tier`              | 源健康、指标与 GPU 分档落盘                 |

快照响应头 `X-Flight-Coverage` 会标出实际覆盖范围（视口 bbox 或区域回退）。关键路由做同源校验、按 IP 限流与熔断；密钥只留在服务端。

## 架构

```text
src/main.js                 入口：Cesium 运行时 gate → Viewer → 应用装配
src/app/                    轮询、live/demo 切换、状态栏、BFCache/abort
src/layers/flights/         航班图层：渲染、运动、跟随、富化、查询、历史
src/domain/                 机型/航司/机场/军机/涂装等静态领域数据
src/geo/                    坐标、高程、距离、朝向等无渲染依赖计算
src/render/                 Cesium 图标、模型、尾迹、光照与呈现策略
src/view/                   相机、选中、命中、标签仲裁、跟随
src/state/                  状态容器、请求链、图层开关、输入归属
src/maps/                   底图解析与 Esri/天地图/高德/GIBS 图层
src/sources/                live/demo 数据源与归一化
src/ui/                     详情卡、状态栏、面板、语言选择器
server/providers/           同源 API 代理（航班、天气、影像、地形、飞常准等）
server.mjs                  生产静态托管 + 同一批 provider
public/models/              GLB 模型、CSL 类型与涂装；以 verify:assets 为准
data/model-assets.json      机型家族注册表（唯一源，生成 modelAssets.generated.js）
```

关键设计：

- **单一端口/单一代理实现**：`server/providers/index.js` 是唯一注册表；Vite middleware 与 `server.mjs` 都消费它。
- **Cesium 异步 gate**：生产 Cesium 运行时用 `async` + preload，`src/adapter/cesium/runtime.js` 在首帧前等待，失败由启动黄条兜底。
- **可调阈值集中**：图层预算在 `src/layers/flights/policy.js`；轮询/降级在 `src/app/createFlightsApp.js`；演示契约在 `src/sources/demo/fleet.js`。
- **资产降级**：机型分类 → 家族 → 航司涂装 → 中性底漆 → 2D 图标，任何一级缺失都不产生空白实体。
- **无 UV 家族拒发涂装**：底模缺 `TEXCOORD_0` 时只显示底漆，避免 Cesium 着色器崩溃。

更细的模块映射见 [`docs/module-map-p2-3.md`](docs/module-map-p2-3.md)，数据源取舍见 [`docs/data-sources-p2-12.md`](docs/data-sources-p2-12.md)。

## 质量门禁

```powershell
npm run ci               # static + boundaries + format + unit + perf + build:api + build + budget:bundle
npm run test:unit        # node:test；当前 543 项（纯源码检出时 3 项资产依赖测试自动 skip）
npm run verify:static    # ESLint strict + tsc + i18n keys
npm run verify:boundaries # 仓库边界审计：受限路径/本地 env/凭证/回环默认/工具链暴露
npm run budget:bundle    # dist/assets JS 体积预算门禁
npm run ci:assets        # 本机资产门禁：assets + hinge + pose + A388 + 已知基线对比
npm run verify:release-local # 本机发布全链（需先启动 4325 服务）
npm run verify:demo      # ego 浏览器：断网/黄条/切 demo
npm run verify:ego       # 全量 ego 验收（较重，按需）
```

本次（2026-12-21）纯源码检出门禁：`verify:static`、`format:check`、`test:unit`（534 通过 / 3 项受限资产测试自动 skip）、`test:unit:perf`、`build:api`、`build` 全部通过；`check:model-assets:files` 在无 `public/models` 时明确跳过（资产机正常执行）；航迹回看浏览器验收 `verify:trail-scrub` 32/32 通过。

R26（2026-12-22）新增：`verify:boundaries` 仓库边界审计、`budget:bundle` 体积预算、`ci:assets` 本机资产门禁链与 `docs/assets/KNOWN_ASSET_BASELINE.md` 已知资产基线；`ci` 已包含边界与体积预算步骤。

## 资产与授权

- 基础机型与 CSL 模型见 `public/models/README.md`，逐个标注来源与许可；CSL 几何为 Bluebell CC0。
- 当前清单为 94 个机型家族、4,711 套涂装（`src/domain/liveryManifest.js`，由 `public/models/liveries/` 生成）；**涂装贴图**来自 Bluebell，授权不允许再分发。
- 按用户裁决：Bluebell **受限涂装贴图一律不入库、不推送**（`public/models/liveries/`、`public/models/fsltl/tex/`、`public/models/fsltl/official/` 已写入 `.gitignore`，推送源码快照时显式剔除）；**源码与普通素材正常推送 GitHub**。
- 航司 logo 仅用于本地识别展示，商标权利归各航空公司所有。
- 上游数据与模型仍受各自服务条款约束；本项目不提供商业授权。

## 已知边界

1. **无 UV 家族涂装不生效**：`B741`–`B748`、`ask21`、`atr72`、`mq9`、`b787` 等底模缺 `TEXCOORD_0`，只显示底漆；这不是加载失败。
2. **部分冷门型号无专属底模**：如 `ARJ21`、`C919`、`SSJ100`、`CRJ` 家族等会回退到通用轮廓，飞机可见可跟随，但外形不具辨识度。
3. **demo 不是 live 的替身**：demo 是固定种子的合成机队（默认 342 个实体，含 320 架基准机队与固定探针/紧急样本），注册号、呼号、航线、紧急/军航标记均为合成；不得与真实航班对照。详情卡对 demo 不请求外部机体照片/机型补全，避免合成 hex 命中真实飞机（如 `a1e015` 在 adsbdb 是 Diamond DA 40）。
4. **飞常准为可选上游**：未配置或上游不可用时，执飞链/客舱/机场大屏显示“源未提供/数据源不可用”，不会伪造成无航班。
5. **默认底图是 Esri**：天地图需 `TIANDITU_KEY` + `VITE_TIANDITU_ENABLED`，且部署出口能访问 `t*.tianditu.gov.cn`；不可达时回退 Esri 属预期。
6. **语言**：当前随包只发布 `zh-CN` 词表；i18n 接口保留，新增语言需补 `src/i18n/locales/`。
7. **未实机验证**：Safari/iOS 兼容矩阵、30 分钟以上长跑与真实 GPU FPS 采样仍未闭环；相关数字只作环境基线，不代签。
8. **反代 403**：`Host is not allowed` 表示上游 `Host` 是公网域名且未授权，见上文 Host 守卫 / `FLIGHTWEB_ALLOWED_HOSTS`；其余优先检查 `FLIGHTWEB_TRUST_PROXY` 是否为具体 IP、`X-Forwarded-Host` 是否单值、`X-Forwarded-Proto` 是否为 http/https；`1`/`true` 无效。
9. **实机照片按注册号校验**：详情卡只展示与当前注册号对得上的照片；Planespotters 为主源，按详情 slug 前缀校验；无图或照片注册号不匹配时用 Airport-Data 兜底，服务端先以 `ac_info.json` 核验注册号，再取缩略图。Airport-Data 图片有防盗链，经同源 `/api/airport-photo` 流式转发（只过内存、不落盘）；同 hex 异注册号/异机型照片一律隐藏，注册号缺失时不展示。

## 目录

| 路径                     | 说明                                                                                        |
| ------------------------ | ------------------------------------------------------------------------------------------- |
| `src/`                   | 前端源码，按 app / layers / domain / geo / render / view / state / maps / sources / ui 分层 |
| `server/` + `server.mjs` | 同源 API 代理与生产静态服务                                                                 |
| `public/models/`         | 基础机型、CSL 类型、涂装与 FSLTL 近景包                                                     |
| `data/`                  | 只读 SQLite 航迹历史库（`tracks.db`，随仓库分发，31,140 行）与机型注册表                    |
| `test/`                  | `node:test` 单测与 fixture                                                                  |
| `scripts/`               | 构建、验收、ego harness、诊断脚本                                                           |
| `tools/`                 | 资产构建、涂装/模型管线、FSLTL 工具                                                         |
| `docs/`                  | 模块映射、数据源、地形、演示场景等专题文档                                                  |
| `dist/`                  | `npm run build` 产物；`npm start` 直接托管                                                  |

## 相关文档

- [模块映射与分层](docs/module-map-p2-3.md)
- [数据源与降级口径](docs/data-sources-p2-12.md)
- [地形服务接入](docs/terrain-reearth.md)
- [演示极端场景](docs/demo-extreme-scenarios.md)
- [模型朝向约定](docs/model-orientation.md)
- [模型资产说明](public/models/README.md)
- [已知资产基线](docs/assets/KNOWN_ASSET_BASELINE.md)
- [安全边界](docs/operations/SECURITY_BOUNDARY.md)
- [CI 门禁](docs/operations/CI_GATE.md)
- [构建体积预算](docs/performance/BUNDLE_BUDGET.md)
