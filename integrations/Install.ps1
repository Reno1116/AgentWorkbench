[CmdletBinding(DefaultParameterSetName = 'Install')]
param(
    [string]$BinDir = (Join-Path $env:USERPROFILE '.local\bin'),
    [string]$BrocoPath = (Join-Path $env:APPDATA 'npm\node_modules\@yanauto\broco\bin\broco'),
    [Parameter(ParameterSetName = 'Install')][switch]$PrepareOnly,
    [Parameter(Mandatory = $true, ParameterSetName = 'Rollback')][switch]$Rollback,
    [Parameter(ParameterSetName = 'Rollback')][string]$ManifestPath
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$utf8 = New-Object Text.UTF8Encoding ($false, $true)
$bom = New-Object Text.UTF8Encoding $true
$logger = Join-Path $PSScriptRoot 'DialogueLog.ps1'
$gate = Join-Path $PSScriptRoot 'ModelGate.ps1'
$gateUrl = ([uri](Join-Path $PSScriptRoot 'broco-gate.mjs')).AbsoluteUri
$observerUrl = ([uri](Join-Path $PSScriptRoot 'broco-observer.mjs')).AbsoluteUri
$gateImport = ConvertTo-Json -InputObject $gateUrl -Compress
$observerImport = ConvertTo-Json -InputObject $observerUrl -Compress
$wrappers = @('claude-gala', 'claude-me', 'codex-gala', 'codex-me')

function Get-AbsolutePath([string]$Path) {
    if (-not [IO.Path]::IsPathRooted($Path)) { $Path = Join-Path (Get-Location).ProviderPath $Path }
    return [IO.Path]::GetFullPath($Path)
}

$data = if ($env:AGENT_DIALOGUE_DATA) { Get-AbsolutePath $env:AGENT_DIALOGUE_DATA } else { Join-Path $root 'data' }
$backupRoot = Join-Path $data 'integration-backups'
$registry = Join-Path $data 'integrations.json'
$BrocoPath = Get-AbsolutePath $BrocoPath
$brocoLib = Join-Path (Split-Path -Parent (Split-Path -Parent $BrocoPath)) 'lib'
$targets = [ordered]@{}
foreach ($name in $wrappers) { $targets[$name] = Join-Path (Get-AbsolutePath $BinDir) "$name.ps1" }
$targets['broco'] = $BrocoPath
$targets['broco-crew'] = Join-Path $brocoLib 'crew.mjs'
$targets['broco-cli'] = Join-Path $brocoLib 'cli.mjs'
$targets['broco-runner'] = Join-Path $brocoLib 'runner-main.mjs'

function Read-Bytes([string]$Path) {
    $item = Get-Item -LiteralPath $Path
    if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "入口必须是普通文件：$Path"
    }
    return ,([IO.File]::ReadAllBytes($item.FullName))
}

function Get-ByteHash($Bytes) {
    if ($null -eq $Bytes) { return $null }
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($sha.ComputeHash([byte[]]$Bytes)).Replace('-', '') }
    finally { $sha.Dispose() }
}

function Get-Code([byte[]]$Bytes) {
    return $utf8.GetString($Bytes).TrimStart([char]0xFEFF)
}

function Get-EntryHash([string]$Path) {
    if (Test-Path -LiteralPath $Path) { return Get-ByteHash (Read-Bytes $Path) }
    return $null
}

function Set-Entry([string]$Path, $Bytes, $ExpectedHash) {
    $temp = $Path + '.' + [guid]::NewGuid().ToString('N') + '.tmp'
    try {
        if ($null -ne $Bytes) { [IO.File]::WriteAllBytes($temp, $Bytes) }
        if ((Get-EntryHash $Path) -ne $ExpectedHash) { throw "入口哈希已变化，保留现有文件：$Path" }
        if ($null -eq $Bytes) { [IO.File]::Delete($Path) }
        elseif ($null -eq $ExpectedHash) { [IO.File]::Move($temp, $Path) }
        else { [IO.File]::Replace($temp, $Path, [NullString]::Value) }
    } finally {
        if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) }
    }
}

