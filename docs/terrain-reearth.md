# 地形接入：Re:Earth Terrain

> 结论：工程用开源、免 key、国内可直连的 Re:Earth Terrain 作为默认地形；
> 失败自动回退默认椭球，不影响首屏与航班图层。

## 1. 为什么用它

| 项               | 值                                                                |
| ---------------- | ----------------------------------------------------------------- |
| 端点             | `https://terrain.reearth.land/cesium-mesh/ellipsoid`              |
| 格式             | `quantized-mesh-1.0`，TMS，EPSG:4326，maxzoom 14                  |
| 扩展             | `octvertexnormals`、`watermask`                                   |
| 许可             | 代码 MIT；DEM（Mapterhorn）CC BY 4.0；EGM2008 公有领域；水系 ODbL |
| 实测（本机直连） | `layer.json` 200 / 1.62 s；`3/1/4.terrain` 200 / 1.08 s           |
| 对照             | `assets.cesium.com/1/layer.json` 本机实测 `000`（不通，需代理）   |

`layer.json` 里的 `attribution` 会被 `CesiumTerrainProvider` 读取并显示在
credit 区，署名随官方机制走，不用手写。

## 2. 官方接入写法

Cesium 官方 API：`CesiumTerrainProvider.fromUrl(url, options)`
（<https://cesium.com/learn/cesiumjs/ref-doc/CesiumTerrainProvider.html>）。
`fromUrl` 会自动请求 `layer.json` 并校验格式，不需要手拼瓦片模板。

## 3. 工程内落地位置

- `src/maps/terrain.js`：纯函数 `resolveTerrainUrl()`，默认返回 Re:Earth 端点；
- `src/adapter/cesium/terrain.js`：`attachTerrain()` / `attachTerrainInBackground()`，
  后者失败只 `console.warn`，不改 `viewer.terrainProvider`（保持默认椭球）；
- `src/adapter/cesium/viewer.js`：Viewer 构造、底图图层挂载完之后调用
  `attachTerrainInBackground(viewer)`，不阻塞首屏。

## 4. 开关

| 方式                                                         | 效果                               |
| ------------------------------------------------------------ | ---------------------------------- |
| 不配置                                                       | 使用内置 Re:Earth 端点（默认启用） |
| 页面 URL 加 `?terrain=local`（也接受 `fuzhou` / `offline`）  | 切到本地福州切片                   |
| 页面 URL 加 `?terrain=reearth`（也接受 `remote` / `online`） | 强制回 Re:Earth                    |
| `.env.local` 写 `VITE_TERRAIN_URL=`（空值）                  | 关闭地形                           |
| `.env.local` 写 `VITE_TERRAIN_URL=https://...`               | 换成自建或其他兼容服务             |
| 页面 URL 加 `?terrain=off`（也接受 `0` / `false`）           | 单次关闭，便于对比排查             |

注意：`.env.example` 里 `VITE_TERRAIN_URL=` 是**空值占位示例**，直接复制成
`.env.local` 会关闭地形；要启用默认端点应删掉该行或不写。

## 5. 已知限制与取舍

1. **maxzoom 14**：全球覆盖够用，但机场级近景会比 Cesium World Terrain 粗；
   需要更细只能自建（GeoTIFF → quantized-mesh）。
2. **地形与摄影测量叠加**：Cesium 的摄影测量 3D Tiles 在同一区域会与地形争夺
   深度，按官方建议二者只取其一；本工程只加载地形，不叠加城市级 3D Tiles。
3. **`depthTestAgainstTerrain`**：画质页已有该开关（`src/quality/schema.js`）；
   开启后贴地标牌会被地形遮挡，属预期行为，不是回归。
4. **首次加载成本**：地形瓦片与应用瓦片并发，弱网首屏会多几十 KB～几百 KB；
   已用后台加载避免阻塞首屏。
5. **服务可用性**：Cloudflare Worker 承载，属外部依赖；断网/被墙时表现为
   `console.warn` + 椭球，无白屏。

## 6. 验收

```powershell
# 纯函数单测（不加载 Cesium）
node --test test/unit-terrain.test.js

# 静态检查
npm run lint:strict
npm run typecheck
```

浏览器侧自检：打开页面看控制台无 `[terrain]` 告警，且 `viewer.terrainProvider`
的 `hasVertexNormals === true`；或加 `?terrain=off` 对比同一机位的地形起伏差异。

## 7. 许可与署名

- 代码：MIT（<https://github.com/reearth/reearth-terrain>）
- DEM：Mapterhorn，CC BY 4.0
- 大地水准面：EGM2008（NGA），公有领域
- 水系：Protomaps / OSM，ODbL

个人自用不涉及再分发；若将来公开部署，保留 credit 区署名即可满足 CC BY。

