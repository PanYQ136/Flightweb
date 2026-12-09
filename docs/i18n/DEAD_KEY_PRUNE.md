# i18n 死键剪枝（P2-3）

## 结果

| 指标 | 剪枝前 | 剪枝后 |
|---|---:|---:|
| `zh-CN.json` 键数 | 3,231 | 1,004 |
| 删除键数 | — | 2,227 |
| 保留在基线的动态/短键 | — | 343（其中 330 仍无法静态匹配） |
| `verify:i18n` | 通过 | 通过 |

`npm run verify:i18n` 输出：`1004 keys across 1 locales; 330 unreferenced (all in the baseline)`。`npm run test:unit` 的 `unit.test.js` 48 项通过；`verify-demo-ego.mjs` 通过（342 架、chip DEMO、0 console error）。

## 删除口径

从 `scripts/i18n-dead-key-baseline.json` 的存量死键中删除满足以下全部条件的键：

1. 仍存在于 `zh-CN.json`；
2. 长度 ≥ 8；
3. 不以空白或 `·` / `.` 开头（这些多半是运行时拼接的状态后缀）；
4. 不是任何其他 catalog 键的子串（子串关系是动态组合的强信号）。

保留的 343 个键继续留在 baseline，避免把 `t(' · ' + state)` 这类运行时拼接误删后静默回退英文。

## 验证

```powershell
npm run verify:i18n
node --test-concurrency=1 --import ./test/helpers/register-json-hooks.mjs --test test/unit.test.js
npm run build
npm run test:server -- --port 4320 -- node scripts/run-ego.mjs scripts/verify-demo-ego.mjs
```

`test/unit.test.js` 的键规模 sanity 从 `>2000` 调整为 `>800`，因为本次已按审计结论剪除确认无引用的死键；测试仍防止词表被误清空。
