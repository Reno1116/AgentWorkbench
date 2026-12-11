# codex-gala — 请公司 Gala 专享额度的 Codex 在项目目录里只读讨论：看方案、审设计、给第二意见。
# 永远只读（Codex 只读沙盒）：不改文件、不提交 Git。需要动手实现时走 broco 派单（--worker codex --model ccs-gala/...）。
#
# 用法：
#   codex-gala "问题"                     在当前目录（项目根）里讨论
#   codex-gala -f question.txt            从文件读问题（问题长、含引号时推荐）
#   codex-gala -Resume <会话ID> "追问…"   接着上一次的会话追问
#   codex-gala -Dir D:\项目\xxx "…"       指定项目目录
#   codex-gala -Model <模型> "…"          指定模型（默认 ccs-gala/gpt-6.2-sol）
#   codex-gala -Effort high "…"           推理档位 low/medium/high/xhigh（默认用 Codex 配置里的）
[CmdletBinding(PositionalBinding = $false)]
param(
    [Alias('f')][string]$File,
    [string]$Resume,
    [string]$Model,
    [string]$Effort,
    [string]$Dir,
    [int]$Timeout = 1200,
    [Parameter(ValueFromRemainingArguments = $true)][string[]]$Words
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8

if ($File) { $question = [IO.File]::ReadAllText((Resolve-Path -LiteralPath $File), [Text.Encoding]::UTF8) }
else { $question = ($Words -join ' ') }
if (-not $question.Trim()) { [Console]::Error.WriteLine('codex-gala: 问题为空。用法: codex-gala "问题"  或  codex-gala -f question.txt'); exit 2 }
if ($Effort -and $Effort -notmatch '^(low|medium|high|xhigh)$') { [Console]::Error.WriteLine("codex-gala: -Effort 只能是 low/medium/high/xhigh"); exit 2 }
if ($Model -and $Model -notmatch '^[A-Za-z0-9._:/-]+$') { [Console]::Error.WriteLine("codex-gala: -Model 名称不合法：$Model"); exit 2 }
if ($Resume -and $Resume -notmatch '^[0-9a-fA-F-]{8,64}$') { [Console]::Error.WriteLine("codex-gala: -Resume 需要会话 ID（形如 01a23571-970a-...）"); exit 2 }
if (-not $Dir) { $Dir = (Get-Location).ProviderPath }
$Dir = [IO.Path]::GetFullPath($Dir)
$low = $Dir.ToLower().TrimEnd('\')
if ($low -match '^[a-z]:$' -or $low -match '^c:\\(windows|program files|programdata)' -or $low -match '^c:\\users(\\[^\\]+)?$') {
    [Console]::Error.WriteLine("codex-gala: 拒绝把 $Dir 作为项目目录（范围太大或是系统目录），请在具体项目目录里调用"); exit 2
}
if (-not (Test-Path -LiteralPath $Dir -PathType Container)) { [Console]::Error.WriteLine("codex-gala: 目录不存在：$Dir"); exit 2 }
if ($env:AGENT_CROSS_CALL -eq '1' -or $env:BROCO_IN_WORKER -eq '1') {
    [Console]::Error.WriteLine('codex-gala: 拒绝嵌套调用（当前处于 AGENT_CROSS_CALL/BROCO_IN_WORKER=1 上下文）'); exit 2
}

$preamble = @"
[调用说明] 你现在作为 "codex-gala"（公司 Gala 专享额度的 Codex）被总控 Antigravity 请来讨论，调用方不是用户本人。
项目目录：$Dir
- 本次只读：可以阅读项目文件，但不要修改任何文件、不要提交 Git、不要运行会改变状态的命令。
- 不要再调用 claude-gala、claude-me、codex-gala、codex-me、broco 或任何其他模型；需要别人做的事写进回复，交给总控决定。
- 用简短中文回复：先给结论或推荐，再给理由，最后列出风险和需要总控向用户确认的问题。
"@
$prompt = if ($Resume) { "[调用说明] 仍然只读，不调用其他模型，用简短中文回复。`n`n$question" } else { "$preamble`n[问题]`n$question" }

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
$tmp = Join-Path $env:TEMP "codex-gala-$id"
$inF = "$tmp.in"; $outF = "$tmp.out"; $errF = "$tmp.err"; $lastF = "$tmp.last"
$utf8 = New-Object Text.UTF8Encoding $false
[IO.File]::WriteAllText($inF, $prompt, $utf8)
$logDir = Join-Path $env:USERPROFILE '.local\state\codex-gala'
New-Item -ItemType Directory -Force $logDir | Out-Null
$start = Get-Date
$prevCrossCall = $env:AGENT_CROSS_CALL
$env:AGENT_CROSS_CALL = '1'
try {
    $codexCmd = Get-Command codex.cmd -ErrorAction SilentlyContinue
    $codex = if ($codexCmd) { $codexCmd.Source } else { Join-Path $env:APPDATA 'npm\codex.cmd' }
    if (-not (Test-Path -LiteralPath $codex)) { throw "未找到 codex CLI（$codex），请先安装 @openai/codex" }
    $galaKey = if ($env:GALA_API_KEY) { $env:GALA_API_KEY } else { [Environment]::GetEnvironmentVariable('GALA_API_KEY', 'User') }
    $useGalaProvider = [bool]($galaKey -and (-not $Model -or $Model -notmatch '/'))
    if ($useGalaProvider -and -not $env:GALA_API_KEY) { $env:GALA_API_KEY = $galaKey }
    $effectiveModel = if ($Model) { $Model } elseif ($useGalaProvider) { 'gpt-6.2-sol' } else { 'ccs-gala/gpt-6.2-sol' }
    $a = if ($Resume) { 'exec resume' } else { 'exec' }
    $a += ' --json -c sandbox_mode=read-only --skip-git-repo-check -o ' + (Q $lastF)
    if ($useGalaProvider) { $a += ' -c model_provider=gala' }
    if (-not $Resume) { $a += ' -C ' + (Q $Dir) }
    if ($effectiveModel) { $a += ' -m ' + $effectiveModel }
    if ($Effort) { $a += ' -c model_reasoning_effort=' + $Effort }
    if ($Resume) { $a += ' ' + $Resume }
    $a += ' -'
    $p = Start-Process -FilePath 'cmd.exe' -ArgumentList ('/d /s /c "' + (Q $codex) + ' ' + $a + '"') -WorkingDirectory $Dir -NoNewWindow -PassThru `
        -RedirectStandardInput $inF -RedirectStandardOutput $outF -RedirectStandardError $errF
    $null = $p.Handle
    if (-not $p.WaitForExit($Timeout * 1000)) {
        & taskkill.exe /T /F /PID $p.Id 2>$null | Out-Null
        [Console]::Error.WriteLine("codex-gala: 超时（$Timeout 秒），已终止"); exit 4
    }
    $secs = [int]((Get-Date) - $start).TotalSeconds
    $short = ($question -replace '\s+', ' '); if ($short.Length -gt 80) { $short = $short.Substring(0, 80) }
    $session = $null; $failMsg = $null
    if (Test-Path $outF) {
        foreach ($line in [IO.File]::ReadAllLines($outF, [Text.Encoding]::UTF8)) {
            $ev = $null; try { $ev = $line | ConvertFrom-Json } catch { continue }
            if ($ev.type -eq 'thread.started' -and $ev.thread_id) { $session = [string]$ev.thread_id }
            elseif ($ev.type -eq 'turn.failed') { $failMsg = [string]$ev.error.message }
            elseif ($ev.type -eq 'error' -and $ev.message) { $failMsg = [string]$ev.message }
        }
    }
    $reply = if (Test-Path $lastF) { [IO.File]::ReadAllText($lastF, [Text.Encoding]::UTF8).TrimEnd() } else { '' }
    $ok = ($p.ExitCode -eq 0) -and $reply -and -not $failMsg
    if (-not $session -and $Resume) { $session = $Resume }
    Add-Content -LiteralPath (Join-Path $logDir 'calls.log') -Encoding UTF8 -Value "$($start.ToString('yyyy-MM-dd HH:mm:ss'))`trc=$(if($ok){0}else{'fail'})`t${secs}s`tsession=$session`tcwd=$Dir`t$short"
    if (-not $ok) {
        $err = if (Test-Path $errF) { (([IO.File]::ReadAllText($errF, [Text.Encoding]::UTF8)) -split "`n" | Select-Object -Last 15) -join "`n" } else { '' }
        $msg = (@($failMsg, $err) | Where-Object { $_ }) -join "`n"
        [Console]::Error.WriteLine("codex-gala: 运行失败（退出码 $($p.ExitCode)）$msg"); exit 1
    }
    [Console]::Out.WriteLine($reply)
    [Console]::Out.WriteLine("`n[codex-gala 会话 ID: $session ｜ 继续追问用 -Resume $session]")
    exit 0
} finally {
    if ($null -eq $prevCrossCall) { Remove-Item Env:\AGENT_CROSS_CALL -ErrorAction SilentlyContinue } else { $env:AGENT_CROSS_CALL = $prevCrossCall }
    Remove-Item $inF, $outF, $errF, $lastF -ErrorAction SilentlyContinue
}
