# AgentWorkbench（多模型协作工作台）

本地多模型协作工作台，服务默认监听 `http://127.0.0.1:4520`（双击 **打开协作对话.cmd** 或执行 `node server.mjs` 启动，仅允许本机回环地址访问，不支持直接暴露给局域网多人共用）。

## 房间权限

桌面端新建房间预选「完整权限」，在创建按钮上确认所选档位。已有房间按原设置恢复。旧客户端省略权限字段时继续使用自动批准。点击输入框旁的权限名称可以换档、查看成员能力和管理授权目录。

| 档位 | 实际效果 |
| --- | --- |
| 只读模式 | 可阅读项目、查询环境、讨论方案，不能写文件或运行构建测试 |
| 自动批准 | 在隔离工作树允许普通编辑、常规测试和构建，安装依赖、删除、提交等操作按请求确认 |
| 完整权限 | 直接在项目主目录读写、运行命令、测试和本地提交。多个成员和房间共享文件、缓存和 Git 暂存区，可能互相覆盖 |

- 发送前选「仅本条只读」可让本轮及其转派跳过写入工作树，下一条恢复原档位。消息用词不切换权限。互相讨论中的策划对话、并行侧聊和最终汇报保持只读。
- 自动批准的可写回合会提前准备独立工作树，空改动自动清理。工作树内本地提交仍按原始基线收集补丁，合入不会在主分支自动创建提交。
- 完整权限的普通写入立即生效，不生成候选补丁，不经过自动审核、自动合入或面板回退。取消或失败不会撤销已写入内容。需要这些功能时选择自动批准。已有补丁仍可处理，工作台发布命令仍只处理已合入的候选。
- 完整权限写入时，Codex 使用完全访问且不请求原生审批，Antigravity 不启用工作台传入的沙箱。凭据、跨房间访问和发布等限制仍写入指令，只有回传工作台的工具请求才受策略拦截，不能保证进程级隔离。仅在可信项目中使用。
- 完整权限可以额外授权具体目录。外部目录的改动直接生效，不进入工作树补丁，也不能通过改动面板回退。撤销授权只影响后续请求。各渠道原生沙箱仍可能另有限制。
- 设置中可按渠道管理安装检查、模型目录、真实连通性检测、自动调用和接力。自动接力同时要求房间和渠道允许。独立连通性检测默认关闭，启用后手动测试会发出一条无历史的真实请求，可能消耗额度。查询本机命令是否存在不会启动模型。
- 公司 Codex 和 ccs-gala/ 默认暂停。使用已获授权的渠道请通过工作台点名或接力，禁止在终端递归启动代理。

## 从房间发布已合入改动

点击「合入」只更新主工作区。Git 项目关闭互相讨论后，点名一位可写成员单独发送指令。自动批准按步骤询问，完整权限只对本条指令明确授权且目标一致的步骤免重复确认。引用、插话、其他成员发言不提供发布授权。

| 指令 | 完整权限下的行为 |
| --- | --- |
| `@codex-me 推送已合入改动` | 在独立工作树整理本房间已合入的补丁并推送开发分支 |
| `@codex-me 创建 PR` | 需要推送时先请求确认，创建目标为 main 的草稿 PR。相同验收版本返回已有链接 |
| `@codex-me 推送并创建 PR` | 推送开发分支并创建草稿 PR，不合并 |
| `@codex-me 合并 PR 到 main` | 核对本房间已创建的 PR、分支和提交，将草稿转正式并合并 |
| `@codex-me 创建 PR 并合并` | 如需推送先确认，再创建正式 PR 和合并。直接推送到 main 始终不可用 |

每次审批只对当前操作有效。拒绝、超时或取消会停止后续步骤，保留本地分支和已经完成的远程操作。发布不切换主工作区分支，不暂存主目录中的其他修改。合入过的文件又被改动、补丁冲突或远端 main 与本地基线不一致时会停止发布。当前支持 GitHub 的 origin 仓库，创建和合并 PR 需要本机 GitHub CLI 可用。

## 团队协作与 PR 规范

开发前从 [项目规则](AGENTS.md) 进入，按 [开发与验收规范](design/DEVELOPMENT.md) 查找模块归属和验证命令。前端样板可在安装好前端依赖后运行 `npm --prefix web run gallery` 查看。

