# Handoff：AgentWorkbench 架构治理、Code Review 规则与前端设计规范

> **交接用途**：供 **Codex** 对本轮新建的架构护栏、Code Review 流程、前端设计规范体系以及 `lib/control/rooms.mjs` 前三刀重构做全面、独立的代码与规则审查。
> **更新日期**：2026-12-12
> **目标分支**：`main`（远端 `origin/main`）

## 0. 交接摘要（必填 5 项）

| 项目 | 内容 |
|---|---|
| **代码 Commit 链** | `6f808bc`（双门禁 + 地图 + Dialog 三档 + Gallery）→ `f14bd6e`（5 个模式原语 + `app.css` token 统一 + Galax 对齐）→ `2e292fc`（第一刀 `room-inputs.mjs`）→ `970b0ca`（第二刀 `tool-requests.mjs`）→ `913e447`（修 `control-rooms.test.mjs` 会话用例）→ `48258fd`（第三刀 `review-runner.mjs`） |
| **核心产物路径** | 规则与地图：`AGENTS.md`、`CLAUDE.md`、`ARCHITECTURE.md`、`design/DESIGN-WORKBENCH.md`<br>机器门禁：`tools/check-arch.mjs`、`tools/arch-baseline.json`、`tools/check-ui.mjs`、`tools/ui-baseline.json`、`.githooks/pre-commit`<br>前端原语与样板：`web/src/styles/tokens.css`、`web/src/styles/app.css`、`web/src/components/ui/{dialog,select,field,settings-section,list-row,status-pill}.tsx`、`web/src/dev/Gallery.tsx`<br>重构子模块：`lib/control/{room-inputs,tool-requests,review-runner}.mjs` 与对应 `test/control-*.test.mjs` |
| **已验项** | `npm run check`（124 架构文件 + 32 UI 文件 0 新增违规）；`npm --prefix web run build`（生产包 0 Gallery 泄漏）；`.githooks/pre-commit`（`100755`，实测自动拦截）；宿主机实测 90/90 审批策略回归 + 96/96 自动审核/合入/接力/插话/房间回归；开发态 `?gallery=1` 浏览器实点与目视截图验收 |
| **待验 / 待审项** | 请 Codex 结合第 6 节「重点核查清单」做跨维度审查（规则盲区、门禁绕过口、DI 边界安全性、测试缺口与下一步还债优先级） |
| **宿主机实测负责人** | 总控（Antigravity）与用户本机环境（Windows 10 / Node v24.13.0 / Git Bash） |

---

## 1. 背景与已拍板决策

2026-12-11 单日高频迭代 29 个 commit 后，项目暴露出两个核心治理痛点：① 后端 `lib/control/rooms.mjs` 单文件膨胀至 1,871 行且缺乏机器门禁与模块地图；② 前端虽有旧版 `DESIGN-WORKBENCH.md`，但代码侧缺字号/浅底/弹窗尺寸 token 和中层模式原语，不同会话开发新面板呈现“抽卡感”。

经 `claude-me` 与 `codex-me` 双模型只读会诊后，用户拍板以下 4 项铁律（本轮所有实现均严格按此落地）：
1. **硬门禁拦截**：采用零依赖棘轮脚本（`check-arch.mjs` + `check-ui.mjs`）接入 `npm run check`、`npm test` 前置与 `.githooks/pre-commit` 硬拦截；每次派单交付必附 3 行「结构变更声明」由另一模型快审。
2. **双轨外观边界**：UI 壳层（侧栏、顶栏、抽屉、弹窗、表单控件）严格锁死 `tokens.css` 固定语义 Token；用户外观自定义（`web/src/theme/appearance.ts` 的 `--aw-fs-*` / `--aw-c-*`）**仅限阅读内容区**，统一通过 CSS 变量注入，禁止改组件结构。
3. **代码化规范 + 活样板**：先补齐缺失 Token、将 `Dialog` 收敛为 3 档宽（`400 / 520 / 720`）+ `DialogHeader/Body/Footer`、补齐第一批 5 个中层模式原语，并建开发态 `?gallery=1` 原语总览页；存量旧页面不搞大迁移，由 `ui-baseline.json` 棘轮渐进收敛。
4. **单一规则入口**：根目录 `AGENTS.md` 作为唯一项目规则入口，`CLAUDE.md` 单行指向它，杜绝多端规则漂移。

