# 给 Linux 端 Claude：接入个人订阅额度

以下决策已确认，不要再追问，直接执行可独立完成的部分。用户要求在 Windows 的「协作对话」窗口显示个人 Claude 的订阅额度，并选择由 Linux 端 Claude 接入导出脚本。

## 已完成与目标

- Windows 应用：`D:\UGit\AgentDialogue`，本机窗口 `http://127.0.0.1:4520`
- 窗口已经读取 `D:\UGit\AgentDialogue\data\personal-quota.json`，每分钟更新。不存在时显示「待接入」，10 分钟未更新显示「已过期」，超过重置时间不猜测已恢复比例
- 导出脚本：`D:\UGit\AgentDialogue\integrations\Export-PersonalQuota.py`，请复制到 Linux 用户工具目录
- 当前 `id_ed25519_claude_me` SSH key 受 `claude-gate` 限制，只接受模型任务 JSON。Windows 已实测普通 shell 命令被 gate 拒绝。不要放开这个 key 的命令权限或改变现有任务调用协议

## 优先实现：官方 statusLine 导出

官方资料：https://code.claude.com/docs/en/statusline#rate-limit-usage

`rate_limits.five_hour.used_percentage`、`rate_limits.seven_day.used_percentage` 是订阅已用百分比；`resets_at` 是 Unix 秒。它们可能独立缺失，通常在会话首次收到 API 回复后才出现。`context_window` 是当前对话容量，`cost` 是费用估算，都不能当作账户额度。`spend_limit` 是另一类网关额度，也不能填个人订阅。

1. 核实本机 Claude 版本与个人订阅登录；不要输出凭据文件、令牌、账号邮箱或真实对话内容
2. 读取现有 statusLine 配置，先备份。把**原 command 字符串不作修改**保存到本机只读配置文件（例如 `~/.config/agent-dialogue/original-statusline.txt`，权限 600）。不要用 `claude -p /usage` 或生成请求测试额度
3. 配置组合命令：`python3 /实际路径/Export-PersonalQuota.py --original-command-file /实际路径/original-statusline.txt`。脚本先做白名单导出，再把原始 stdin 原封不动交给原命令，保留原命令 stdout/stderr 与退出码，不把完整 stdin 落盘。若原来没有 statusLine，就不传 original-command-file；此时只导出、stdout 为空。核对原命令所需 shell 及当前目录，并在 Linux 上实际验证原状态栏行为不变
4. 如当前 headless claude-me 不触发 statusLine，明确报告这一限制。不要伪造实时数据；可从正常交互会话的 statusLine 导出，并标明仅在使用后刷新
5. 使用已有可信文件共享/传输方式，将**这一份已净化 JSON**同步到上述 Windows 目标文件。采用临时文件写完后原子替换。不要另开公网接口，不传递凭据或整份 statusLine 输入
6. 如果没有现有同步通道，准备好 Linux 导出后报告所缺的连接信息。不要把「Linux 文件生成」当作「Windows 接入完成」

## 数据契约

```json
{
  "schema": "agent-dialogue.personal-quota.v1",
  "updatedAt": "真实观测时间，UTC ISO 格式",
  "windows": [
    {"minutes": 300, "usedPercent": 0, "resetsAt": "真实重置时间或 null"},
    {"minutes": 10080, "usedPercent": 0, "resetsAt": "真实重置时间或 null"}
  ]
}
```

这里的 0 只是格式占位，不能当作真实数据发布。未提供的时间窗应省略。只有实际观测到新订阅数据才更新 `updatedAt`；复制旧文件时不能修改时间戳。statusLine 也可能重复发送缓存值，因此脚本对完全相同的额度内容保留旧时间，避免把界面刷新当成账户查询。长时间数值不变时会保守地标为过期。额外充值余额本期没有已验证来源，保持未提供。

## 验收与回复

- 用人工测试输入核对 0%、100%、缺失、非法范围、网关数据不会被当成个人订阅，测试结果不得复制到正式 Windows 数据文件
- 运行包内 `python3 -m unittest discover -s test -p test_personal_quota.py`，覆盖原命令 stdin/stdout/stderr/退出码保留、重复缓存不刷新时间
- 在一次正常使用后，确认 Linux 产出的是真实百分比与重置时间
- 确认 Windows `/api/quotas` 的 `claude-me` 卡片变为有效，数值与个人账户 `/usage` 一致；并确认复制旧文件不会变成新观测时间
- 报告改动文件、原配置备份、真实源更新时间、同步方式、Windows 端验收结果与尚未完成事项

仅可改动额度导出与同步配置；不改模型路由、订阅、消费预算、现有任务协议或其他项目。不要调用其他模型来回转交结果。