- **`main` 分支受保护，禁止直接 push**：所有功能、修复和文档改动请从 `main` 拉取新分支（如 `feat/<模块>`、`fix/<问题>`），完成后提交 Pull Request 等待审核合入。
- **提交信息（Commit）规范**：统一使用 `<改动类型>(<可选范围>): <改动内容>` 格式，方便从提交历史一眼看清改动类型与具体内容：
  - **改动类型**：
    - `feat`：新增功能（如 `feat(ui): 新增导出记录按钮`）
    - `fix`：修复问题（如 `fix(start): 启动时自动重启旧服务`）
    - `docs`：文档更新（如 `docs: 补充团队提交规范`）
    - `refactor`：代码重构（不改变外部功能）
    - `test`：补充或调整测试
    - `chore`：构建、脚本、依赖或杂项维护
  - **改动内容**：用一句话写清改了什么或解决了什么（中英文均可），禁止只写“更新”“修改”“fix”等模糊描述。
- **提交前必须自检**：
  1. 后端/控制面改动：执行 `npm test`，确保全量测试通过。
  2. 前端 `web/` 改动：执行 `npm run build:web` 重新生成 `public/workbench/` 产物后再提交。
  3. **严禁提交本地数据与密钥**：`data/`、`node_modules/`、`web/node_modules/` 已在 `.gitignore` 中忽略，请勿强制 `git add -f`。
- **版本号升级规范（SemVer `0.x.y`）**：
  - 根目录 `package.json` 为唯一版本源（服务端 `/api/health` 与协议握手自动读取该值）。
  - **补丁位 `+1`（`0.1.2 → 0.1.3`）**：修 bug、调样式、换图标/文案、脚本或小优化（`fix` / `style` / `chore`）。
  - **功能位 `+1`（`0.1.2 → 0.2.0`）**：上线一组完整新功能或大里程碑（如主题系统、工作区管理、新模型接入），不必每个小 `feat` 都升。
  - **主版本 `1.0.0`**：核心交互与数据格式稳定、不再频繁破坏性调整时进入 `1.0.0`。
  - **一键升版命令**：
    ```powershell
    npm run bump -- patch      # 0.1.2 -> 0.1.3（也支持 minor / major / 指定 0.2.1，可加 --dry-run 预览）
    ```
    脚本会自动同步 `package.json`、`web/package.json`、`web/package-lock.json` 以及图标/manifest 的 `?v=` 防缓存参数；升版后按提示提交并打 `git tag vX.Y.Z` 推送即可。

## 新同事上手指南

### 1. 运行环境要求
- **Node.js ≥ 24**（使用内置 `node:sqlite` 与原生 ES Module，后端无第三方 npm 运行时依赖）。
- **Git**（用于写入模式下创建隔离 worktree、生成差异补丁与自动合入/回退）。
- **前端构建**（仅修改 `web/` 时需要）：仓库已附带编译好的静态产物 `public/workbench/`，直接启动无需构建；如需重新构建请执行 `npm --prefix web ci && npm --prefix web run build`。

### 2. 一键环境体检与安装（新同事首次使用）
双击 **安装环境.cmd**（或运行 `powershell -NoProfile -ExecutionPolicy Bypass -File Setup.ps1`）：
- 自动检测并尝试安装 **Node.js ≥ 24**、**Git**、**`@yanauto/broco`** 及 **Claude/Codex CLI**。
- 检查 x64 Windows 桌面版所需的 **.NET SDK 10 或更高版本、.NET 10 桌面运行时、WebView2 运行时**。缺失时通过 WinGet 尝试安装并复查。未通过时按体检报告中的包名手动安装。`-CheckOnly` 或 `-SkipWinget` 均跳过这些安装。
- 自动将通用只读/公司包装器模板（`integrations/wrappers/claude-gala.ps1`、`codex-gala.ps1`）安装到 `~/.local/bin/`（不覆盖已有文件）。
- 提示输入一次您的 **Gala AI Key**（掩码输入，不回显）：自动合并配置 `~/.claude/settings.json` 与 `~/.codex/config.toml`（保留原有设置），让 `claude-gala` 与 `codex-gala` 直接连上公司内网网关；也可回车跳过。
- 若未检测到可用本地 CLI，自动将首次默认房间成员设为纯 API 成员（`deepseek` / `glm` / `gala`），避免首次打开满屏离线。

