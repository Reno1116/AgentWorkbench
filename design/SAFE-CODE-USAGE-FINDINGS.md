# Safe Code 的 Claude 订阅用量来源

核查日期：2026-12-02。依据本机运行程序 D:\Safe Code\SafeCode.exe、安装版 Web 资源，以及只读提取的 SafeCode.Core.dll 内置 Python 脚本。内置网关版本为 rev68，与用户截图一致。

## 已核实的取数链路

1. 网关页面通过 native RPC 发出 safeCodeApi.manage / refresh_subscription；进入页面首次读取后自动查询一次，也可点击 Claude 用量旁的刷新按钮
2. 远端 agent 以网关工作用户运行 claude_usage.py，使用该 Linux 用户已经登录的 Claude Code 订阅
3. 脚本先执行 ~/.local/bin/claude auth status --json，确认订阅登录；随后在临时空目录、伪终端中启动 Claude Code，关闭工具与 MCP 等扩展
4. 等待 Claude Code 识别内置 /usage 菜单后才发送回车，解析 Current session / Current week 的 used、remaining 或 left 百分比；没有发送模型问答提示词
5. 返回 state、windows.five_hour.used、windows.seven_day.used 与 sampled_at；前端以 100 − used 显示剩余比例。脚本默认查询时限 12 秒，退出后清理临时进程和目录

截图中的剩余 58% / 68% 对应已用 42% / 32%。这是网关工作账号的订阅用量，与该网关 Key 的请求计数、Token 统计和美元费用估算分开。

## 已有可复用文件

Linux 网关组件目录（由安装版 agent 的常量确认）：

- /opt/safe-code/desktop-api/claude_usage.py
- 成功采样的快照：~/.local/state/safe-code-desktop-api/subscription-snapshot.json（~ 是网关工作用户的 home）

首次进入窗口自动取一次；页面的 2 秒普通轮询不等于每 2 秒重新运行 /usage。旧快照可能过期，读取时必须检查 sampled_at，不能以文件复制时间当作新的采样时间。

这版解析器只提取两个总体时间窗的百分比，没有提取重置时间、分模型限额或额外充值余额。缺失项仍应保持未提供。它读取的是 Safe Code 网关所用订阅；接入 Claude·个人前应核对与 claude-me 是同一 Linux 用户、同一订阅账号。

## 对 AgentDialogue 的意义

Linux 端可以优先复用 Safe Code 的现有查询脚本或净化快照，转换成 personal-quota.json 契约并同步 Windows；不必只依赖 statusLine 的被动更新。调用前仍需在 Linux 实机确认现有脚本版本、账号与执行结果。若用快照，则必须保留原采样时间。此次没有在 Linux 发起新的额度查询，也没有将其标为已接入。

## 源码证据

- 已安装页面：D:\Safe Code\Web\web\gateway.js（refresh_subscription 与首次查询）、gateway-status.js（100 − used）
- 安装版提取脚本：evidence/safe-code-usage/claude_usage.installed.py，关键函数 read_subscription、query_usage、usage_windows
- 安装版远端调度：evidence/safe-code-usage/agent.installed.py，refresh_subscription 分支
- 安装版网关缓存：evidence/safe-code-usage/server.installed.py，subscription_path、subscription_snapshot、remember_subscription
- 用量脚本与已有源码副本完全相同，SHA256：04620C017D7411EA68E0D5388D5A2B1E540DB51AA1B5139539178BA9885601BB
- 对应源码副本：C:\Users\WIN10\Desktop\Claude-VPS工具包\safe-code-review\tools\desktop-api\claude_usage.py（git 5e97d51）；安装版其他文件与该旧源码不全相同，因此本次以安装版内置脚本为准
- Claude 官方命令说明：https://code.claude.com/docs/en/commands （/usage 显示会话费用、套餐用量限制及活动统计）
