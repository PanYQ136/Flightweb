# FSLTL 运行资产包与复现

更新时间：2026-12-09

## 为什么需要资产包

FSLTL / X-CSL 的机体、涂装和烘焙结果约 3.86 GiB，其中：

| 根目录 | 文件 | 体积 | git 状态 |
|---|---:|---:|---|
| `public/models/fsltl` | 3,199 | 2.81 GiB | 仅底模/索引入库；`tex/` 整目录忽略 |
| `02-成品资产/out/fsltl-baked` | 993 | 1.05 GiB | 工程外本地产物，不入库 |

这些文件受 FSLTL / 各航司涂装授权约束，只允许本机自用，不能推送到远程。普通 git 也不适合存 3.66 GiB 二进制。因此使用「小型锁文件 + 本地 7z 发布包」，而不是把资产塞进提交。

## 文件

- `data/fsltl-assets.lock.json`：逐文件 `size + SHA-256`，以及两个资产根、包的哈希。
- `tools/fsltl-assets.mjs`：扫描、打包、校验、恢复。
- 默认包：`D:\FlightWeb\02-成品资产\packages\flightweb-fsltl-assets-YYYYMMDD.7z`。

锁文件只记录相对路径，不记录 `C:\` 或用户目录；所有生成物都在 D 盘。

## 命令

```powershell
cd D:\FlightWeb\01-运行核心\flight-web

# 1. 扫描当前资产，重写 lock（资产变化后执行）
npm run fsltl:assets:scan

# 2. 生成 7z 包；拒绝覆盖已有包
npm run fsltl:assets:pack

# 3. 校验当前目录 + 包
npm run fsltl:assets:verify

# 4. 新机器恢复（默认恢复到 D:\FlightWeb）
npm run fsltl:assets:restore
```

指定包或目标目录：

```powershell
node tools/fsltl-assets.mjs restore --pack D:\path\assets.7z --dest D:\FlightWeb
```

## 实现依据

- 7z 命令行 `a` / `x` / `-o` / `-mx` 语义来自 7-Zip 官方命令行文档：<https://7-zip.org/7z.html>。
- SHA-256 使用 Node `crypto` 官方 API：<https://nodejs.org/api/crypto.html>。
- 资产根解析在 `server/fsltl-baked.mjs`，顺序为 `FSLTL_BAKED_ROOT` → `02-成品资产/out/fsltl-baked` → 旧布局 `out/fsltl-baked`。这样目录搬家后不会静默 404。

## 验收

- `npm run fsltl:assets:verify` 输出 `asset lock verified`。
- R-7 删除 11 个未引用近景资产后，旧的 `flightweb-fsltl-assets-20261209.7z` 内容/哈希已过期，**已删除**，避免误用；发布前重跑 `npm run fsltl:assets:pack`，包哈希会写入 lock 的 `packs[0]`，再用 `npm run fsltl:assets:verify -- --pack <新包>` 校验。
- `npm run test:unit` 中的 `unit-fsltl-assets` 校验锁结构、路径穿越和 baked 根解析。
- `server.mjs` 的 `/models/fsltl/baked/<TYPE>_<CODE>.glb` 在当前布局下能命中文件，而不是 404 后降级白模。

## 注意

- 不要把 `.7z` 放进 git，也不要 `git add -f` 图集；`public/models/liveries/`、`public/models/fsltl/tex/` 和 `public/models/fsltl/official/` 仍保持忽略。
- 2026-12-10 补齐 6 个官方底模到 `public/models/fsltl/official/`（B78X/DHC6/E170/E190/LJ25/P28A），2026-12-22 清理 SF34 CSL 备用副本后 `npm run fsltl:assets:scan` 得到 `public-fsltl` 为 3,199 文件 / 2.81 GiB；`official/` 按本地运行资产忽略，随 lock + 7z 恢复。
- 更新资产后必须重新 `scan` + `pack`，否则 lock 与包会漂移。
- 该包只用于本机/授权设备恢复，不对外分发。
