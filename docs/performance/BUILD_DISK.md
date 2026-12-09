# 构建体积与磁盘（P2-1）

## 结果

| 指标 | 优化前（审查基线） | 优化后（2026-12-09） |
|---|---:|---:|
| `dist` 体积 | 约 4.15 GB | **25.11 MB**（1,589 文件） |
| `dist` 文件数 | 9,499 | 1,589 |
| 构建耗时 | 约 2m31s ～ 3m05s | **21.83 s**（最终复测；含 public 小资产 `fs/promises.cp`） |
| `public/models` | 被复制进 `dist` | 不再复制，运行时从 `ROOT/public/models` 回退 |

## 做法

1. `vite.config.js` 设置 `build.copyPublicDir: false`，不再把 4.1 GB 的 `public/models` 复制到 `dist`。
2. 新增 `copySmallPublicAssets()` 构建插件，只复制 `public/assets`、`public/terrain` 等约 6.7 MB 小资产。
3. 保留 `SKIP_PUBLIC=1`：只改 JS 时可跳过所有 public 复制。
4. 生产 `server.mjs` 已有 `/models/**` → `ROOT/public/models` 回退，以及 `/models/fsltl/official|baked` → `02-成品资产/out/fsltl-baked` 回源，因此不复制模型不会造成 404。

## 官方依据与本地例外

- `build.copyPublicDir` 是 Vite 官方构建选项，默认 `true`；设为 `false` 后由插件按需复制。
- R-9（2026-12-09）：本机 Node 22.23.2 + Windows 对 `fs.cpSync` 目录递归复制仍会原生崩溃（`0xC0000409`），官方异步 `fs.promises.cp()` 可正常复制。插件已改为 `await cp(..., { recursive: true, force: true })`，不再保留手写 `readdirSync + copyFileSync` 递归；这是运行时缺陷的规避，不是通用最佳实践。

## 验收

- `npm run build`：`✓ built in 21.83s`，退出码 0；`dist` 1,589 个文件 / 25.11 MB。
- 最大业务 chunk：`flights` 495.19 KB（gzip 124.47 KB）、`KA` 322.23 KB（gzip 65.04 KB）、`EA` 257.13 KB；`airportsOpen` 已无 5.18 MB 单包，`egm96-1deg` 173.85 KB。500 KB 警告线内已无 500 KB+ chunk。
- 测试服务 HEAD 验证：
  - `/` → 200
  - `/models/a320.glb` → 200，`model/gltf-binary`
  - `/models/fsltl/official/E170.glb` → 200，回源 baked
  - `/models/fsltl/baked/B77W_CCA.glb` → 200，回源 baked
  - `/assets/logos/CCA.png` → 200
- 大 chunk 已按 R-1/R-2 拆分：机场库 52 个分片（最大 `KA` 322 KB），高程 173.85 KB；弱网 3s 门禁的复测结论见 `DEMO_COLDSTART_BASELINE.md`（仍受 Cesium 运行时体积限制）。
