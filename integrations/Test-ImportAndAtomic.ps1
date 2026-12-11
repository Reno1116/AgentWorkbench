$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'AtomicFile.ps1')
$fixture = Join-Path (Split-Path -Parent $PSScriptRoot) ('evidence\import-test-' + [guid]::NewGuid().ToString('N'))
$profile = Join-Path $fixture 'profile'
$data = Join-Path $fixture 'data'
$transcripts = Join-Path $profile '.claude\projects\fixture'
$logFolder = Join-Path $profile '.local\state\claude-gala'
$null = New-Item -ItemType Directory -Force -Path $transcripts,$logFolder,$data
$session = [guid]::NewGuid().ToString()
$newSession = [guid]::NewGuid().ToString()
$lines = @()
foreach ($entry in @(@{id=$session;local='2026-11-30 14:20:01';utc='2026-11-30T06:20:01Z'},@{id=$newSession;local='2026-12-02 12:00:00';utc='2026-12-02T04:00:00Z'})) {
    $time = [DateTimeOffset]::Parse($entry.utc)
    $request = @{type='user';timestamp=$entry.utc;message=@{content='fixture request'}} | ConvertTo-Json -Depth 5 -Compress
    $reply = @{type='assistant';timestamp=$time.AddSeconds(1).ToString('o');message=@{stop_reason='end_turn';model='fixture';content=@(@{type='text';text='fixture reply'},@{type='thinking';thinking='DO NOT IMPORT'})}} | ConvertTo-Json -Depth 6 -Compress
    Write-DialogueAtomicFile -Path (Join-Path $transcripts ($entry.id + '.jsonl')) -Text ($request + "`n" + $reply)
    $lines += "$($entry.local)`trc=0`t2s`tsession=$($entry.id)`tcwd=D:\Fixture`tfixture request"
}
Write-DialogueAtomicFile -Path (Join-Path $logFolder 'calls.log') -Text ($lines -join "`n")
Write-DialogueAtomicFile -Path (Join-Path $data 'integrations.json') -Text '{"installedAt":"2026-12-02T00:00:00Z"}'
& (Join-Path $PSScriptRoot 'Import-GalaHistory.ps1') -ProfileDir $profile -DataRoot $data
$files = @(Get-ChildItem -LiteralPath (Join-Path $data 'calls') -Filter '*.json')
if ($files.Count -ne 1) { throw 'Import did not respect installation cutoff' }
$raw = [IO.File]::ReadAllText($files[0].FullName)
if ($raw.Contains('DO NOT IMPORT')) { throw 'Private reasoning leaked' }
Write-Output 'PASS: pre-install history only, no live duplicate and no private reasoning'
[IO.File]::WriteAllText($files[0].FullName, 'broken fixture')
& (Join-Path $PSScriptRoot 'Import-GalaHistory.ps1') -ProfileDir $profile -DataRoot $data
$restored = [IO.File]::ReadAllText($files[0].FullName) | ConvertFrom-Json
if ($restored.reply -ne 'fixture reply') { throw 'Corrupt import did not recover' }
Write-Output 'PASS: corrupt interrupted import rebuilt atomically'
& (Join-Path $PSScriptRoot 'Import-GalaHistory.ps1') -ProfileDir $profile -DataRoot $data
if (@(Get-ChildItem -LiteralPath (Join-Path $data 'calls') -Filter '*.json').Count -ne 1) { throw 'Duplicate imported history' }
Write-Output 'PASS: repeat import is idempotent'
$target = Join-Path $fixture 'atomic.txt'
Write-DialogueAtomicFile -Path $target -Text 'original'
(Get-Item -LiteralPath $target).IsReadOnly = $true
try {
    $failed = $false
    try { Write-DialogueAtomicFile -Path $target -Text 'replacement' } catch { $failed = $true }
    if (-not $failed -or [IO.File]::ReadAllText($target) -ne 'original') { throw 'Failed replace did not preserve original' }
} finally { (Get-Item -LiteralPath $target).IsReadOnly = $false }
Write-DialogueAtomicFile -Path $target -Text 'replacement' -Bom
if ([IO.File]::ReadAllText($target) -ne 'replacement' -or @(Get-ChildItem -LiteralPath $fixture -Filter '*.tmp').Count) { throw 'Atomic replacement incomplete' }
Write-Output "PASS: failed replace preserves original; successful replace leaves no temporary fragments; $fixture"
