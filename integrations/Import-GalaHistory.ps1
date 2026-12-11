[CmdletBinding()]
param([string]$ProfileDir = $env:USERPROFILE, [string]$DataRoot = (Join-Path (Split-Path -Parent $PSScriptRoot) 'data'))
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'DialogueLog.ps1')
. (Join-Path $PSScriptRoot 'AtomicFile.ps1')
$root = Split-Path -Parent $PSScriptRoot
$destination = Join-Path $DataRoot 'calls'
$null = New-Item -ItemType Directory -Force -Path $destination
$log = Join-Path $ProfileDir '.local\state\claude-gala\calls.log'
$projects = Join-Path $ProfileDir '.claude\projects'
$imported = 0
$cutoff = $null
$installFile = Join-Path $DataRoot 'integrations.json'
if (Test-Path -LiteralPath $installFile) {
    $installed = [IO.File]::ReadAllText($installFile, [Text.Encoding]::UTF8) | ConvertFrom-Json
    $installDate = $(if ($installed.firstInstalledAt) { $installed.firstInstalledAt } else { $installed.installedAt })
    if ($installDate) { $cutoff = $(if ($installDate -is [DateTime]) { $installDate.ToUniversalTime() } else { ([DateTimeOffset]::Parse([string]$installDate)).UtcDateTime }) }
}
if (-not (Test-Path -LiteralPath $log)) { Write-Output '没有可导入的历史调用摘要'; exit 0 }
$dirs = @(Get-ChildItem -LiteralPath $projects -Directory)
foreach ($line in [IO.File]::ReadAllLines($log, [Text.Encoding]::UTF8)) {
    $sessionMatch = [regex]::Match($line, '\bsession=([0-9a-f-]{36})')
    if (-not $sessionMatch.Success) { continue }
    $session = $sessionMatch.Groups[1].Value
    $columns = $line.Split("`t")
    $cwdColumn = $columns | Where-Object { $_.StartsWith('cwd=') } | Select-Object -First 1
    if (-not $cwdColumn) { continue }
    $cwd = $cwdColumn.Substring(4)
    $source = $null
    foreach ($directory in $dirs) {
        $candidate = Join-Path $directory.FullName ($session + '.jsonl')
        if (Test-Path -LiteralPath $candidate) { $source = $candidate; break }
    }
    if (-not $source) { continue }
    $localStart = [DateTime]::ParseExact($columns[0], 'yyyy-MM-dd HH:mm:ss', [Globalization.CultureInfo]::InvariantCulture)
    $zone = [TimeZoneInfo]::FindSystemTimeZoneById('China Standard Time')
    $start = [TimeZoneInfo]::ConvertTimeToUtc([DateTime]::SpecifyKind($localStart, [DateTimeKind]::Unspecified), $zone)
    if ($cutoff -and $start -ge $cutoff) { continue }
    $durationColumn = $columns | Where-Object { $_ -match '^\d+s$' } | Select-Object -First 1
    if (-not $durationColumn) { continue }
    $end = $start.AddSeconds([int]$durationColumn.TrimEnd('s') + 3)
    $prompt = $null; $reply = $null; $requestedAt = $null; $returnedAt = $null; $model = $null
    foreach ($raw in [IO.File]::ReadLines($source, [Text.Encoding]::UTF8)) {
        try { $entry = $raw | ConvertFrom-Json } catch { continue }
        if (-not $entry.timestamp) { continue }
        $at = $(if ($entry.timestamp -is [DateTime]) { $entry.timestamp.ToUniversalTime() } else { ([DateTimeOffset]::Parse([string]$entry.timestamp)).UtcDateTime })
        if ($at -lt $start.AddSeconds(-1) -or $at -gt $end) { continue }
        if ($entry.type -eq 'user' -and $entry.message.content -is [string]) {
            if (-not $prompt) { $prompt = $entry.message.content; $requestedAt = $at }
        }
        if ($entry.type -eq 'assistant' -and $entry.message.stop_reason -eq 'end_turn') {
            $texts = @($entry.message.content | Where-Object { $_.type -eq 'text' } | ForEach-Object { $_.text })
            if ($texts.Count) { $reply = $texts -join "`n`n"; $returnedAt = $at; $model = $entry.message.model }
        }
    }
    if (-not $prompt -or -not $reply) { continue }
    $id = 'historical-gala-' + $session + '-' + $start.ToString('yyyyMMddHHmmss')
    $target = Join-Path $destination ($id + '.json')
    if (Test-Path -LiteralPath $target) {
        try {
            $existing = [IO.File]::ReadAllText($target, [Text.Encoding]::UTF8) | ConvertFrom-Json
            if ($existing.schema -eq 1 -and $existing.id -eq $id -and $existing.prompt -and $existing.reply) { continue }
        } catch { # An interrupted previous import can be rebuilt from the original transcript.
        }
    }
    $record = [ordered]@{
        schema = 1; id = $id; worker = 'claude-gala'; caller = '调用方未记录'; callerSessionId = $null
        project = $cwd; prompt = (Protect-DialogueText $prompt); startedAt = $requestedAt.ToString('o')
        updatedAt = $returnedAt.ToString('o'); finishedAt = $returnedAt.ToString('o'); status = 'returned'
        pid = 0; processStartedAt = $null; sessionId = $session; resume = $null; model = $model
        reply = (Protect-DialogueText $reply); error = $null; exitCode = 0; origin = 'historical'
    }
    Write-DialogueAtomicFile -Path $target -Text ($record | ConvertTo-Json -Depth 6)
    $imported++
}
Write-Output "已恢复 $imported 次真实调用的请求与最终回复；没有导入思考、工具输出或无法还原的记录"
