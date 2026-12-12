# AgentWorkbench 工作台

在仓库根目录运行 `node server.mjs`，打开 `http://127.0.0.1:4520/`（旧路径 `/workbench` 会 308 重定向到 `/`）。静态产物在 `public/workbench/`，启动服务无需安装前端依赖。

前端源码使用 Vite、React 19、TypeScript。用 `npm --prefix web ci` 安装依赖，`npm --prefix web run build` 构建。在 PowerShell 禁用脚本执行时运行 `npm.cmd`。会话使用 `#/room/<id>`，历史使用 `#/history/<id>`。

## 界面

- [界面规范](../design/DESIGN-WORKBENCH.md) 采用雾蓝深色配色与紧凑布局。正文列最宽 840px，用户可单独调整阅读区字号与颜色。内置模型标志使用透明图形，账号类型显示在名称旁。
- 在仓库根目录运行 `npm --prefix web run gallery`。开发服务器自动打开 `/?gallery=1`，可切换标志底色、尺寸和示例发言人，检查控件与浮层。样板使用模拟数据，生产构建不包含这个入口。
- `@` 菜单跟随光标。用 ↑ / ↓ 选择，Enter 或 Tab 确认，Esc 关闭。发送用 Enter，换行用 Shift + Enter。回复中的转派建议只预填接收人与引用，用户点击发送后才派单。
- 房间内可看见派单、成员状态和回复。历史记录读取现有 `/api/conversations`，按原记录显示发起方、接收方和消息。Markdown 先由 `marked` 解析，再由 DOMPurify 净化，只保留允许的标签和链接协议。
- 顶栏显示 4 个账号中有可用数据的数量。个人订阅优先显示周余量，预算沿用来源周期。缺失、失败或过期显示 `—`，派单独立于额度。工作台复用已存在的公司额度缓存，并读取本机个人/专享快照和本机 Codex 额度。公司通用缓存为空时显示 `—`，工作台不会主动触发旧接口的带认证刷新。

## 控制面配置

`AGENT_DIALOGUE_DATA` 默认指向仓库的 `data/`。首次访问会在其 `control/` 下生成 `projects.json` 和 `adapters.json`，随后保留现有配置。

- `projects.json` 使用 `{ "schema": 1, "projects": [{ "id": "agent-dialogue", "label": "AgentDialogue", "root": "<仓库根目录>" }] }`。默认登记当前服务器所在的仓库。房间仅接受已登记项目，派单前复核真实路径，支持只读讨论及隔离 worktree 写入（含跨模型自动复核与小改动自动合入/一键回退）。
- `adapters.json` 使用 `{ "schema": 1, "members": [...] }`。成员条目有 `id`、`enabled` 和可选 `label`。同一包装器协议可注册新席位，例如 `{ "id": "codex-review", "label": "Codex · me 复核", "enabled": true, "command": "codex-me", "parser": "codex-me", "args": ["-Effort", "high"] }`。`command` 和 `parser` 只能指定已实现的受信包装器，参数按协议校验。流式工具或远端协议需要独立适配器。
- `codex-me` 调用本机 `codex-me.ps1` 所用的只读沙箱。普通服务器可使用此入口。工人进程和跨模型进程只展示状态。现用 `claude-gala.ps1 -ReadOnly` 保留写入和终端工具并绕过审批，M1 将真实入口标为离线。会话标记、续接、超时和取消由本地替身覆盖。
- `claude-me`、broco 和 DeepSeek 支持探测与对话/写入接入，新初始化环境下 `codex-gala` 门禁默认关闭（可在 `data/model-gates.json` 中开启）。Gemini 未安装时显示「未安装」。
- 控制面的本机校验值只存在进程和页面内存中，重启即失效。事件写入房间 `events.jsonl` 后再推送，`Last-Event-ID` 或 `after` 可续读。会话绑定房间、成员和项目。审计记录事件归属、参数占位和结果，提示词正文不进入审计。

## 验证

在根目录运行 `node --test test/*.test.mjs` 和 `node tools/control-smoke.mjs`。控制面冒烟使用临时目录、临时端口和本地适配器替身。
