# CI 门禁（R-6）

## 结论

仓库根已有 `.github/workflows/ci.yml`，在 `windows-latest` + Node 22 上跑与本地一致的发布门禁；本地用 `npm run ci` 复现同一顺序。

```powershell
cd D:\FlightWeb\01-运行核心\flight-web
npm run ci
```

## 顺序

| 步骤 | 命令 | 失败含义 |
|---|---|---|
| 静态门禁 | `npm run verify:static` | ESLint / `tsc --noEmit` / i18n 键校验失败 |
| 单测 | `npm run test:unit` | 任一 `test/unit-*.test.js` 失败 |
| 机型注册表 | `npm run check:model-assets:files` | 94 个 GLB 头/注册表不一致 |
| API 构建 | `npm run build:api` | 服务端入口构建失败 |
| 前端构建 | `npm run build` | Vite 构建失败，含 public 小资产复制（`fs/promises.cp`） |
| 资产（可选） | `npm run verify:assets` | 仅当 `public/models/fsltl` 存在时跑；4 GB 资产不在 Git 仓库 |

## 说明

- `npm ci` 依赖 `package-lock.json`；锁文件变更必须一起提交。
- CI 不跑真实 ego 浏览器 QA 与冷启动基准（需要本机 Chrome/ego 和演示数据）；这两项仍是发布前本地门禁，见 `docs/performance/DEMO_COLDSTART_BASELINE.md`。
- `verify:assets` 在 CI 中默认跳过，因为 FSLTL 资产包不入库；发布机必须本地跑一次并把结果记入 `docs/assets/MODEL_ASSET_VALIDATION.md`。
- `FLIGHTWEB_METRICS_TOKEN` 不写进 CI；指标鉴权由单测覆盖，不在流水线起长驻服务。