---

## 2. 架构护栏与 Code Review 标准流程

### 2.1 规则与地图文件
- **`AGENTS.md`（14 行，唯一项目规则入口）**：
  - 索引 [ARCHITECTURE.md](../ARCHITECTURE.md) 与 [design/DESIGN-WORKBENCH.md](./DESIGN-WORKBENCH.md)；
  - 硬规则：① 功能单不顺手重构，重构单不顺手加功能；② 提交前必过 `npm run check`；③ 新增/修改 `web/src/components/ui/` 或 `web/src/styles/tokens.css` 属于**设计变更**须单独拍板，业务单只消费已有原语；④ 每次派单交付必附 3 行「结构变更声明」（模块边界或公共导出 / 行数基线 / 跨层 import）。
- **`CLAUDE.md`（4 行）**：明确仅指向 `AGENTS.md`。
- **`ARCHITECTURE.md`（49 行）**：定义 6 层架构（入口 `server.mjs` → 路由与外围 → 编排与领域服务 → 适配层 `adapters/*` → 策略红线层 `policy/*` → 前端子应用 `web/src/*`）、依赖方向、「新功能放哪」对照表、两档 Review 节奏与行数基线表。

### 2.2 自动化机器门禁
- **`tools/check-arch.mjs`（152 行，零依赖 ESM）** + **`tools/arch-baseline.json`**：
  - **扫描范围**：`server.mjs`、`lib/**/*.mjs`、`web/src/**/*.{ts,tsx,css}`（当前 124 个文件）。
  - **行数棘轮**：默认单文件上限 **400 行**；历史超限的 9 个大文件登记在 `tools/arch-baseline.json`，只许降不许涨（缩短时打印收紧提示，超 1 行即退出码 `1`）。
  - **5 条静态依赖方向规则**（词法切分跳过注释/字符串，解析静态 `import`、重导出 `export ... from` 与字面量动态 `import()`）：
    1. 策略层禁止依赖编排层（`router/rooms/changes/approvals/review`）、适配层或 `server.mjs`；
    2. 适配层禁止依赖编排层或 `server.mjs`；
    3. 适配器之间禁止新增横向依赖（`adapters/index.mjs` 聚合入口放行；历史 9 个适配器的既有引用按 `(source, target)` 对精确冻结在 `adapterReferences` 白名单中，新增横向依赖即报错）；
    4. 前端 `web/src/` 禁止直接依赖 `lib/` 或 `server.mjs`；
    5. 后端 `lib/` 禁止反向依赖 `server.mjs` 或 `web/`。
  - **单测**：`test/check-arch.test.mjs`（4 条用例覆盖正常通过、401 行拦截、基线增减与 5 类跨层依赖）。
- **Git 钩子与 npm 脚本接线**：
  - `.githooks/pre-commit`（`100755`）：执行 `npm run check`，失败打印拦截提示并退出非 0；
  - `package.json`：`"check": "node tools/check-arch.mjs && node tools/check-ui.mjs"`、`"hooks:install": "git config core.hooksPath .githooks"`、`"test": "npm run check && node --test test/*.test.mjs"`。

### 2.3 两档 Code Review 节奏
1. **单次派单快审**：实现方交付必附 3 行结构变更声明；由另一厂商模型只读聚焦 `git diff` 检查模块边界、基线、跨层 import、验收契约与重复造轮子（只报阻断项，不重跑耗时构建）。
2. **周期架构体检**：每 10~15 个 commit 做一次只读架构体检，最多输出 5 条漂移项，挑 1~2 条单开专门还债单（重构单与功能单严格隔离）。

---

## 3. `lib/control/rooms.mjs` 三刀渐进重构

