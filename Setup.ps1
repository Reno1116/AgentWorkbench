[CmdletBinding()]
param(
    [switch]$CheckOnly,
    [switch]$NoOverwriteWrappers,
    [switch]$SkipWinget,
    [switch]$SkipPrompt,
    [switch]$NoEnvPersist,
    [switch]$SkipProbe,
    [switch]$SkipGalax,
    [string]$ArtCliUrl = 'http://oss.wckj.com/platform-backend/art-cli/art-cli-latest-windows-amd64.exe.gz',
    [string]$GalaKey,
    [string]$GalaBaseUrl = 'http://litellm.wckj.com:4000',
    [string]$ClaudeConfigDir = (Join-Path $env:USERPROFILE '.claude'),
    [string]$CodexConfigDir = (Join-Path $env:USERPROFILE '.codex'),
    [string]$BinDir = (Join-Path $env:USERPROFILE '.local\bin'),
    [string]$DataRoot
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8

$root = $PSScriptRoot
if (-not $DataRoot) {
    $DataRoot = if ($env:AGENT_DIALOGUE_DATA) { $env:AGENT_DIALOGUE_DATA } else { Join-Path $root 'data' }
}
$utf8NoBom = New-Object Text.UTF8Encoding $false
$report = New-Object System.Collections.Generic.List[string]

function Add-Report([string]$Level, [string]$Item, [string]$Detail) {
    $icon = switch ($Level) { 'ok' { '[OK]' } 'warn' { '[!]' } default { '[X]' } }
    $report.Add("$icon $Item - $Detail")
}

function Find-Cmd([string]$Name, [string[]]$Fallbacks = @()) {
    $cmd = Get-Command $Name -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    foreach ($f in $Fallbacks) {
        if ($f -and (Test-Path -LiteralPath $f)) { return $f }
    }
    return $null
}

function Get-NodeMajor([string]$NodePath) {
    if (-not $NodePath) { return 0 }
    try {
        $ver = (& $NodePath -v 2>$null).Trim()
        if ($ver -match '^v(\d+)\.') { return [int]$Matches[1] }
    } catch {}
    return 0
}

function Try-WingetInstall([string]$Id, [string]$Label) {
    if ($CheckOnly -or $SkipWinget) { return $false }
    $winget = Find-Cmd 'winget.exe'
    if (-not $winget) { return $false }
    Write-Host "正在通过 winget 安装 $Label ($Id)..."
    try {
        & $winget install -e --id $Id --accept-package-agreements --accept-source-agreements
        return ($LASTEXITCODE -eq 0)
    } catch {
        return $false
    }
}

function Try-NpmGlobal([string]$NpmPath, [string]$Pkg, [string]$Label) {
    if ($CheckOnly -or -not $NpmPath) { return $false }
    Write-Host "正在全局安装 $Label ($Pkg)..."
    try {
        & $NpmPath install -g $Pkg 2>&1 | Out-Null
        return ($LASTEXITCODE -eq 0)
    } catch {
        return $false
    }
}

# 1. Node.js >= 24
$nodePath = Find-Cmd 'node.exe' @("$env:ProgramFiles\nodejs\node.exe")
$nodeMajor = Get-NodeMajor $nodePath
if ($nodeMajor -lt 24) {
    if (Try-WingetInstall 'OpenJS.NodeJS' 'Node.js (>=24)') {
        $nodePath = Find-Cmd 'node.exe' @("$env:ProgramFiles\nodejs\node.exe")
        $nodeMajor = Get-NodeMajor $nodePath
    }
}
if ($nodeMajor -ge 24) {
    Add-Report 'ok' 'Node.js' "v$nodeMajor ($nodePath)"
} elseif ($nodePath) {
    Add-Report 'fail' 'Node.js' "当前主版本 v$nodeMajor 低于 24，请升级 Node.js >= 24"
} else {
    Add-Report 'fail' 'Node.js' '未安装（需要 >= 24），请安装后重跑本脚本'
}

# 2. Git
$gitPath = Find-Cmd 'git.exe' @("$env:ProgramFiles\Git\cmd\git.exe")
if (-not $gitPath) {
    if (Try-WingetInstall 'Git.Git' 'Git') {
        $gitPath = Find-Cmd 'git.exe' @("$env:ProgramFiles\Git\cmd\git.exe")
    }
}
if ($gitPath) { Add-Report 'ok' 'Git' $gitPath } else { Add-Report 'fail' 'Git' '未安装，写入模式需要 Git' }

# Refresh npm path
$npmPath = Find-Cmd 'npm.cmd' @(
    (Join-Path (Split-Path -Parent $(if ($nodePath) { $nodePath } else { 'C:\Program Files\nodejs\node.exe' })) 'npm.cmd')
)

& (Join-Path $root 'integrations\Setup-Desktop.ps1')

# 3. @yanauto/broco
$brocoPath = Find-Cmd 'broco.cmd' @((Join-Path $env:APPDATA 'npm\broco.cmd'), (Join-Path $env:APPDATA 'npm\broco'))
if (-not $brocoPath -and $npmPath) {
    if (Try-NpmGlobal $npmPath '@yanauto/broco' 'broco') {
        $brocoPath = Find-Cmd 'broco.cmd' @((Join-Path $env:APPDATA 'npm\broco.cmd'), (Join-Path $env:APPDATA 'npm\broco'))
    }
}
if ($brocoPath) { Add-Report 'ok' 'broco' $brocoPath } else { Add-Report 'warn' 'broco' '未安装（写入模式与跨模型复核需要 @yanauto/broco，纯讨论可跳过）' }

# 4. 底层 Claude / Codex CLI
$claudeCli = Find-Cmd 'claude.cmd' @((Join-Path $env:APPDATA 'npm\claude.cmd'))
if (-not $claudeCli -and $npmPath) {
    if (Try-NpmGlobal $npmPath '@anthropic-ai/claude-code' 'Claude Code CLI') {
        $claudeCli = Find-Cmd 'claude.cmd' @((Join-Path $env:APPDATA 'npm\claude.cmd'))
    }
}
if ($claudeCli) { Add-Report 'ok' 'Claude CLI' $claudeCli } else { Add-Report 'warn' 'Claude CLI' '未找到 claude.cmd（如需使用 claude-gala，请安装 @anthropic-ai/claude-code 并完成登录）' }

$codexCli = Find-Cmd 'codex.cmd' @((Join-Path $env:APPDATA 'npm\codex.cmd'))
if (-not $codexCli -and $npmPath) {
    if (Try-NpmGlobal $npmPath '@openai/codex' 'Codex CLI') {
        $codexCli = Find-Cmd 'codex.cmd' @((Join-Path $env:APPDATA 'npm\codex.cmd'))
    }
}
if ($codexCli) { Add-Report 'ok' 'Codex CLI' $codexCli } else { Add-Report 'warn' 'Codex CLI' '未找到 codex.cmd（如需使用 codex-gala，请安装 @openai/codex 并完成登录）' }

# 5. 安装通用 CLI 包装器模板 (claude-gala.ps1 / codex-gala.ps1)
$wrapperSrcDir = Join-Path $root 'integrations\wrappers'
$wrappers = @('claude-gala.ps1', 'codex-gala.ps1')
if (-not $CheckOnly) {
    $null = New-Item -ItemType Directory -Force -Path $BinDir
}
foreach ($w in $wrappers) {
    $src = Join-Path $wrapperSrcDir $w
    $dst = Join-Path $BinDir $w
    if (-not (Test-Path -LiteralPath $src)) {
        Add-Report 'fail' "包装器 $w" "模板缺失：$src"
        continue
    }
    if (Test-Path -LiteralPath $dst) {
        $existing = [IO.File]::ReadAllText($dst, [Text.Encoding]::UTF8)
        $hasIntegration = $existing -match '# AgentDialogue begin'
        if ($NoOverwriteWrappers -or $hasIntegration) {
            Add-Report 'ok' "包装器 $w" "已存在（保留现有文件）：$dst"
        } elseif (-not $CheckOnly) {
            Copy-Item -LiteralPath $src -Destination $dst -Force
            Add-Report 'ok' "包装器 $w" "已更新至最新版：$dst"
        } else {
            Add-Report 'ok' "包装器 $w" "已存在：$dst"
        }
    } elseif ($CheckOnly) {
        Add-Report 'warn' "包装器 $w" "尚未安装到 $dst"
    } else {
        Copy-Item -LiteralPath $src -Destination $dst
        Add-Report 'ok' "包装器 $w" "已安装至 $dst"
    }
}

# Galax 输出全部捕获，避免 CLI 错误意外回显凭据
function Invoke-ArtCli([string]$Path, [string]$Arguments) {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $Path
    $psi.Arguments = $Arguments
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    # 用户级凭据仅注入子进程，不改变宿主环境
    foreach ($name in @('GALA_UID', 'GALA_MCP_TOKEN')) {
        if (-not $psi.EnvironmentVariables[$name]) {
            $psi.EnvironmentVariables[$name] = [Environment]::GetEnvironmentVariable($name, 'User')
        }
    }
    $proc = New-Object System.Diagnostics.Process
    $proc.StartInfo = $psi
    try {
        $null = $proc.Start()
        $stdout = $proc.StandardOutput.ReadToEndAsync()
        $stderr = $proc.StandardError.ReadToEndAsync()
        if (-not $proc.WaitForExit(30000)) { $proc.Kill(); throw 'CLI timeout' }
        $proc.WaitForExit()
        if ($proc.ExitCode -ne 0) { throw 'CLI failed' }
        return $stdout.GetAwaiter().GetResult()
    } finally { $proc.Dispose() }
}
function Get-ArtVersion([string]$Path) {
    $raw = Invoke-ArtCli $Path '--version'
    if ($raw -notmatch '(?<![\d.])(\d+\.\d+\.\d+)(?![\d.]|-[0-9A-Za-z])') { throw 'Invalid version' }
    $version = [version]$Matches[1]
    if ($version -lt [version]'0.3.3') { throw 'Version too old' }
    return $version.ToString()
}
if (-not $SkipGalax) {
    $artCliPath = Join-Path $BinDir 'art-cli.exe'
    $artCmd = Find-Cmd 'art-cli' @($artCliPath)
    try {
        if (-not $artCmd -and -not $CheckOnly) {
            $gzPath = [IO.Path]::GetTempFileName()
            $staged = "$artCliPath.tmp"
            try {
                Invoke-WebRequest -Uri $ArtCliUrl -OutFile $gzPath -UseBasicParsing -TimeoutSec 30
                $inputStream = [IO.File]::OpenRead($gzPath)
                try {
                    $gzip = New-Object IO.Compression.GZipStream($inputStream, [IO.Compression.CompressionMode]::Decompress)
                    try {
                        $outputStream = [IO.File]::Create($staged)
                        try { $gzip.CopyTo($outputStream) } finally { $outputStream.Dispose() }
                    } finally { $gzip.Dispose() }
                } finally { $inputStream.Dispose() }
                if ((Get-Item -LiteralPath $staged).Length -eq 0) { throw 'Empty download' }
                $null = Get-ArtVersion $staged
                if (Test-Path -LiteralPath $artCliPath) {
                    [IO.File]::Replace($staged, $artCliPath, $null)
                } else { [IO.File]::Move($staged, $artCliPath) }
                $artCmd = $artCliPath
            } finally {
                Remove-Item -LiteralPath $gzPath -Force -ErrorAction SilentlyContinue
                Remove-Item -LiteralPath $staged -Force -ErrorAction SilentlyContinue
            }
        }
        if ($artCmd) {
            $ver = Get-ArtVersion $artCmd
            Add-Report 'ok' 'art-cli (Galax)' "版本 $ver（$artCmd）"
        } else { Add-Report 'warn' 'art-cli (Galax)' '未安装（检查模式未下载）' }
    } catch {
        $artCmd = $null
        Add-Report 'warn' 'art-cli (Galax)' '安装或版本校验失败（需要 >= 0.3.3），请检查内网源或手动更新后重试'
    }
    $hasUid = [bool]($env:GALA_UID -or [Environment]::GetEnvironmentVariable('GALA_UID', 'User'))
    $hasToken = [bool]($env:GALA_MCP_TOKEN -or [Environment]::GetEnvironmentVariable('GALA_MCP_TOKEN', 'User'))
    if (-not ($hasUid -and $hasToken)) {
        Add-Report 'warn' 'Galax 凭据' '未检测到 GALA_UID / GALA_MCP_TOKEN（请运行公司配置助手完成邮箱登录后重启工作台）'
    } elseif (-not $SkipProbe -and $artCmd) {
        try {
            $null = Invoke-ArtCli $artCmd 'quota --json --no-input'
            Add-Report 'ok' 'Galax 额度自检' '网关鉴权正常'
        } catch { Add-Report 'warn' 'Galax 额度自检' '自检失败或超时，请检查内网连接与公司登录状态' }
        try {
            $prefs = (Invoke-ArtCli $artCmd 'preferences show --json --no-input') | ConvertFrom-Json
            if ($prefs.initialized -eq $false) {
                Add-Report 'warn' 'Galax 首次偏好' '可运行 art-cli preferences edit --defaults --confirm 完成首次默认偏好初始化'
            }
        } catch { Add-Report 'warn' 'Galax 首次偏好' '无法读取偏好，可稍后运行 art-cli preferences show --json --no-input 检查' }
    } elseif ($SkipProbe) { Add-Report 'ok' 'Galax 自检' '已按 -SkipProbe 跳过额度与偏好检查' }
}

# 6. 一键配置 Gala AI 网关认证 (claude-gala / codex-gala)
function Configure-GalaCli([string]$PlainKey) {
    $null = New-Item -ItemType Directory -Force -Path $ClaudeConfigDir
    $claudeSettings = Join-Path $ClaudeConfigDir 'settings.json'
    $cfg = @{}
    if (Test-Path -LiteralPath $claudeSettings) {
        try {
            $parsed = [IO.File]::ReadAllText($claudeSettings, [Text.Encoding]::UTF8) | ConvertFrom-Json
            foreach ($p in $parsed.PSObject.Properties) { $cfg[$p.Name] = $p.Value }
        } catch { $cfg = @{} }
    }
    $envMap = @{}
    if ($cfg['env'] -is [PSCustomObject]) {
        foreach ($p in $cfg['env'].PSObject.Properties) { $envMap[$p.Name] = $p.Value }
    } elseif ($cfg['env'] -is [System.Collections.IDictionary]) {
        foreach ($k in $cfg['env'].Keys) { $envMap[$k] = $cfg['env'][$k] }
    }
    $envMap['ANTHROPIC_BASE_URL'] = $GalaBaseUrl.TrimEnd('/')
    $envMap['ANTHROPIC_AUTH_TOKEN'] = $PlainKey
    $cfg['env'] = $envMap
    [IO.File]::WriteAllText($claudeSettings, (($cfg | ConvertTo-Json -Depth 10) + "`n"), $utf8NoBom)
    Add-Report 'ok' 'Claude 网关配置' "已写入 $claudeSettings（保留原有设置）"

    $null = New-Item -ItemType Directory -Force -Path $CodexConfigDir
    $codexToml = Join-Path $CodexConfigDir 'config.toml'
    $existingToml = if (Test-Path -LiteralPath $codexToml) { [IO.File]::ReadAllText($codexToml, [Text.Encoding]::UTF8) } else { '' }
    if ($existingToml -notmatch '(?m)^\[model_providers\.gala\]\s*$') {
        $v1Url = $GalaBaseUrl.TrimEnd('/') + '/v1'
        $block = "`n[model_providers.gala]`nname = `"Gala`"`nbase_url = `"$v1Url`"`nenv_key = `"GALA_API_KEY`"`nwire_api = `"responses`"`n"
        [IO.File]::WriteAllText($codexToml, ($existingToml.TrimEnd() + "`n" + $block), $utf8NoBom)
        Add-Report 'ok' 'Codex 网关配置' "已添加 [model_providers.gala] 至 $codexToml"
    } else {
        Add-Report 'ok' 'Codex 网关配置' "已存在 [model_providers.gala]（保留现有配置）：$codexToml"
    }

    if (-not $NoEnvPersist) {
        [Environment]::SetEnvironmentVariable('GALA_API_KEY', $PlainKey, 'User')
        $env:GALA_API_KEY = $PlainKey
        Add-Report 'ok' 'GALA_API_KEY' '已写入当前用户环境变量（新开终端生效）'
    } else {
        Add-Report 'ok' 'GALA_API_KEY' '已跳过持久化环境变量（测试模式）'
    }

    if (-not $SkipProbe) {
        $probeUrl = $GalaBaseUrl.TrimEnd('/') + '/v1/models'
        try {
            $resp = Invoke-RestMethod -Uri $probeUrl -Headers @{ Authorization = "Bearer $PlainKey" } -TimeoutSec 5
            $cnt = if ($resp.data) { $resp.data.Count } else { 0 }
            Add-Report 'ok' 'Gala 网关联通' "HTTP 200（$probeUrl，可用模型 $cnt 个）"
        } catch {
            $code = try { [int]$_.Exception.Response.StatusCode } catch { 0 }
            $reason = if ($code -eq 401 -or $code -eq 403) { 'Key 无效或无权限（HTTP ' + $code + '）' } elseif ($code -gt 0) { '网关返回 HTTP ' + $code } else { '无法连接内网网关（请检查 VPN/内网连接）' }
            Add-Report 'fail' 'Gala 网关联通' "$reason - $probeUrl"
        }

        $claudeWrapper = Join-Path $BinDir 'claude-gala.ps1'
        if ($claudeCli -and (Test-Path -LiteralPath $claudeWrapper)) {
            Write-Host '正在测试 claude-gala CLI 真实联通（最多等待 30 秒）...'
            try {
                $out = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $claudeWrapper -Dir $root -ReadOnly -Timeout 30 '仅回复OK' 2>&1
                if ($LASTEXITCODE -eq 0) {
                    Add-Report 'ok' 'claude-gala 联通' 'CLI 调用公司网关成功'
                } else {
                    $tail = (($out | Out-String) -replace '\r?\n', ' ').Trim()
                    if ($tail.Length -gt 160) { $tail = $tail.Substring(0, 160) + '...' }
                    Add-Report 'fail' 'claude-gala 联通' "退出码 $LASTEXITCODE：$tail"
                }
            } catch {
                Add-Report 'fail' 'claude-gala 联通' $_.Exception.Message
            }
        }
    }
}

if (-not $CheckOnly -and $GalaKey -and $GalaKey.Trim()) {
    Configure-GalaCli $GalaKey.Trim()
} elseif (-not $CheckOnly -and -not $SkipPrompt) {
    Write-Host ''
    $sec = Read-Host '请输入您的 Gala AI Key 以一键配置 claude-gala / codex-gala（直接回车跳过）' -AsSecureString
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
    $plainKey = ''
    try {
        $plainKey = [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)
    } finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    }
    if ($plainKey -and $plainKey.Trim()) {
        Configure-GalaCli $plainKey.Trim()
        $plainKey = ''
    } else {
        Add-Report 'warn' 'Gala 网关认证' '已跳过输入 Gala AI Key（后续可重跑安装环境.cmd 补配）'
    }
} else {
    $hasClaudeGala = Test-Path -LiteralPath (Join-Path $ClaudeConfigDir 'settings.json')
    $hasCodexGala = [bool]$env:GALA_API_KEY -or [bool][Environment]::GetEnvironmentVariable('GALA_API_KEY', 'User')
    if ($hasClaudeGala -or $hasCodexGala) {
        Add-Report 'ok' 'Gala 网关认证' '检测到本机已有 Claude/Codex 认证配置'
    } else {
        Add-Report 'warn' 'Gala 网关认证' '未配置 Gala AI Key（可运行 安装环境.cmd 输入 Key 一键配置）'
    }
}