function Apply-Changes($Changes) {
    foreach ($change in $Changes) {
        if ((Get-EntryHash $change.target) -ne $change.beforeHash) {
            throw "入口哈希已变化，停止本批操作：$($change.target)"
        }
    }
    $applied = @()
    try {
        foreach ($change in $Changes) {
            Set-Entry $change.target $change.after $change.beforeHash
            $applied += $change
        }
    } catch {
        $failure = $_
        for ($i = $applied.Count - 1; $i -ge 0; $i--) {
            $change = $applied[$i]
            try { Set-Entry $change.target $change.before $change.afterHash }
            catch { Write-Warning "保留当前文件，请按安装清单核对：$($change.target)" }
        }
        throw $failure
    }
}

function Replace-Once([string]$Code, [string]$Old, [string]$New) {
    $count = [regex]::Matches($Code, [regex]::Escape($Old)).Count
    if ($count -ne 1) { throw "无法确认唯一接入位置（匹配 $count 处）：$Old" }
    return $Code.Replace($Old, $New.Replace("`r`n", "`n"))
}

function Get-WrapperAst([string]$Code) {
    $tokens = $null; $errors = $null
    $ast = [Management.Automation.Language.Parser]::ParseInput($Code, [ref]$tokens, [ref]$errors)
    if ($errors.Count) { throw ($errors | Out-String) }
    return $ast
}

function Add-ClaudeLogging([string]$Name, [string]$Code) {
    # Retain the old log installer for the two layouts it recognizes.
    $anchor = '$id = [guid]::NewGuid().ToString(''N'').Substring(0, 8)'
    if ($Name -notin @('claude-gala', 'claude-me') -or -not $Code.Contains($anchor)) { return $Code }
    $start = @'
# AgentDialogue begin: logging failure must not affect the original invocation.
$dialogueCall = $null
try {
    if (Test-Path -LiteralPath '__LOGGER__') {
        . '__LOGGER__'
        $dialogueCall = Start-AgentDialogueCall -Worker '__WORKER__' -Project $Dir -Prompt $prompt -Resume $Resume -Model $Model
    }
} catch {}
# AgentDialogue end

'@
    $start = $start.Replace('__LOGGER__', $logger.Replace("'", "''")).Replace('__WORKER__', $Name)
    $Code = Replace-Once $Code $anchor ($start + $anchor)
    if ($Name -eq 'claude-gala') {
        $Code = Replace-Once $Code '        [Console]::Error.WriteLine("claude-gala: 超时（$Timeout 秒），已终止；已做的修改保留"); exit 4' @'
        if ($dialogueCall) { Complete-AgentDialogueCall -Call $dialogueCall -ExitCode 4 -ErrorText "调用超时（$Timeout 秒）；请核对已产生的修改" }
        [Console]::Error.WriteLine("claude-gala: 超时（$Timeout 秒），已终止；已做的修改保留"); exit 4
'@
        $Code = Replace-Once $Code '        [Console]::Error.WriteLine("claude-gala: 运行失败 $raw $err"); exit 1' @'
        if ($dialogueCall) { Complete-AgentDialogueCall -Call $dialogueCall -ExitCode 1 -ErrorText "运行失败 $err" }
        [Console]::Error.WriteLine("claude-gala: 运行失败 $raw $err"); exit 1
'@
        $Code = Replace-Once $Code '    [Console]::Out.WriteLine(($j.result | Out-String).TrimEnd())' @'
    if ($dialogueCall) { Complete-AgentDialogueCall -Call $dialogueCall -Reply (($j.result | Out-String).TrimEnd()) -SessionId $j.session_id -ExitCode $(if ($j.is_error) { 1 } else { 0 }) }
    [Console]::Out.WriteLine(($j.result | Out-String).TrimEnd())
'@
    } else {
        $Code = Replace-Once $Code '    if ($text) { [Console]::Out.Write($text) }' @'
    if ($dialogueCall) { Complete-AgentDialogueCall -Call $dialogueCall -Reply $text -ErrorText $err -ExitCode $p.ExitCode }
    if ($text) { [Console]::Out.Write($text) }
'@
    }
    return Replace-Once $Code '} finally {' @'
} finally {
    if ($dialogueCall) { Close-AgentDialogueCall $dialogueCall }
'@
}