为了不在高速迭代中碰坏任务调度与审批时序，按 **「先纯函数 → 再无状态工具 → 再首次引入显式 DI」** 顺序完成前三刀，`rooms.mjs` 从 **1,871 行压降至 1,465 行（累计净减 406 行）**：

| 刀次 | Commit | 新子模块（行数） | 迁出内容 | `rooms.mjs` 变化 | 新增独立单测 |
|---|---|---|---|---|---|
| **第一刀** | `2e292fc` | `lib/control/room-inputs.mjs`（119 行） | 9 个零状态纯函数（`relayOptions`、`writeOptions`、`roomRoster`、`settingsRoster`、`mergeOverrides`、`mergeRoomModels`、`chatHistory`、`providerState`、`roomProviderStates`）+ 2 个历史窗口常量 | 1,871 → 1,760（-111） | `test/control-room-inputs.test.mjs`（9/9） |
| **第二刀** | `970b0ca` | `lib/control/tool-requests.mjs`（109 行） | 5 个权限工具与指纹纯函数（`permissionTool`、`scopedTarget`、`approvalFingerprint`、`approvalRisk`、`persistedTargets`）+ `fingerprintExcluded` 常量 | 1,760 → 1,660（-100） | `test/control-tool-requests.test.mjs`（6/6） |
| **第三刀** | `48258fd` | `lib/control/review-runner.mjs`（219 行） | 7 个自动审查执行函数封装为 `createReviewRunner({ state, config, helpers })`，仅暴露 `runReviewTask` / `settleReview` / `stopReviews`（其余 4 个私有） | 1,660 → 1,465（-195） | `test/control-review-runner.test.mjs`（6/6） |

**第三刀 DI 关键契约（重点审查面）**：
- `state`（7 键，按引用共享可变容器）：`store, changes, registry, locks, tasks, reviewTasks, waves`。
- `config`（2 键，调用时动态求值不缓存）：`reviewTimeoutMs, getGates`。
- `helpers`（12 键，已逐一核对零死参数）：`memberTask, roomTasks, status, enqueue, recordDegraded, clearedDegradation, dispatchOverrides, registeredProject, permissionHandler, audit, recordRelay, cancelTask`。
- **4 个跨模块共享 `task` 字段**：`reviewDisabled`（`rooms.mjs` 写）、`reviewStopped`（runner 写）、`nextReview`（`rooms.mjs` 写）、`deferredSettle`（runner 写、`rooms.mjs` `pump()` 清空，保持原同步/异步时序）。

> 另于 `913e447` 修复了 `test/control-rooms.test.mjs` 2 条存量 `ENOENT` 用例（根因：`ed47b1e` 将 `allowMemberWrite` 默认改为 `true`，而写入模式本身为 `sessionless = true`，该 2 条测会话持久化的老用例补传 `allowMemberWrite: false` 后恢复 7/7 全绿）。

---

## 4. 前端设计规范定型与消抽卡体系

### 4.1 Token 与样式层统一
- **`web/src/styles/tokens.css`（69 行，Tailwind v4 `@theme static` + `@source not "../dev"`）**：
  - 保留既有颜色/字体/圆角/间距 token；
  - 补全 **5 档字号语义 token**（`--text-title-lg/md/sm`、`--text-body`、`--text-caption` 及行高/字重/字距）；
  - 补全 **4 个状态浅底 token**（`--color-ok/warn/danger/info-soft`）；
  - 补全 **3 档弹窗宽度**（`--size-dialog-sm: 400px` / `md: 520px` / `lg: 720px`）、`--width-reading: 840px`、`--shadow-pop`、`--shadow-dialog`。
- **`web/src/styles/app.css`**：`.wb-title-lg/md/sm`、`.wb-body`、`.wb-caption` 统一消费 `var(--text-*)`；阅读列宽 `840px` 消费 `var(--width-reading)`；`.context-menu` 与 `.chat-mention-menu` 阴影消费 `var(--shadow-pop)`（像素展开 100% 等价）。
- **`design/DESIGN-WORKBENCH.md`**：重写为单页速查手册，含双轨外观边界表、Token 表、「场景 → 选用原语」决策表、禁令与验收闭环。

