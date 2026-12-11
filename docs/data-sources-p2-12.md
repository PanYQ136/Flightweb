# 底图数据来源与署名口径（P2-12）

> 2026-12-11 更新：默认底图改为 Esri World Imagery（全球统一、国内可直连）。
> 设置菜单仍保留“天地图 WGS84”，选中后经同源 `/api/imagery/tianditu`
> 代理加载 `img_c` 影像 + `cia_c` 注记；`TIANDITU_KEY` 配置在服务端，前端只开
> `VITE_TIANDITU_ENABLED=1`。无 key 时天地图 radio 禁用并回退可用源。
> “自用、不商用”口径不变：高德境内 + Esri 境外互斥切换仍保留在 `auto` 模式。

## 一、运行时口径

| 底图 | 入口 | 瓦片地址 | 坐标系 | 授权/凭证 | 署名 |
| --- | --- | --- | --- | --- | --- |
| 天地图 WGS84（手动可选） | `src/maps/imagery.js#createTiandituLayers` → `server/providers/imagery/tianditu.js` | 同源 `/api/imagery/tianditu/{img\|cia}/{TileMatrix}/{TileRow}/{TileCol}.jpg`，服务端转发官方 WMTS；TileMatrix 1–18（Cesium level 0–17），KVP `LAYER=img\|cia`、`TILEMATRIXSET=c` | WGS84 / CGCS2000，EPSG:4326 | `TIANDITU_KEY`（`.env.local`，仅服务端）；前端 `VITE_TIANDITU_ENABLED` 开关；无 key 代理返回 503、前端不启用 | `Imagery: 天地图 WGS84 · 国家地理信息公共服务平台` |
| 高德卫星（auto 境内 / 手动） | `src/maps/imagery.js#createAmapSatelliteImagery` | `webst0{1-4}.is.autonavi.com/appmaptile?style=6...&key=…` | GCJ-02 | `VITE_AMAP_KEY`（`.env.local`，不入库） | `Imagery: AutoNavi (AMap) satellite · GCJ-02` |
| Esri World Imagery（默认 / auto 境外 z≥8 / 手动） | `createEsriGlobalSatelliteImagery` | `server.arcgisonline.com/.../World_Imagery/MapServer/tile/{z}/{y}/{x}` | WebMercator | 公开在线服务；自用，商用需签约 | `Imagery: Esri World Imagery · Esri, Maxar, Earthstar` |
| NASA GIBS Blue Marble（无 key / 显式） | `createGigsImagery` → `server/providers/imagery/gibs.js` | 同源 `/api/imagery/gibs/{z}/{y}/{x}.jpeg`，转发 GIBS WMTS | EPSG:3857 | 公有领域，免密钥 | `Imagery: NASA Blue Marble · NASA EOSDIS GIBS (public domain)` |
| Cesium ion World Imagery（可选） | `resolveBaseImagery({prefer:'ion'})` → `createIonImagery()` | `api.cesium.com` 签发 Bing endpoint | WebMercator | `VITE_CESIUM_ION_TOKEN`（`.env.local`，不入库） | `Imagery: Cesium ion World Imagery · Bing Maps` |

选择方式：默认 `esri`（设置菜单第四项，首次访问即选中）；`?basemap=tianditu|auto|amap|esri`
显式指定，持久化键 `gev:basemap-mode`。设置菜单四项并列；已有手动选择仍优先于默认值。
tianditu 未启用或服务端 key 缺失时 radio 显示“天地图 Key 未配置”并禁用，底图回退首个
可用源（reason=unavailable）。`auto` 在中国陆域多边形内优先高德→天地图→Esri，
境外 z≥8 优先 Esri→天地图→高德；ion 无 token 或调用失败时自动回退 GIBS。

## 二、署名如何生效

- `src/adapter/cesium/viewer.js` 在创建 `Viewer` 后按当前相机位置决定
  `show=true` 的唯一活动层，并把该层 credit 写入 `#imagery-credit`，
  同时写 `data-source="tianditu|amap|esri|gibs|ion"`。
- `camera.moveEnd` 时重算：境内/境外切换与署名单行同步刷新；不是“来源清单”。
- 桌面端保留 Cesium 官方 `cesium-viewer-bottom`（含 ion `Data attribution`）；
  `#imagery-credit` 在其上方常驻。
- 移动端（≤720px）隐藏 Cesium 长署名，`#imagery-credit` 9px 单行贴底；
  320×568 截图确认不压命令坞。

## 三、授权结论（按用户“自用、不商用”口径）

1. **天地图**：官方公共服务，需申请 `tk`；本工程只在服务端 `TIANDITU_KEY`
   读取，前端不持有真实 key。自用/商用前均需确认账号配额与服务条款；
   无 key 时代理返回 503、前端不启用。浏览器 UA 直连会被 WAF 403，故统一走
   同源代理。
2. **高德**：key 已接入 `auto` 默认；`webst0*.is.autonavi.com` 仍是网页瓦片
   端点，不是面向第三方的开放 API。自用不商用是用户明确取舍；**不用于商用**。
3. **Esri**：公开端点只用于境外 z≥8 的补充；商用/高流量需签约，自用保留。
4. **GIBS**：公有领域，作为无 key/失败回退，自用/商用均可。
5. **Cesium ion**：token 属个人账户；2026-11-24 实测请求
   `v1/assets/2/endpoint` 返回 `401 INVALID_TOKEN`，当前 `?basemap=ion`
   会自动回退 GIBS；token 有效后无需改代码即可启用。

## 四、验证

- 2026-11-25 有 key：设置面板四项并列，天地图 radio 选中且可切换；状态为
  “数据源：天地图 WGS84 · 手动选择”，credit `Imagery: 天地图 WGS84 · 国家地理信息
  公共服务平台`；浏览器 0 pageError。
- 同源代理：`/api/imagery/tianditu/img/1/0/0.jpg` 200 `image/jpg` 12854 B；
  `/cia/1/0/0.jpg` 200 `image/png` 3328 B；`img/6/8/52` 5682 B、`cia/6/8/52`
  12264 B；真实北京 z6 tile 可见影像与中文注记。
- 无 key 回退：设置面板四项并列、天地图 radio 选中但禁用，文案“天地图 Key
  未配置”；底图回退高德、credit `AutoNavi (AMap)`，0 pageError。
- `auto` 初始（118.1E/24.5N/12M）：2 层，AMap show=true、Esri show=false，
  credit `AutoNavi (AMap)`；请求域 `webst0*.is.autonavi.com`，0 pageError。
- 法兰克福 8.55E/50.04N/8km：自动切 Esri，credit `Esri World Imagery`，
  请求域 `server.arcgisonline.com`。
- 北京 116.4E/39.9N/8km：切回 AMap，credit 恢复 `AutoNavi (AMap)`。
- `?basemap=gibs`：1 层、同源 `/api/imagery/gibs`、host 仅 `127.0.0.1:4300`。
- `?basemap=ion`：请求 `api.cesium.com` 后回退 GIBS，0 pageError。
- 截图：`01-desktop-settings-tianditu-default.png`、`basemap-amap.png`；
  探针 `probe-quality-tianditu.mjs`。
