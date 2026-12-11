param([Parameter(Mandatory = $true)][string]$Prepared)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$fixture = Join-Path $root ('evidence\wrapper-test-' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Force -Path (Join-Path $fixture 'appdata\npm'), (Join-Path $fixture 'profile'), (Join-Path $fixture 'temp'), (Join-Path $fixture 'project')
$encoding = New-Object Text.UTF8Encoding $false
$copy = Join-Path $fixture 'claude-gala.ps1'
[IO.File]::WriteAllText($copy, [IO.File]::ReadAllText($Prepared, [Text.Encoding]::UTF8), (New-Object Text.UTF8Encoding $true))
$logger = Join-Path $PSScriptRoot 'DialogueLog.ps1'
[IO.File]::WriteAllText($logger, [IO.File]::ReadAllText($logger, [Text.Encoding]::UTF8), (New-Object Text.UTF8Encoding $true))
[IO.File]::WriteAllText((Join-Path $fixture 'appdata\npm\claude.cmd'), "@echo off`r`ntype `"%~dp0reply.json`"`r`n", $encoding)
$oldApp = $env:APPDATA; $oldProfile = $env:USERPROFILE; $oldTemp = $env:TEMP; $oldData = $env:AGENT_DIALOGUE_DATA
try {
    $env:APPDATA = Join-Path $fixture 'appdata'; $env:USERPROFILE = Join-Path $fixture 'profile'; $env:TEMP = Join-Path $fixture 'temp'; $env:AGENT_DIALOGUE_DATA = Join-Path $fixture 'data'
    $replyFile = Join-Path $fixture 'appdata\npm\reply.json'
    $session = [guid]::NewGuid().ToString()
    foreach ($case in @('success','model-error','bad-json')) {
        $content = $(if ($case -eq 'bad-json') { 'malformed fixture output' } else { @{ result = 'fixture reply'; session_id = $session; is_error = ($case -eq 'model-error'); total_cost_usd = 0 } | ConvertTo-Json -Compress })
        [IO.File]::WriteAllText($replyFile, $content, $encoding)
        $output = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $copy -Dir (Join-Path $fixture 'project') "fixture request $case" 2>&1 | Out-String
        $exitCode = $LASTEXITCODE
        $entryFile = Get-ChildItem -LiteralPath (Join-Path $fixture 'data\calls') -Filter '*.json' | Sort-Object LastWriteTime -Descending | Select-Object -First 1
        $entry = [IO.File]::ReadAllText($entryFile.FullName, [Text.Encoding]::UTF8) | ConvertFrom-Json
        $expectedExit = $(if ($case -eq 'success') { 0 } else { 1 })
        if ($exitCode -ne $expectedExit -or $entry.exitCode -ne $expectedExit -or $entry.status -eq 'running') { throw "FAILED: $case exit/state mismatch: $output" }
        if ($case -ne 'bad-json' -and ($output -notmatch 'fixture reply' -or $entry.reply -ne 'fixture reply')) { throw "FAILED: $case reply changed" }
        if ($entry.prompt -ne "fixture request $case") { throw 'FAILED: prompt changed' }
        Write-Output "PASS: Windows PowerShell 5.1 wrapper $case preserves exit, output, prompt and final record"
    }
    Write-Output "RESULT: 3 wrapper cases passed; local fake executable only; $fixture"
} finally { $env:APPDATA = $oldApp; $env:USERPROFILE = $oldProfile; $env:TEMP = $oldTemp; $env:AGENT_DIALOGUE_DATA = $oldData }