# 7. 首次初始化防“满屏离线”适配：若无可用本地 CLI，默认成员切为纯 API 成员
$settingsPath = Join-Path $DataRoot 'control\settings.json'
$hasAnyCli = ($claudeCli -and (Test-Path -LiteralPath (Join-Path $BinDir 'claude-gala.ps1'))) -or
             ($codexCli -and (Test-Path -LiteralPath (Join-Path $BinDir 'codex-gala.ps1')))
if (-not (Test-Path -LiteralPath $settingsPath)) {
    if (-not $hasAnyCli -and -not $CheckOnly) {
        $null = New-Item -ItemType Directory -Force -Path (Split-Path -Parent $settingsPath)
        $apiDefaults = [ordered]@{
            schema = 1
            defaultMemberIds = @('deepseek', 'glm', 'gala')
            defaultChair = 'deepseek'
            memberOverrides = [ordered]@{}
            autoStart = $false
            onlyChairReads = $false
            dailyBudget = 60
        } | ConvertTo-Json -Depth 4
        [IO.File]::WriteAllText($settingsPath, "$apiDefaults`n", $utf8NoBom)
        Add-Report 'ok' '默认房间成员' '未检测到可用本地 CLI，已将默认成员设为 API 成员（deepseek / glm / gala）'
    } elseif ($hasAnyCli) {
        Add-Report 'ok' '默认房间成员' '检测到本地 CLI，将使用系统默认配置'
    } else {
        Add-Report 'warn' '默认房间成员' '未检测到可用本地 CLI（首次启动后建议在「设置」改为 API 成员）'
    }
} else {
    Add-Report 'ok' '默认房间成员' "保留现有配置：$settingsPath"
}

Write-Host ''
Write-Host '================ AgentDialogue 环境体检报告 ================'
foreach ($line in $report) { Write-Host $line }
Write-Host '============================================================'
Write-Host ''
Write-Host '仍需您手动完成的步骤：'
Write-Host '  1. 如刚才跳过了 Gala AI Key 输入，可随时重跑「安装环境.cmd」补配 claude-gala / codex-gala。'
Write-Host '  2. 双击「打开协作对话.cmd」启动工作台后，点击右上角「设置」填入 DeepSeek / GLM / Gala 的 API Key。'
Write-Host '  3. 运行公司配置助手完成邮箱登录并重启工作台，以启用 Galax 多模态。'
Write-Host ''