- 自动安装并检查 **art-cli >= 0.3.3**（Galax 多模态工具），可加 `-SkipGalax` 跳过
  - 下载需连接公司内网；自定义源可用 `-ArtCliUrl <地址>`
  - 通过公司配置助手完成邮箱登录，写入 `GALA_UID` / `GALA_MCP_TOKEN`，然后重启工作台
  - 安装器仅检查凭据是否存在，绝不显示凭据值；缺失或内网不可达仅提示警告
  - 默认执行 `art-cli quota --json --no-input` 验证鉴权；`-SkipProbe` 可跳过联网与偏好检查
  - 首次偏好未初始化时，按提示运行 `art-cli preferences edit --defaults --confirm`
  - `-CheckOnly` 只检查；隔离测试配合 `-BinDir`、`-DataRoot`、`-SkipPrompt -SkipWinget -NoEnvPersist -SkipProbe`

### 3. 快速启动

Windows 首次使用或从网页版切换时，先双击 **安装环境.cmd**，确认桌面依赖通过，再双击 **打开协作对话.cmd**。每次双击此 CMD 都会将当前 main 快进到 origin/main，等待当前目录、当前端口的桌面实例安全退出，重建桌面程序和工作台。页面与服务验证通过后自动打开，窗口标题显示本次 main 提交号。需要能访问 Git 远端、NuGet 与 npm。即使没有新提交，也会重建。

分支不符、本地跟踪文件有改动或源码目录有额外文件时，脚本会停下提示。先保存草稿并等待运行中的任务结束。首次接管旧脚本服务时按提示确认。更新失败请查看命令窗口或服务详情，恢复旧版不代表更新成功。只想打开已安装版本时双击 **AgentWorkbench** 桌面快捷方式。托盘图标可能在任务栏右下角的 **∧** 中。仅运行 `node server.mjs` 不会出现托盘图标。

通过桌面快捷方式打开后，工作台会在启动约 5 秒后检查当前分支跟踪的远端分支。点击「设置 → 工作台更新」或右键托盘可手动检查。红点表示远端有新提交或上次构建需要重试。仅当本地没有改动且只落后于远端时，点击「立即更新」才会快进并重建工作台。新旧版本号可以相同。普通浏览器不显示桌面更新操作。上面的 CMD 仍是单独的 main 同步入口。

关闭窗口仅收起到托盘，双击托盘恢复。更新源码后右键选择“重新构建并重启”。“仅重启服务”沿用当前构建。需要结束服务时选择“彻底退出”。首次接管旧脚本服务需先保存草稿并确认任务已结束。

桌面程序使用独立版本目录，更新不会覆盖仓库内的静态页面。服务详情和日志可从托盘查看。更新桌面程序本身前先彻底退出，再执行 `powershell -NoProfile -ExecutionPolicy Bypass -File .\Start.ps1 -InstallOnly`。详见[桌面运行说明](design/DESKTOP-LAUNCHER.md)。

需要单独调试网页服务时，先彻底退出桌面程序，然后执行

```powershell
node server.mjs
```
启动后浏览器打开 <http://127.0.0.1:4520> 即可进入 Workbench。

首次启动时会自动在 `data/`（可通过 `AGENT_DIALOGUE_DATA` 覆盖）下初始化：
- `model-gates.json`：模型门禁开关（默认开启 `codex`、`codex-gala`、`claude-gala`、`claude-me`、`deepseek`）。
- `control/projects.json`：默认登记当前仓库目录，可在网页右上角「设置」中新增或管理项目。
- `control/adapters.json`、`control/settings.json`：成员与默认房间配置。

### 4. 成员接入方式（API 成员 vs 本机 CLI 成员）
- **API 类成员（推荐新同事优先使用，跨平台开箱即用）**：DeepSeek、GLM、Gala 网关等，直接在工作台「设置 → 模型与凭据」中填入对应 API Key / Base URL 即可使用。
- **本机 CLI 成员**：`claude-gala`、`claude-me`、`codex-gala`、`codex-me` 默认探测本机 `~/.local/bin/<id>.ps1`（Windows PowerShell 包装器）；代码写入与跨模型复核通道依赖本机安装并运行 `@yanauto/broco`。未安装对应 CLI 或 `broco` 时，相关成员会显示为「离线 / 未安装」，不影响 API 成员正常对话。