## 8. 本地福州切片（自建，可选）

除 Re:Earth，工程还可直接从 `public/terrain/fuzhou-cop30/` 提供自建切片：

| 项   | 值                                                                                  |
| ---- | ----------------------------------------------------------------------------------- |
| 数据 | Copernicus DEM GLO-30（30 m DSM），经 EGM2008 大地水准面改正                        |
| 范围 | 25.70–26.30N / 119.20–120.00E（福州及周边）                                         |
| 产物 | 980 个 `.terrain`，6.44 MiB，`layer.json` 1087→1289 B                               |
| 格式 | `quantized-mesh-1.0`，TMS，EPSG:4326，`available` 到 z12，扩展仅 `octvertexnormals` |
| 生成 | `mago-3d-terrainer 1.14.2`（Gaia3D），RTIN 简化，24.8 s                             |
| 许可 | Copernicus DEM © ESA / EU，OpenTopography 分发；自用不涉及再分发                    |

用法：页面 URL 加 `?terrain=local`（别名 `fuzhou` / `offline`）；或 `.env.local`
写 `VITE_TERRAIN_URL=/terrain/fuzhou-cop30/` 设为默认。`?terrain=reearth` 可随时切回。

实现细节：

- `src/maps/terrain.js` 的 `LOCAL_TERRAIN_URL` 用**相对路径 + 末尾斜杠**，否则 Cesium
  以它为 base 拼 `layer.json` 会丢层级；
- `src/adapter/cesium/terrain.js` 对相对地址自动关闭 `requestWaterMask`（mago 产物没有
  `watermask` 扩展），避免无谓告警；
- 本地切片没有全球兜底：范围外 Cesium 回落椭球平地，所以**不做默认**，只做按需切换。

重新生成（改了范围/精度时）：

```powershell
# 1) 取 DEM（key 放 .env.local 的 OPENTOPOGRAPHY_API_KEY）
$env:OPENTOPOGRAPHY_API_KEY = "..."
curl "https://portal.opentopography.org/API/globaldem?demtype=COP30&south=25.7&north=26.3&west=119.2&east=120.0&outputFormat=GTiff&API_Key=$env:OPENTOPOGRAPHY_API_KEY" -o fuzhou_cop30.tif

# 2) 切片（不要加 -j，mago 1.14.2 会在 generateAvailableTiles 抛 NPE）
& "C:\Program Files\Microsoft\jdk-21.0.13.102-hotspot\bin\java.exe" -jar mago-3d-terrainer.jar `
  -i fuzhou_cop30.tif -o fuzhou-cop30 -maxDepth 12 -geoid EGM2008

# 3) 拷进 public（构建时随 dist 一起发布）
Copy-Item .\fuzhou-cop30\* .\public\terrain\fuzhou-cop30\ -Recurse -Force
```

代价与取舍：`public/terrain` 会进 `dist`（+6.44 MiB），生产端由 `server.mjs` 的静态
路由直接服务；980 个二进制文件若提交 Git 会让仓库变重，自用阶段可不提交、按上面
三步随时重建。

## 9. 设置面板入口「三维地形」

设置齿轮（`#dx-settings`）→ 主页面「三维地形」按钮 → 二级页，三个单选项，切换即时生效：

| 选项             | 地址                                                 | 说明                                    |
| ---------------- | ---------------------------------------------------- | --------------------------------------- |
| 关闭（椭球平地） | 无                                                   | 最省流量，无起伏                        |
| Re:Earth 在线    | `https://terrain.reearth.land/cesium-mesh/ellipsoid` | 全球 30 m DEM，需联网                   |
| 本地福州切片     | `/terrain/fuzhou-cop30/`                             | 离线 30 m，仅 25.7–26.3N / 119.2–120.0E |

实现要点：

- `src/adapter/cesium/terrain.js` 的 `createTerrainController(viewer)` 挂在 `viewer.__terrain` 上，
  `state` 暴露 `mode / url / status / error / hasVertexNormals / hasWaterMask`，`setMode()` 异步切换；
- **成功才替换** `viewer.terrainProvider`，失败只 `console.warn` 并保留原 provider，不会因为一次 404 变白屏；
- 记住的选择写在 `localStorage` 的 `gev:terrain-mode`（`off / reearth / local`），下次打开自动恢复；
- 初始优先级：`?terrain=` URL 参数 > 记住的模式 > `VITE_TERRAIN_URL` > 内置 Re:Earth；
- 本地切片按相对地址判定，自动关掉 `requestWaterMask`（mago 产物只有 `octvertexnormals`）。

与画质页一样，二级页有返回 / 关闭 / Esc 回主页面；`?terrain=off` 这类 URL 参数只影响本次打开，
面板里切一次就会覆盖并记住。