### 4.2 原语升级与 5 个新增中层模式原语
- **`web/src/components/ui/dialog.tsx`**：升级为支持 `size?: 'sm' | 'md' | 'lg'`（默认 `'md'`）并新增导出 `DialogHeader` / `DialogBody` / `DialogFooter`；现有 6 个弹窗调用方（7 处入口）全部收口为三档尺寸。
- **新增 5 个模式级原语**（每个文件顶部带 2 行「适用场景 / 禁止用途」注释）：
  - `select.tsx`（`Select`，`sm` 28px / `md` 32px）
  - `field.tsx`（`Field`，label / required / hint / `role="alert"` error / action）
  - `settings-section.tsx`（`SettingsSection` + `SettingsRow`，单条 `border-line` 分隔）
  - `list-row.tsx`（`ListRow`，可点击 `<button>` 与静态 `<div>`、`default`/`compact` 密度、`selected`/`disabled`/`aria-disabled`）
  - `status-pill.tsx`（`StatusPill`，5 种 tone × `soft`/`plain` 表面 + 6px 状态圆点）
- **开发态活样板页**：`web/src/dev/Gallery.tsx`（通过 `web/src/main.tsx` 仅在 `import.meta.env.DEV && ?gallery=1` 时动态加载，生产构建已实测 0 泄漏），集中展示 Color Tokens、Typography、Controls、Pattern Primitives、Containers & Patterns。

### 4.3 UI 自动化门禁
- **`tools/check-ui.mjs`（105 行，零依赖 ESM）** + **`tools/ui-baseline.json`**：
  - 扫描范围：`web/src/App.tsx`、`web/src/components/**/*.tsx`（排除 `components/ui/`）、`web/src/theme/*.tsx`（当前 32 文件）。
  - 4 条拦截规则：`raw-hex`（裸 `#hex`，排除注释与 URL hash）、`arbitrary-tw`（`text-[` / `w-[` / `rounded-[` / `bg-[#` / `shadow-[` / `border-[#`）、`raw-button`（原生 `<button`）、`raw-form-control`（原生 `<input`/`<select`/`<textarea`，放行 `type="file"`）。
  - 棘轮机制：存量按「文件 × 规则」冻结在 `tools/ui-baseline.json`（当前实际违规 42，基线额度 44，已有 2 处下降空间）；新增 1 处即阻断。
  - 例外机制：支持同行或上一行 `// ui-allow: <非空理由>`，但每次运行强制输出例外总数与逐条位置清单防止滥用。
  - 单测：`test/check-ui.test.mjs`（4/4 通过）。

---

## 5. 当前实测与基线状态

| 检查 / 测试 | 命令 | 实际输出 |
|---|---|---|
| 双门禁串联 | `npm run check` | `架构检查通过 · 扫描文件 124 个 · 基线大文件 9 个 · 依赖规则 5 条`；`[check-ui] Scanned 32 files \| baseline violations 42/44 \| ui-allow 0 \| increases 0` |
| 前端构建与产物检查 | `npm --prefix web run build` | `tsc --noEmit && vite build` 通过；生产 JS 中 `Pattern Primitives\|工作台原语总览` 匹配 `0` |
| 门禁 + 审批 + 策略 + 输入 + 工具回归 | `node --test test/control-tool-requests.test.mjs test/control-approvals.test.mjs test/control-room-write-gate.test.mjs test/control-policy.test.mjs test/control-room-inputs.test.mjs test/check-arch.test.mjs test/check-ui.test.mjs` | **90/90 通过** |
| 自动审核 + 合入 + 接力 + 插话 + 房间回归 | `node --test test/control-review-runner.test.mjs test/control-review.test.mjs test/control-automerge.test.mjs test/control-rooms.test.mjs test/control-relay.test.mjs test/control-interject.test.mjs` | **96/96 通过** |
| 开发态 Gallery 实测 | 本地 Vite 访问 `/?gallery=1`（`1280×800`） | 0 控制台/页面报错；Dialog `md`、Drawer、`Select`、`Switch`、`ListRow` 交互正常，视觉统一 |

