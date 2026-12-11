# claude-gala — 调用工作机本地的 Claude Code（公司 API），在当前项目目录里读写文件。
# 默认的 Claude 调用方式；只有用户明确要求个人账号时才改用 claude-me。
#
# 用法：
#   claude-gala "任务描述"                 在当前目录（项目根）里执行
#   claude-gala -f task.txt                从文件读任务（任务长、含引号时推荐）
#   claude-gala -Resume <会话ID> "继续…"   接着上一次的会话追问
#   claude-gala -Dir D:\项目\xxx "…"       指定项目目录
#   claude-gala -Model sonnet "…"          指定模型
#   claude-gala -Effort high "…"           指定思考档位（默认 medium）
#   claude-gala -ReadOnly "…"              会诊模式（默认仅 Read/Glob/Grep，禁 Bash 防卡死）
#   claude-gala -ReadOnly -AllowBash "…"   会诊模式并显式放行只读 Bash 探查
[CmdletBinding(PositionalBinding = $false)]
param(
    [Alias('f')][string]$File,
    [string]$Resume,
    [string]$Model,
    [string]$Effort = 'medium',
    [string]$Dir,
    [switch]$ReadOnly,
    [switch]$AllowBash,
    [int]$Timeout = 480,
    [Parameter(ValueFromRemainingArguments = $true)][string[]]$Words
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8

if ($File) { $prompt = [IO.File]::ReadAllText((Resolve-Path -LiteralPath $File), [Text.Encoding]::UTF8) }
else { $prompt = ($Words -join ' ') }
if (-not $prompt.Trim()) { [Console]::Error.WriteLine('claude-gala: 任务为空。用法: claude-gala "任务"  或  claude-gala -f task.txt'); exit 2 }
if (-not $Dir) { $Dir = (Get-Location).ProviderPath }
$Dir = [IO.Path]::GetFullPath($Dir)
$low = $Dir.ToLower().TrimEnd('\')
if ($low -match '^[a-z]:$' -or $low -match '^c:\\(windows|program files|programdata)' -or $low -match '^c:\\users(\\[^\\]+)?$') {
    [Console]::Error.WriteLine("claude-gala: 拒绝把 $Dir 作为项目目录（范围太大或是系统目录），请在具体项目目录里调用"); exit 2
}
if ($env:AGENT_CROSS_CALL -eq '1' -or $env:BROCO_IN_WORKER -eq '1') {
    [Console]::Error.WriteLine('claude-gala: 拒绝嵌套调用（当前处于 AGENT_CROSS_CALL/BROCO_IN_WORKER=1 上下文）'); exit 2
}

$roToolNote = if ($AllowBash) {
    '你当前处于只读会诊模式（已放行 Read/Glob/Grep/Bash）：仅可运行必要的轻量只读探查命令，禁止反复试跑外部 CLI 或长耗时脚本，严禁修改业务文件或 git commit/push。'
} else {
    '你当前处于严格只读会诊模式（仅开放 Read/Glob/Grep，已禁用 Bash/Edit/Write）：请直接定向读取关键文件或图片后尽快收敛给出结论，不要反复大范围扫描，严禁修改文件。'
}
$system = if ($ReadOnly) {
@"
你现在作为 "claude-gala"（公司 API 的 Claude）被总控代理（Antigravity / Codex 之一）调用，代表用户向你发起方案会诊或只读核查。
项目目录：$Dir
- $roToolNote
- 你拥有方案主导权与推翻权：若发现调用方提到的旧代码、旧底座或前提不合理，请直接提出推翻，并从零给出更优的实现路线与最小验证样件。
- 你处于被调用的顾问身份，严禁再调用其他模型、broco 或 auto-run。
- 若关键需求或约束仍不明确，请在回答里直接列出需要向用户确认的取舍。
完成后用简短中文回复。
"@
} else {
@"
你现在作为 "claude-gala"（公司 API 的 Claude）被总控代理（Antigravity / Codex 之一）调用，调用方不是用户本人。
项目目录：$Dir
- 你拥有完整本地能力（Read/Edit/Write/Glob/Grep/Bash）：可在该项目目录内读写授权文件并运行必要的验证命令；严禁私自 git commit/push。
- 你处于被调用的工人身份，严禁再调用其他模型、broco 或 auto-run。
- 改文件前先读原文；局部修改优先用 Edit；保持原文件的编码和换行符。
- 任务描述不清或有风险时，不要猜测着大改，先在回答里说明需要调用方补充什么。
完成后用简短中文回复：改了哪些文件、每处改了什么、执行了什么验证及实际输出、调用方还需关注什么。
"@
}
$tools = if ($ReadOnly) {
    if ($AllowBash) { 'Read,Glob,Grep,Bash' } else { 'Read,Glob,Grep' }
} else {
    'Read,Edit,Write,Glob,Grep,Bash'
}

function Q([string]$a) {
    $r = '"'; $bs = 0
    foreach ($c in $a.ToCharArray()) {
        if ($c -eq '\') { $bs++; continue }
        if ($c -eq '"') { $r += ('\' * ($bs * 2 + 1)) + '"'; $bs = 0; continue }
        $r += ('\' * $bs) + $c; $bs = 0
    }
    return $r + ('\' * ($bs * 2)) + '"'
}

$id = [guid]::NewGuid().ToString('N').Substring(0, 8)
$tmp = Join-Path $env:TEMP "claude-gala-$id"
$inF = "$tmp.in"; $outF = "$tmp.out"; $errF = "$tmp.err"; $sysF = "$tmp.sys"
$utf8 = New-Object Text.UTF8Encoding $false
[IO.File]::WriteAllText($inF, $prompt, $utf8)
[IO.File]::WriteAllText($sysF, $system, $utf8)
$logDir = Join-Path $env:USERPROFILE '.local\state\claude-gala'
New-Item -ItemType Directory -Force $logDir | Out-Null
$start = Get-Date
$prevCrossCall = $env:AGENT_CROSS_CALL
$env:AGENT_CROSS_CALL = '1'
try {
    $claudeCmd = Get-Command claude.cmd -ErrorAction SilentlyContinue
    $claude = if ($claudeCmd) { $claudeCmd.Source } else { Join-Path $env:APPDATA 'npm\claude.cmd' }
    if (-not (Test-Path -LiteralPath $claude)) { throw "未找到 claude CLI（$claude），请先安装 @anthropic-ai/claude-code" }
    $claudeExe = Join-Path (Split-Path -Parent $claude) 'node_modules\@anthropic-ai\claude-code\bin\claude.exe'
    if (-not $env:CLAUDE_CODE_GIT_BASH_PATH -and -not (Test-Path -LiteralPath 'C:\Program Files\Git\bin\bash.exe')) {
        $gitCmd = Get-Command git.exe -ErrorAction SilentlyContinue
        if ($gitCmd) {
            $gitRoot = Split-Path -Parent (Split-Path -Parent $gitCmd.Source)
            $bashExe = Join-Path $gitRoot 'bin\bash.exe'
            if (Test-Path -LiteralPath $bashExe) { $env:CLAUDE_CODE_GIT_BASH_PATH = $bashExe }
        }
    }
    $a = "-p --output-format json --tools $tools --strict-mcp-config --permission-mode bypassPermissions --append-system-prompt-file " + (Q $sysF)
    if ($Effort) { $a += ' --effort ' + (Q $Effort) }
    if ($Model) { $a += ' --model ' + (Q $Model) }
    if ($Resume) { $a += ' --resume ' + (Q $Resume) }
    if (Test-Path -LiteralPath $claudeExe) {
        $p = Start-Process -FilePath $claudeExe -ArgumentList $a -WorkingDirectory $Dir -NoNewWindow -PassThru `
            -RedirectStandardInput $inF -RedirectStandardOutput $outF -RedirectStandardError $errF
    } else {
        $p = Start-Process -FilePath 'cmd.exe' -ArgumentList ('/d /s /c "' + (Q $claude) + ' ' + $a + '"') -WorkingDirectory $Dir -NoNewWindow -PassThru `
            -RedirectStandardInput $inF -RedirectStandardOutput $outF -RedirectStandardError $errF
    }
    $null = $p.Handle
    if (-not $p.WaitForExit($Timeout * 1000)) {
        & taskkill.exe /T /F /PID $p.Id 2>$null | Out-Null
        [Console]::Error.WriteLine("claude-gala: 超时（$Timeout 秒），已终止；已做的修改保留"); exit 4
    }
    $raw = if (Test-Path $outF) { [IO.File]::ReadAllText($outF, [Text.Encoding]::UTF8) } else { '' }
    $j = $null; try { $j = $raw | ConvertFrom-Json } catch {}
    $secs = [int]((Get-Date) - $start).TotalSeconds
    $short = ($prompt -replace '\s+', ' '); if ($short.Length -gt 80) { $short = $short.Substring(0, 80) }
    if (-not $j) {
        $err = if (Test-Path $errF) { [IO.File]::ReadAllText($errF, [Text.Encoding]::UTF8) } else { '' }
        Add-Content -LiteralPath (Join-Path $logDir 'calls.log') -Encoding UTF8 -Value "$($start.ToString('yyyy-MM-dd HH:mm:ss'))`trc=fail`t${secs}s`tcwd=$Dir`t$short"
        [Console]::Error.WriteLine("claude-gala: 运行失败 $raw $err"); exit 1
    }
    $cost = [math]::Round([double]$j.total_cost_usd, 4)
    Add-Content -LiteralPath (Join-Path $logDir 'calls.log') -Encoding UTF8 -Value "$($start.ToString('yyyy-MM-dd HH:mm:ss'))`trc=$(if($j.is_error){'err'}else{0})`t${secs}s`tcost=`$$cost`tsession=$($j.session_id)`tcwd=$Dir`t$short"
    [Console]::Out.WriteLine(($j.result | Out-String).TrimEnd())
    [Console]::Out.WriteLine("`n[claude-gala 会话 ID: $($j.session_id) ｜ 继续追问用 -Resume $($j.session_id)]")
    exit $(if ($j.is_error) { 1 } else { 0 })
} finally {
    if ($null -eq $prevCrossCall) { Remove-Item Env:\AGENT_CROSS_CALL -ErrorAction SilentlyContinue } else { $env:AGENT_CROSS_CALL = $prevCrossCall }
    Remove-Item $inF, $outF, $errF, $sysF -ErrorAction SilentlyContinue
}