function Add-WrapperGate([string]$Name, [string]$Code) {
    $block = @'
# AgentDialogue gate begin
$agentDialogueRequest = [guid]::NewGuid()
try {
    if (-not [IO.File]::Exists('__GATE__')) { throw 'ModelGate.ps1 unavailable' }
    $agentDialogueReceipt = & '__GATE__' -Wrapper '__WRAPPER__' -Project $PSBoundParameters['Dir'] -Task $PSBoundParameters['Resume'] -RequestId $agentDialogueRequest
    if ($LASTEXITCODE -in 73, 74) { exit $LASTEXITCODE }
    if ($LASTEXITCODE -ne 0 -or $agentDialogueReceipt -cne 'AgentDialogueGate/1:allow') { throw 'ModelGate.ps1 unavailable' }
} catch {
    [Console]::Error.WriteLine("[AgentDialogue gate] channel=__CHANNEL__ reason=gate_unavailable request=$agentDialogueRequest。请先恢复门禁模块，再到协作对话的对应通道临时放行。")
    exit 74
}
# AgentDialogue gate end
'@
    $channel = if ($Name -eq 'codex-me') { 'codex' } else { $Name }
    $block = $block.Replace("`r`n", "`n").Replace('__WRAPPER__', $Name).Replace('__CHANNEL__', $channel).Replace('__GATE__', $gate.Replace("'", "''"))
    if ($Code.Contains('# AgentDialogue gate begin') -or $Code.Contains('# AgentDialogue gate end')) {
        if ([regex]::Matches($Code, [regex]::Escape($block)).Count -ne 1) {
            throw "$Name 的门禁标记已变化，请先核对原入口"
        }
        return $Code
    }
    $logStarts = [regex]::Matches($Code, '(?m)^\s*# AgentDialogue begin\b').Count
    $logEnds = [regex]::Matches($Code, '(?m)^\s*# AgentDialogue end\b').Count
    if ($logStarts -ne $logEnds -or $logStarts -gt 1) { throw "$Name 的旧日志标记不完整" }
    if (-not $logStarts) { $Code = Add-ClaudeLogging $Name $Code }
    $ast = Get-WrapperAst $Code
    if (-not $ast.EndBlock.Unnamed -or $ast.EndBlock.Statements.Count -eq 0) { throw "$Name 的脚本入口格式无法识别" }
    return $Code.Insert($ast.EndBlock.Statements[0].Extent.StartOffset, "`n$block`n`n")
}

