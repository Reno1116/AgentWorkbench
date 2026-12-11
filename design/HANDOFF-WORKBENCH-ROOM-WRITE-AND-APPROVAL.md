# HANDOFF · Workbench 房间全成员读写/命令能力与网页审批框

> 日期：2026-12-11
> 目的：将本轮重新对齐后的需求、调研结论与已拍板原则完整交接给下一阶段/会话，避免重复踩坑或重造 Agent 运行时。

---

## 1. 交接必填 5 项

1. **代码 commit 哈希**：`17d9c01`（`main` 分支；本轮未修改任何业务代码）。
   - 注意工作区现有未追踪文件：`deliverables/AgentDialogue-workbench.zip`、`deliverables/avatars/`、`design/HANDOFF-ROVER-FILM-V3-STAGE2-DONE-TO-STAGE3A.md`，**严禁触碰或一起提交**。
2. **产物版本与路径**：
   - 交接文档：`design/HANDOFF-WORKBENCH-ROOM-WRITE-AND-APPROVAL.md`（本文件）
   - 本轮调研确认的关键源码位置：
     - `lib/control/adapters/gemini.mjs`（`agy --print` + `TEXT_BOUNDARY` 纯文字锁）
     - `lib/control/adapters/local-readonly.mjs`（`localReadOnly` 统一只读包装器）
     - `lib/control/adapters/claude-gala.mjs`（硬编码 `fixedArgs: ['-ReadOnly']`）
     - `lib/control/adapters/claude-me.mjs`（已写好 `writeBoundary` + `winhands` 映射）
     - `lib/control/adapters/openai-chat.mjs`（纯 HTTP `chat/completions`，显式拦截 `mode === 'write'`）
     - `lib/control/adapters/index.mjs`（`withBrocoWrite`、各成员 `writeTransport` 与 `capabilities`）
     - `lib/control/rooms.mjs`、`lib/control/router.mjs`、`lib/control/changes.mjs`、`web/src/`
3. **已验项（本轮静态代码与 CLI 实查）**：
   - 核实了 Workbench 聊天房间当前“不能顺手读写/改文件”的完整根因：
     1. `web/src` 从未发送 `mode: 'write'`，导致后端已写好的 worktree / `DiffPanel` / `claude-me` 写分支处于“可达但无人触发”状态；
     2. `claude-gala` 硬编码 `-ReadOnly`；`codex-me`/`codex-gala` 平时走 `localReadOnly`；
     3. `gala`/`deepseek`/`glm` 聊天走 `openai-chat.mjs` 纯 HTTP API，无本地工具能力；
     4. `gemini` 走 `agy --print`，无头模式下无法交互授权，故被 `TEXT_BOUNDARY` 锁死为纯文字；本机 `agy.exe` `--help` 确认支持 `acp` 子命令、`--mode`、`--input-format stream-json`、`--output-format stream-json` 等。
   - 停止了此前按“全员自建统一工具桥”编写规格的后台任务，重新对齐了“**优先复用原生 CLI / 默认接 Claude Code CLI**”的新路线。
4. **待验项**：
   - `claude-gala` 按新原则（原生 CLI 优先 + 默认接 Claude Code CLI + `--permission-prompt-tool` 网页审批）输出正式技术方案与可执行规格；
   - `glm` / `deepseek` / `gala` 接入 Claude Code CLI（通过兼容 API 配置）的可用性与模型表现验证；
   - `agy acp`（`session/request_permission`、`session/set_mode`、`session/cancel`）在 Windows 下的真实握手、审批回调与沙箱越界拦截 Spike；
   - 网页端审批总线（SSE `approval` 事件 + `POST /rooms/:id/approvals/:approvalId` + 前端审批卡 + `auto`/`全部批准` 模式切换）实现、全量单测与浏览器端到端实测。
5. **宿主机实测负责人**：总控（Antigravity / 桌面端）+ 人工验收（用户）。

---

## 2. 已对齐的核心需求与硬原则

1. **全房间具备实战读写与命令能力**：
   - 房间内的核心成员（不只是 Gemini，也包括 `claude-gala`、`claude-me`、`codex-me`、`deepseek`、`glm` 等）在日常聊天中，都能**读取本地文件、修改/写入文件、执行终端命令**，修小 bug 时能直接顺手完成，不再被锁成纯文字或只读。
2. **核心接入原则（不重造 Agent 运行时）**：
   - **有原生 CLI 就用原生 CLI**（如 `claude-gala`/`claude-me` 用 Claude Code CLI，`codex-me` 用 Codex CLI，`gemini` 评估 `agy acp`）；
   - **没有原生 CLI 就看是否支持接入 Claude Code CLI，默认接 Claude Code CLI**（例如 `glm` 等支持 Anthropic/兼容接口的模型，直接套进 Claude Code CLI 发挥完整工具与代码能力，避免在 Node 里自己从零重写一套 Agent 工具循环）。
   - **个人版 Gemini / `agy` 红线**：`gemini` / `agy` 严禁进入 `broco`、NightShift 或任何无人值守循环。
3. **网页端交互确认框与审批模式**：
   - 需要人工确认的工具调用/写入/命令执行，统一通过原生 CLI 的权限回调（如 Claude Code CLI 的 `--permission-prompt-tool` 本地 MCP 服务，或 ACP 的 `session/request_permission`）接入工作台控制面，并在**网页端弹出交互确认框**（显示目标路径/完整命令原文、风险等级、`允许 / 拒绝`，支持断线刷新恢复，超时自动拒绝）。
   - 网页端提供两种可选模式：**`auto`**（按安全规则放行/弹窗）与 **`全部批准`**（全自动批准工具调用，但仍受硬安全底线约束）。
4. **隔离落盘与顺手体验**：
   - 房间提供**允许成员修改的开关**（开启后普通聊天中成员判断需要修就能顺手改，无需手动切写模式），保留单写者串行锁。
   - 改文件一律先落在独立的 **Git worktree** 中（不盲改主工作区），配合 `changes.mjs` 的 `autoGate` 实现小改动自动合入主工作区并支持一键回退，大改动出 diff 卡片人工确认。
5. **安全底线与本机环境**：
   - 严禁访问/修改 `.git/`、`.env*`、凭据/Token/Key 文件与目录，严禁递归调起其他模型或 `broco/auto-run`。
   - **已获用户确认**：允许按需微调本机 `~/.local/bin/` 下的 CLI 包装器脚本（如 `claude-gala.ps1` 增加写模式入口）。

---

## 3. 下一步建议动作

1. 新起 **阶段 2（白纸定方案）**：以本 Handoff 为输入，请 `claude-gala -ReadOnly`（并视需要请 `codex-me` 只读把关）基于“**原生 CLI 优先 + 默认接 Claude Code CLI + 网页权限回调**”的新原则输出正式技术方案；
2. 同步安排一个 30 分钟最小 Spike 验证两件事：① `agy acp` 在 Windows 下的权限拦截与沙箱；② `glm` 套 Claude Code CLI + `--permission-prompt-tool` 回调；
3. 方案拍板后拆单交 Codex 实施并跑全量单测 + 浏览器实测。
