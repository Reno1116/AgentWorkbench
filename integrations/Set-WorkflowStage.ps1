# Records which of the 6 workflow stages the orchestrating session is in. Local-only; compatible with PS 5.1.
# Writes <DataRoot>\workflows\<sessionId>.json atomically. Never touches calls, callers or any CLI entry point.
# This file is kept ASCII-only so that Windows PowerShell 5.1 parses it identically with or without a BOM.
[CmdletBinding()]
param(
    [string]$SessionId,
    [Parameter(Mandatory = $true)][ValidateRange(1, 6)][int]$Stage,
    [ValidateSet('active', 'waiting_user', 'done', 'blocked')][string]$Status = 'active',
    [string]$Title,
    [string]$Summary,
    [string]$Project,
    [string]$Caller,
    [string]$DataRoot
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'AtomicFile.ps1')
. (Join-Path $PSScriptRoot 'DialogueLog.ps1')

function ConvertTo-WorkflowTime {
    # PowerShell 6+ turns ISO strings into DateTime while reading JSON; 5.1 keeps them as text.
    param($Value)
    if ($null -eq $Value) { return $null }
    if ($Value -is [DateTime]) { return $Value.ToUniversalTime().ToString('o') }
    if ($Value -is [DateTimeOffset]) { return $Value.UtcDateTime.ToString('o') }
    $textValue = [string]$Value
    if ([string]::IsNullOrWhiteSpace($textValue)) { return $null }
    return $textValue
}
function Get-WorkflowText {
    param($Value)
    if ($null -eq $Value) { return $null }
    $textValue = [string]$Value
    if ([string]::IsNullOrWhiteSpace($textValue)) { return $null }
    return $textValue
}

$sessionSource = 'explicit'
if ([string]::IsNullOrWhiteSpace($SessionId)) {
    if (-not [string]::IsNullOrWhiteSpace($env:ANTIGRAVITY_CONVERSATION_ID)) { $SessionId = $env:ANTIGRAVITY_CONVERSATION_ID; $sessionSource = 'antigravity' }
    elseif (-not [string]::IsNullOrWhiteSpace($env:CODEX_THREAD_ID)) { $SessionId = $env:CODEX_THREAD_ID; $sessionSource = 'codex' }
}
if ([string]::IsNullOrWhiteSpace($SessionId)) {
    [Console]::Error.WriteLine('Set-WorkflowStage: no session id. Pass -SessionId, or set ANTIGRAVITY_CONVERSATION_ID / CODEX_THREAD_ID. Nothing was written.')
    exit 2
}
$SessionId = $SessionId.Trim()

if ([string]::IsNullOrWhiteSpace($DataRoot)) {
    if (-not [string]::IsNullOrWhiteSpace($env:AGENT_DIALOGUE_DATA)) { $DataRoot = $env:AGENT_DIALOGUE_DATA }
    else { $DataRoot = Join-Path (Split-Path -Parent $PSScriptRoot) 'data' }
}

$safeName = [regex]::Replace($SessionId, '[^A-Za-z0-9._-]', '_')
if ($safeName.Length -gt 120) { $safeName = $safeName.Substring(0, 120) }
$folder = Join-Path $DataRoot 'workflows'
$path = Join-Path $folder ($safeName + '.json')
$null = [IO.Directory]::CreateDirectory($folder)

$previous = $null
if ([IO.File]::Exists($path)) {
    # An unreadable previous file is replaced by a fresh record instead of blocking the checkpoint.
    try { $previous = [IO.File]::ReadAllText($path, [Text.Encoding]::UTF8).TrimStart([char]0xFEFF) | ConvertFrom-Json } catch { $previous = $null }
    if ($null -ne $previous -and $previous.schema -ne 1) { $previous = $null }
    if ($null -ne $previous -and (Get-WorkflowText $previous.sessionId) -and ([string]$previous.sessionId).Trim() -ne $SessionId) {
        [Console]::Error.WriteLine("Set-WorkflowStage: $path already belongs to another session id. Nothing was written.")
        exit 3
    }
}

$now = [DateTime]::UtcNow.ToString('o')
$startedAt = $now
$oldTitle = $null; $oldProject = $null; $oldCaller = $null
$history = New-Object System.Collections.ArrayList
if ($null -ne $previous) {
    $oldStarted = ConvertTo-WorkflowTime $previous.startedAt
    if ($oldStarted) { $startedAt = $oldStarted }
    $oldTitle = Get-WorkflowText $previous.title
    $oldProject = Get-WorkflowText $previous.project
    $oldCaller = Get-WorkflowText $previous.caller
    foreach ($entry in @($previous.history)) {
        if ($null -eq $entry) { continue }
        $null = $history.Add([ordered]@{
            stage = [int]$entry.stage; status = [string]$entry.status
            summary = (Get-WorkflowText $entry.summary); at = (ConvertTo-WorkflowTime $entry.at)
        })
    }
}

if ([string]::IsNullOrWhiteSpace($Caller)) {
    if ($sessionSource -eq 'antigravity') { $Caller = 'Antigravity' }
    elseif ($sessionSource -eq 'codex') { $Caller = 'Codex' }
    elseif ($oldCaller) { $Caller = $oldCaller }
    else { $Caller = 'Antigravity' }
}

$titleText = $(if ([string]::IsNullOrWhiteSpace($Title)) { $oldTitle } else { Protect-DialogueText $Title })
$projectText = $(if ([string]::IsNullOrWhiteSpace($Project)) { $oldProject } else { $Project })
$summaryText = $(if ([string]::IsNullOrWhiteSpace($Summary)) { $null } else { Protect-DialogueText $Summary })

$null = $history.Add([ordered]@{ stage = $Stage; status = $Status; summary = $summaryText; at = $now })
while ($history.Count -gt 50) { $history.RemoveAt(0) }

$record = [ordered]@{
    schema = 1; sessionId = $SessionId; caller = $Caller; title = $titleText; project = $projectText
    stage = $Stage; stageStatus = $Status; summary = $summaryText
    startedAt = $startedAt; updatedAt = $now; history = $history.ToArray()
}
$json = ConvertTo-Json -InputObject $record -Depth 6 -Compress
Write-DialogueAtomicFile -Path $path -Text $json
Write-Output $path
