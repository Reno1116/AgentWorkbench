# AgentWorkbench 架构地图

## 分层与依赖方向

| 层 | 目录与文件 | 依赖方向 |
| --- | --- | --- |
| 入口 | `server.mjs` | 启动 HTTP 服务并装配路由和外围服务 |
| 路由与外围 | `lib/control/{router,file-routes,galax-routes}.mjs`、`lib/{gates,intelligence,quotas,records,workflows}.mjs` | 路由转发到领域服务，装配时可引用适配器入口 |
| 编排与领域服务 | `lib/control/{rooms,room-inputs,tool-requests,changes,approvals,review,review-runner,providers,custom-members,member-templates,profiles,store,locks,git,templates,folder-picker,galax-core,galax-capabilities,uploads,relay,security}.mjs`、`lib/control/models/catalog.mjs`、`lib/control/galax/*` | 编排调用领域服务、适配器和策略，领域内共享模块可复用。Galax 各模态的 CLI 参数由领域模块构造，适配器统一执行 |
| 适配 | `lib/control/adapters/*` | 调用策略和共享服务，例如 `relay.mjs`、`providers.mjs`、`models/catalog.mjs` |
| 策略红线 | `lib/control/policy/*` | 复用同层策略与共享工具 |
| 前端子应用 | `web/src/*` | 通过 HTTP/SSE 与后端通信，前后端源文件之间禁止直接 import |

策略和适配器禁止依赖 `router.mjs`、`rooms.mjs`、`changes.mjs`、`approvals.mjs` 和 `review.mjs`。策略也禁止依赖适配器。`lib/` 禁止引用 `server.mjs` 或 `web/`。

`adapters/index.mjs` 负责聚合注册，可引用同层适配器。其余现有横向引用在检查脚本中按来源和目标逐对登记，包括复用 `claude-stream.mjs`、`local-readonly.mjs`、`codex-app.mjs`、`gemini.mjs` 和 `openai-chat.mjs` 的引用。

## 新功能放哪

| 变更 | 落点 |
| --- | --- |
| 新模型渠道 | 在 `lib/control/adapters/<name>.mjs` 实现，在 `adapters/index.mjs` 注册，`rooms.mjs` 继续走现有分发入口 |
| 新 HTTP 接口 | 在 `router.mjs`、`file-routes.mjs` 或 `galax-routes.mjs` 做参数校验与路由转发，业务规则放对应领域服务 |
| 房间编排、变更、审批、审查 | 房间编排放在 `rooms.mjs`，变更与审批分别放在 `changes.mjs`、`approvals.mjs`，审查规则放在 `review.mjs`，自动审查与返修执行放在 `review-runner.mjs` |
| 权限规则与红线 | 放在 `lib/control/policy/` 的对应模块 |
| 新前端接口 | 放到 `web/src/api.ts` 的对应分段，组件复用现有请求和订阅入口。Galax 子模块 `web/src/lib/galax-api.ts` 由 `api.ts` 对外导出 |

## Code Review 节奏

- 每单附 3 行结构变更声明，由另一模型快审模块边界、行数基线、跨层 import 和重复实现。
- 每 10–15 个 commit 做一次只读架构体检，最多列出 5 条漂移，挑 1–2 条单开还债单。

## 行数基线

单文件上限为 400 行。下表为护栏启用时的快照，机器检查以 [行数基线](tools/arch-baseline.json) 为准。

| 文件 | 行数 |
| --- | ---: |
| `lib/control/adapters/codex-app.mjs` | 419 |
| `lib/control/changes.mjs` | 857 |
| `lib/control/policy/hardblock.mjs` | 610 |
| `lib/control/providers.mjs` | 598 |
| `lib/control/rooms.mjs` | 1465 |
| `lib/control/router.mjs` | 593 |
| `web/src/App.tsx` | 634 |
| `web/src/api.ts` | 434 |
| `web/src/components/panels/SettingsDialog.tsx` | 484 |

先用门禁冻结现有行数，再按单一职责单开还债单拆分。文件缩短后可下调基线，降至 400 行以内可移除条目并恢复默认上限。