function Add-BrocoHooks([string]$Name, [string]$Code) {
    $marker = '// AgentDialogue gate v1'
    switch ($Name) {
        'broco' {
            if (-not $Code.StartsWith("#!/usr/bin/env node`n")) { throw 'broco 可执行入口格式无法识别' }
            if ($Code.Contains('// AgentDialogue observer')) {
                if (-not ($Code.Contains($observerUrl) -or $Code.Contains($observerImport))) { throw 'broco 已接入另一位置的观察模块，请先核对' }
                return $Code
            }
            $observer = "// AgentDialogue observer (request/reply identity only)`ntry { await import($observerImport); } catch {}`n"
            return $Code.Insert($Code.IndexOf([char]10) + 1, $observer)
        }
        'broco-crew' {
            $import = "import { executable } from './cli-process.mjs'"
            $attachments = '    if (requestedAttachments?.length) {'
            $steer = '      const steer = !execution.attachments.length && active && await active.ready.promise'
            $claim = '      this.store.claim(c)'
            $hooks = @(
                @($import, "$marker`nimport { requireBrocoAdmission, requireBrocoLaunch } from $gateImport`n$import"),
                @($attachments, "    const agentDialogueCanSteer = requireBrocoAdmission({ worker, model, project: settings.id, task: name })`n$attachments"),
                @($steer, $steer.Replace('const steer = ', 'const steer = agentDialogueCanSteer && ')),
                @($claim, "      requireBrocoLaunch({ worker: c.provider, model: c.model, project: this.workerSettings().id, task: c.name })`n$claim")
            )
        }
        'broco-cli' {
            $ready = '  const runner = await ready()'
            $guard = @'
  // AgentDialogue gate v1
  if (['say', 'review', 'map', 'retry'].includes(cmd) && runner.agentDialogueGate !== 1) {
    throw new Error('broco runner 尚未加载 AgentDialogue 门禁。请等当前任务结束后重新启动 runner。')
  }
'@
            $hooks = ,@($ready, "$ready`n$($guard.Replace("`r`n", "`n"))")
        }
        'broco-runner' {
            $health = 'res.end(JSON.stringify({ pid: process.pid, protocol: RUNNER_PROTOCOL, credentialProxy: true }))'
            $hooks = ,@($health, ($health.Replace('credentialProxy: true', 'credentialProxy: true, agentDialogueGate: 1') + " $marker"))
        }
    }
    $installed = $Code.Contains($marker)
    foreach ($hook in $hooks) {
        if ($installed) {
            if ([regex]::Matches($Code, [regex]::Escape($hook[1])).Count -ne 1) { throw "$Name 的门禁标记已变化，请先核对原入口" }
        } else {
            $Code = Replace-Once $Code $hook[0] $hook[1]
        }
    }
    return $Code
}

function New-Change([string]$Target, $Before, $After) {
    return @{
        target = $Target; before = $Before; after = $After
        beforeHash = Get-ByteHash $Before; afterHash = Get-ByteHash $After
    }
}

function Save-Change([string]$Folder, [string]$Name, $Change, [string]$Suffix) {
    $original = $null
    if ($null -ne $Change.before) {
        $original = Join-Path $Folder "$Name.original$Suffix"
        [IO.File]::WriteAllBytes($original, $Change.before)
    }
    $prepared = Join-Path $Folder "$Name.prepared$Suffix"
    [IO.File]::WriteAllBytes($prepared, $Change.after)
    return @{
        target = $Change.target; original = $original; prepared = $prepared
        sha256 = $Change.beforeHash; installedSha256 = $Change.afterHash
    }
}

function Restore-Installation {
    $planPath = $ManifestPath
    if (-not $planPath -and (Test-Path -LiteralPath $registry)) {
        $planPath = (Get-Code (Read-Bytes $registry) | ConvertFrom-Json).manifestPath
    }
    if (-not $planPath) { throw '没有可回滚的门禁安装清单，请用 -ManifestPath 指定安装清单。' }
    $planPath = Get-AbsolutePath $planPath
    $folder = Split-Path -Parent $planPath
    if ((Split-Path -Leaf $planPath) -ne 'installation.json' -or (Split-Path -Parent $folder) -ne $backupRoot) {
        throw '请使用 integration-backups 内的 installation.json'
    }
    $plan = Get-Code (Read-Bytes $planPath) | ConvertFrom-Json
    if ($plan.schema -ne 2 -or $plan.preparedOnly -isnot [bool] -or $plan.preparedOnly -or -not $plan.registry -or -not $plan.backups) {
        throw '清单没有可核验的安装哈希，无法安全回滚'
    }
    $entries = [ordered]@{}
    foreach ($property in $plan.backups.PSObject.Properties) { $entries[$property.Name] = $property.Value }
    $entries['integrations'] = $plan.registry
    $changes = @()
    foreach ($name in $entries.Keys) {
        $entry = $entries[$name]
        $isRegistry = $name -eq 'integrations'
        $target = if ($isRegistry) { $registry } else { $targets[$name] }
        if (-not $target -or $entry.target -ne $target -or $entry.installedSha256 -notmatch '^[0-9A-F]{64}$') {
            throw "清单入口或哈希无效：$name"
        }
        $original = $null
        if ($entry.original) {
            if ((Split-Path -Parent $entry.original) -ne $folder -or $entry.sha256 -notmatch '^[0-9A-F]{64}$') {
                throw "清单备份路径或哈希无效：$name"
            }
            $original = Read-Bytes $entry.original
            if ((Get-ByteHash $original) -ne $entry.sha256) { throw "原件备份哈希不符：$name" }
        } elseif (-not $isRegistry -or $null -ne $entry.sha256) {
            throw "缺少原件备份：$name"
        }
        $current = if (Test-Path -LiteralPath $target) { ,(Read-Bytes $target) } else { $null }
        $currentHash = Get-ByteHash $current
        if ($currentHash -eq $entry.sha256) { continue }
        if ($currentHash -ne $entry.installedSha256) { throw "入口已有独立修改，已保留并停止回滚：$target" }
        $changes += New-Change $target $current $original
    }
    Apply-Changes $changes
    Write-Output "回滚完成，已恢复 $($changes.Count) 个文件。清单 $planPath"
}

function Install-Integration {
    $changes = [ordered]@{}
    $logged = @{}
    foreach ($name in $targets.Keys) {
        $path = $targets[$name]
        $before = Read-Bytes $path
        $source = Get-Code $before
        $code = $source.Replace("`r`n", "`n")
        if ($name -in $wrappers) {
            $patched = Add-WrapperGate $name $code
            $logged[$name] = $patched.Contains('# AgentDialogue begin') -and $patched.Contains($logger.Replace("'", "''"))
            $null = Get-WrapperAst $patched
        } else {
            $patched = Add-BrocoHooks $name $code
        }
        if ($patched -ceq $code) { continue }
        if ($source.Contains("`r`n")) { $patched = $patched.Replace("`n", "`r`n") }
        $after = if ($name -in $wrappers) { ,($bom.GetPreamble() + $utf8.GetBytes($patched)) } else { ,($utf8.GetBytes($patched)) }
        $changes[$name] = New-Change $path $before ([byte[]]$after)
    }
    if (-not $changes.Count) {
        Write-Output '门禁已接入，本次无改动。'
        return
    }

    $now = [DateTime]::UtcNow
    $folder = Join-Path $backupRoot ($now.ToString('yyyyMMdd-HHmmss') + '-' + [guid]::NewGuid().ToString('N'))
    $null = [IO.Directory]::CreateDirectory($folder)
    $planPath = Join-Path $folder 'installation.json'
    $plan = [ordered]@{ schema = 2; preparedOnly = [bool]$PrepareOnly; installedAt = $now.ToString('o'); backups = [ordered]@{} }
    foreach ($name in $changes.Keys) {
        $suffix = if ($name -in $wrappers) { '.ps1' } else { '.mjs' }
        $entry = Save-Change $folder $name $changes[$name] $suffix
        if ($name -notin $wrappers) {
            & node.exe --check $entry.prepared
            if ($LASTEXITCODE -ne 0) { throw "$name 补丁未通过语法检查" }
        }
        $plan.backups[$name] = $entry
    }
    if (-not $PrepareOnly) {
        $before = $null
        $previous = $null
        if (Test-Path -LiteralPath $registry) {
            $before = Read-Bytes $registry
            $previous = Get-Code $before | ConvertFrom-Json
        }
        $active = [ordered]@{
            schema = 1; installedAt = $plan.installedAt; firstInstalledAt = $plan.installedAt
            logger = $logger; workers = $logged; manifestPath = $planPath; backups = @{}
        }
        if ($previous) {
            if ($previous.firstInstalledAt) { $active.firstInstalledAt = $previous.firstInstalledAt }
            elseif ($previous.installedAt) { $active.firstInstalledAt = $previous.installedAt }
            foreach ($property in $previous.backups.PSObject.Properties) { $active.backups[$property.Name] = $property.Value }
        }
        foreach ($name in $plan.backups.Keys) { $active.backups[$name] = $plan.backups[$name] }
        $changes['integrations'] = New-Change $registry $before ($utf8.GetBytes(($active | ConvertTo-Json -Depth 8)))
        $plan['registry'] = Save-Change $folder 'integrations' $changes['integrations'] '.json'
    }
    [IO.File]::WriteAllText($planPath, ($plan | ConvertTo-Json -Depth 8), $utf8)

    if (-not $PrepareOnly) { Apply-Changes @($changes.Values) }
    Write-Output "准备完成：$planPath"
    if ($PrepareOnly) { Write-Output '尚未改动实际调用入口' }
    else { Write-Output '四个包装脚本和 broco 门禁已安装。本次安装未调用模型。' }
}

if ($PrepareOnly) { Install-Integration }
else {
    $null = [IO.Directory]::CreateDirectory($backupRoot)
    $lock = [IO.File]::Open((Join-Path $backupRoot '.install.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
    try {
        if ($Rollback) { Restore-Installation }
        else { Install-Integration }
    } finally { $lock.Dispose() }
}
