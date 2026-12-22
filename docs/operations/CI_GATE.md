# CI 门禁（R-6）

## 结论

仓库根已有 `.github/workflows/ci.yml`，在 `windows-latest` + Node 22 上跑与本地一致的发布门禁；本地用 `npm run ci` 复现同一顺序。

- 触发：`push` 到 `main`（源码推送目标）、任意 `pull_request`、手动 `workflow_dispatch`；同一 ref 的旧运行会被 `concurrency` 取消。
- 2026-12-21 修正：此前 `branches` 误写为 `[master]`，而源码一直推到 `main`，导致远端 CI 实际从未触发；现已对齐并补上 `test:unit:perf` 步骤。
- R26 起 `format:check` 也纳入 `npm run ci`；此前仅在 `npm run test` 与 workflow 中，且仓库有 9 个文件未格式化，已统一用 Prettier 修正。

```powershell
cd D:\FlightWeb\01-运行核心\flight-web
npm run ci
```

## 顺序

| 步骤         | 命令                               | 失败含义                                                                                                                                               |
| ------------ | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 静态门禁     | `npm run verify:static`            | ESLint / `tsc --noEmit` / i18n 键校验失败；`tsconfig` 保持 `checkJs:false`，32 个核心纯模块（geo/domain/render/state）以 `// @ts-check` 文件级渐进强制 |
| 边界审计     | `npm run verify:boundaries`        | 已跟踪文件出现受限资产/本地 env/凭证/私钥，或 `.gitignore`、默认回环监听、`/tools` 开关被破坏                                                          |
| 格式门禁     | `npm run format:check`             | Prettier 格式不一致（`.gitattributes` 固定 LF）                                                                                                        |
| 单测         | `npm run test:unit`                | 任一 `test/unit-*.test.js` 失败（543 项；3 项读取 `public/models` 的资产测试在受限资产缺失时明确 skip）                                                |
| 视图性能     | `npm run test:unit:perf`           | `unit-view-perf.test.js` 失败                                                                                                                          |
| 机型注册表   | `npm run check:model-assets:files` | 94 个 GLB 头/注册表不一致；纯源码检出无 `public/models` 时打印跳过并 exit 0（设 `FLIGHTWEB_REQUIRE_MODEL_ASSETS=1` 可强制要求）                        |
| API 构建     | `npm run build:api`                | 服务端入口构建失败                                                                                                                                     |
| 前端构建     | `npm run build`                    | Vite 构建失败，含 public 小资产复制（`fs/promises.cp`）                                                                                                |
| 体积预算     | `npm run budget:bundle`            | `dist/assets` JS 超预算（单 chunk > 600 KiB raw / 170 KiB gzip，总量 > 8 MiB raw / 2 MiB gzip）；基线见 `docs/performance/BUNDLE_BUDGET.md`            |
| 资产（可选） | `npm run verify:assets`            | 仅当 `public/models/fsltl` 存在时跑；4 GB 资产不在 Git 仓库                                                                                            |

## 本机发布门禁（R26）

依赖 4 GB `public/models`、ego 浏览器或 4325 端口长驻服务的门禁无法在纯源码 CI runner 上执行，现统一为两个一键脚本：

| 命令                           | 内容                                                                                                                                                                                                                       | 前置条件                                                             |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `npm run ci:assets`            | `verify:assets` → `verify:hinge-safety`（`tools/audit-hinge-safety.mjs`，存在 frozen/unsafe 族即退出码 1）→ `verify:pose-safety` → `verify:a388` → `verify:asset-baseline`（对比 `docs/assets/known-asset-baseline.json`） | 本机 `public/models/fsltl`（含 `flap-hinges.json`、`a388/liveries`） |
| `npm run verify:trail-scrub`   | 航迹回看 7 步状态机浏览器验收（`_logs/trail-scrub-verify.json` + 截图）                                                                                                                                                    | 先启动 `npm run dev`（4325）；本机 Chrome/Chromium                   |
| `npm run verify:ego`           | 全量 ego 交互/布局/视口验收                                                                                                                                                                                                | 本机 `ego-browser` 与 4325 服务                                      |
| `npm run verify:release-local` | `ci` → `ci:assets` → `verify:trail-scrub` → `verify:ego` 全链                                                                                                                                                              | 同上，先启动 4325                                                    |

- CI workflow 在 `Asset modules` 之后新增说明步骤，明确打印上述本机门禁清单与“clean CI 无法执行”的原因，不静默跳过。
- 涉及模型、涂装、姿态/襟翼、Cesium 交互或 UI 的改动，本地推送前至少跑 `ci:assets`；涉及航迹回看/交互的改动再跑 `verify:trail-scrub` 与对应 `verify:ego` 子项。
- 修改模型/涂装/pose 后自动对比 `docs/assets/KNOWN_ASSET_BASELINE.md` 的已知基线（见该文档），防止修复一族坏另一族。

## 说明

- `npm ci` 依赖 `package-lock.json`；锁文件变更必须一起提交。
- CI 不跑真实 ego 浏览器 QA 与冷启动基准（需要本机 Chrome/ego 和演示数据）；这两项仍是发布前本地门禁，见上节 `ci:assets` / `verify:release-local` 与 `docs/performance/DEMO_COLDSTART_BASELINE.md`。
- 2026-12-21：`scripts/verify-trail-scrub.mjs` 实跑 32/32 通过（headless Chromium + swiftshader）。
- 2026-12-22（R26）：本机实跑完整 `npm run ci` 退出码 0——单测 543/543 pass、性能单测 13/13 pass、边界审计 974 个已跟踪文件且受限路径 0、`build:api` + `build` 成功、`budget:bundle` PASS（最大 chunk `flightsLayer` 544.5 KiB raw / 141.4 KiB gzip，全部 JS 6573.2 KiB raw / 1592.0 KiB gzip）。日志：`D:\FlightWeb\_logs\r26\ci-full-20261222.log`。
- 航迹回看 7 步状态机有独立浏览器验收：`npm run verify:trail-scrub`（puppeteer-core + 本机 Chrome/Chromium，默认访问 `http://127.0.0.1:4325/?demo=80&verify=1`，可传 URL 覆盖）。要求服务已启动；结果写入 `_logs/trail-scrub-verify.json` 与 `_logs/trail-scrub-*.png`。覆盖：0.5s 悬停/点击线进入、抓取点吸附与高亮标记、镜头过渡保距保俯角、跟踪与航迹继续增长、拖线回看与两端夹紧、离线拖动绕点旋转与俯仰限位、线外点击不退出、再点线退出并恢复跟随。
- `verify:assets` 在 CI 中默认跳过，因为 FSLTL 资产包不入库；发布机必须本地跑一次并把结果记入 `docs/assets/MODEL_ASSET_VALIDATION.md`。
- `FLIGHTWEB_METRICS_TOKEN` 不写进 CI；指标鉴权由单测覆盖，不在流水线起长驻服务。