当前 9 个超 400 行文件基线（`tools/arch-baseline.json`）：
`rooms.mjs (1465)`、`changes.mjs (857)`、`App.tsx (634)`、`hardblock.mjs (610)`、`providers.mjs (598)`、`router.mjs (593)`、`SettingsDialog.tsx (484)`、`api.ts (434)`、`codex-app.mjs (419)`。

---

## 6. 重点请 Codex 审查的核查清单（已知薄弱点与开放议题）

以下问题已在内部 DeepSeek 盲审中初步浮现，**请 Codex 重点审视是否需要加固或调整设计**：

1. **`tools/check-arch.mjs` 的边界与保护面**
   - `orchestration` 集合目前仅含 `router/rooms/changes/approvals/review`；新拆出的 `room-inputs.mjs`、`tool-requests.mjs`、`review-runner.mjs` 尚未纳入反向依赖保护名单（例如 `adapters/*` 或 `policy/*` 反向引用它们时目前不会被脚本拦截）——是否应把同层领域子模块纳入规则，或改为目录级分层判定？
   - 依赖扫描仅支持相对路径字面量，不覆盖模板字符串动态 `import()`、路径别名或无扩展名导入；另 `tools/check-arch.mjs:46` 对 `public/workbench` 的过滤实为死代码。
2. **`tools/check-ui.mjs` 的绕过口与盲区**
   - `arbitrary-tw` 目前仅匹配精确前缀（`w-[`、`text-[`、`rounded-[` 等），`max-w-[...]`、`min-w-[...]`、`rounded-t-[...]`、`drop-shadow-[...]`、`bg-[rgb(...)]` 均可绕过；
   - `components/ui/` 整体豁免扫描（合理豁免原生 `<button>`），但也顺带放开了 `ui/` 内部的 `raw-hex` 与任意 px；例如 `ui/dropdown-menu.tsx` 仍硬编码阴影字面量，且 `select.tsx`/`status-pill.tsx` 为规避 `tailwind-merge` 将自定义 `text-body`/`text-caption` 当颜色类覆盖，把字号类放在 `cn()` 外，与 `input.tsx`/`badge.tsx` 用 `.wb-*` 的写法尚不完全统一；
   - `ui-baseline.json` 当前为 `42/44`（存量已下降 2 处但未告警/强制收紧），是否应像 `check-arch.mjs` 一样输出“可收紧基线”提示或提供严格模式？
3. **`@source not "../dev"` 对活样板页的长期影响**
   - `tokens.css` 排除 `web/src/dev` 确保了生产 CSS 体积零增长，但导致 `Gallery.tsx` 只能用内联 `<style>` 的 `.gallery-*` 类布局，不能在 `Gallery.tsx` 自身直接使用新 Tailwind 工具类。是否合理，或有无更优雅的 dev-only 方案？
4. **`review-runner.mjs` 的 DI 颗粒度与测试覆盖**
   - `createReviewRunner` 传入 21 个依赖（3 组），且与 `rooms.mjs` 共享 4 个可变 `task` 字段——作为第一步零行为变更拆分是否稳妥？后续继续拆 `rooms.mjs`（工作区/设置、房间 CRUD、审批拦截、调度主干）时，这套 3 组 DI 范式是否会演变成“巨型依赖袋”？
   - `test/control-review-runner.test.mjs` 的分支覆盖率约 58%（返修执行段 `changes.revise/finalize`、`degraded`/`error` 事件、部分守卫分支由端到端 `control-review.test.mjs` 覆盖而未在 DI 单测覆盖），以及 `test 3` 的 `cancelTask` fake 未完全对齐真实 `cancelTask` 行为。
5. **文档与规则可持续性**
   - `ARCHITECTURE.md` 中的基线行数表与 `tools/arch-baseline.json` 目前双份手工维护，是否应删除文档里的静态数字表改为只引用 JSON？
   - 现有 `test/control-adapters.test.mjs` 中偶现超时的 3 条旧 fixture 用例（与本轮无关）后续是否需要单独排查，以便 `npm test` 全量跑通无阻碍。