### 5. 常用环境变量
- `AGENT_DIALOGUE_PORT`：服务端口，默认 `4520`。
- `AGENT_DIALOGUE_DATA`：运行数据目录，默认仓库下的 `data/`。
- `AGENT_DIALOGUE_WORKTREE_ROOT`：写入模式隔离 worktree 根目录，默认位于当前仓库上级目录的 `.worktrees`。
- `BROCO_HOME`：自定义 `.broco` 数据目录，默认读取当前用户主目录下的 `.broco`。
- `NIGHTSHIFT_RUNS_DIR`：可选的外部调度运行状态目录。

## 额度与余额

打开「成员/额度 → 账号额度」，可单独刷新或全部刷新。面板可见时每分钟检查一次，个人 Claude、DeepSeek 和公司专享门户每 5 分钟刷新，其他来源每分钟刷新。相同账号的并发请求合并，手动刷新最短间隔 10 秒。超过 10 分钟或已过重置时间的数值仅作历史记录。关闭面板后停止定时请求。

- 个人 Codex 使用本机 broco 的原生订阅数据，保留其原始采样时间。公司通用读取现有公司预算，剩余不超过 50 时提示。DeepSeek 显示官方余额。
- 公司专享使用[可选 Edge / Chrome 扩展](integrations/portal-quota/README.md)，需在同一个浏览器配置中登录公司门户并打开本机 4520 工作台。每次取数短暂打开后台门户页，核对通用额度一致后显示专享值。通用额度只能用于一致性检查，无法证明两个账号身份相同。登录失效后，本页暂停自动查询，重新登录后点单项刷新。未安装扩展时仅使用旧的本机专享快照。门户数据只用于当前浏览器面板，服务端 API 不包含这次浏览器采样。

个人 Claude 的查询方式由本机数据目录下的 `claude-quota.json` 选择。使用可信的本机配置，勿把真实主机信息加入仓库。切换账号或来源后重启工作台并刷新页面，避免继续使用缓存。查询失败不会改查另一个环境。

| 运行环境 | 文件内容 | 行为 |
| --- | --- | --- |
| 远程 Linux，已有 Safe Code | `{"mode":"remote","host":"my-claude"}` | host 填本机已验证的 SSH 别名，指向运行 Claude 的同一用户。只运行固定命令 `python3 -I /opt/safe-code/desktop-api/claude_usage.py`，不接受自定义命令。需已有非交互连接和可信主机记录，不能用只接收模型任务的受限入口 |
| 本机 Claude Code | `{"mode":"local"}` | 通过本机 Claude 的 statusLine 调用 `python3 /绝对路径/integrations/Export-PersonalQuota.py`，保留已配置的状态栏命令。刷新时读取当前用户 `~/.cache/agent-dialogue/personal-quota.json`，没有新的会话用量时不会产生新采样 |
| 本机 Linux 已有 Safe Code | `{"mode":"local","provider":"safe-code"}` | 直接调用本机同路径脚本，无 SSH |
| 兼容已有导出 | 不创建配置文件 | 仅读取数据目录的 `personal-quota.json` |

远程额度查询最多等待 24 秒，不调用模型问答。上游未提供重置时间时面板不显示重置时间。删除本机查询配置可恢复旧快照模式，禁用浏览器扩展后刷新页面可停用专享门户查询。

## 启动与验证

```powershell
node server.mjs
node --test test/*.test.mjs
node tools/control-smoke.mjs
powershell -NoProfile -ExecutionPolicy Bypass -File integrations/Test-DialogueLog.ps1
```

### 6. 检测 `claude-gala` / `codex-gala` 联通失败
如果网页提示 `claude-gala` 联通或运行失败，可在终端执行以下任一命令查看真实原因：
```powershell
# 1) 直接实测 claude-gala CLI（会打印网关/认证/模型具体报错）
powershell -NoProfile -ExecutionPolicy Bypass -File "$env:USERPROFILE\.local\bin\claude-gala.ps1" -Dir . -ReadOnly "仅回复OK"

# 2) 查看最近调用日志
Get-Content "$env:USERPROFILE\.local\state\claude-gala\calls.log" -Tail 20
```

## 接入与撤销

`integrations/Install.ps1` 先校验并备份本地 Claude/broco 入口，再以原子替换补上调用记录点（原件和哈希位于 `data/integration-backups/<时间>/installation.json`）。包升级若覆盖入口需重新接入；撤销时可依据备份清单恢复原始脚本。
