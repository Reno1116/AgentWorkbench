$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$tempBase = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
$sandbox = Join-Path $tempBase ('agent-dialogue-gate-' + [guid]::NewGuid().ToString('N'))
$fixture = Join-Path $sandbox "门禁 O'Brien"
$bin = Join-Path $fixture 'bin'
$integrationDir = Join-Path $fixture 'integrations'
$data = Join-Path $fixture 'data'
$broco = Join-Path $fixture 'broco\bin\broco'
$trace = Join-Path $fixture 'worker-starts.txt'
$installer = Join-Path $integrationDir 'Install.ps1'
$fixtureScript = Join-Path $fixture 'model-gate-fixture.mjs'
$config = Join-Path $data 'model-gates.json'
$registry = Join-Path $data 'integrations.json'
$utf8 = New-Object Text.UTF8Encoding $false
$bom = New-Object Text.UTF8Encoding $true
$checks = 0

function Assert-True([bool]$Condition, [string]$Label) {
    if (-not $Condition) { throw "FAILED: $Label" }
    $script:checks++
    Write-Output "PASS: $Label"
}

function Run-Local([string]$Executable, [string[]]$Arguments, [int]$Expected = 0) {
    $ErrorActionPreference = 'Continue'
    $output = ((& $Executable @Arguments 2>&1 | ForEach-Object { $_.ToString() }) -join "`n").Trim()
    if ($LASTEXITCODE -ne $Expected) { throw "Expected exit $Expected, got $LASTEXITCODE. $output" }
    return $output
}

function Install-Fixture([string[]]$Extra, [int]$Expected = 0) {
    Run-Local powershell.exe (@('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $installer, '-BinDir', $bin, '-BrocoPath', $broco) + $Extra) $Expected
}

function Start-Wrapper([string]$Name, [int]$Expected, [string[]]$Extra = @()) {
    Run-Local powershell.exe (@('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $bin "$Name.ps1"), '-Dir', $fixture) + $Extra) $Expected
}

function Hashes([string[]]$Paths) {
    return (($Paths | ForEach-Object { (Get-FileHash -Algorithm SHA256 -LiteralPath $_).Hash }) -join ',')
}

$environment = @{
    AGENT_DIALOGUE_DATA = $data
    AGENT_DIALOGUE_FIXTURE = $fixture
    AGENT_DIALOGUE_FIXTURE_TRACE = $trace
    USERPROFILE = $fixture
    APPDATA = $fixture
}
$previous = @{}
try {
    $null = New-Item -ItemType Directory -Force -Path $bin, $integrationDir, (Join-Path $fixture 'lib'), $data
    foreach ($name in $environment.Keys) {
        $previous[$name] = [Environment]::GetEnvironmentVariable($name)
        [Environment]::SetEnvironmentVariable($name, $environment[$name])
    }
    foreach ($file in 'Install.ps1', 'ModelGate.ps1', 'broco-gate.mjs', 'DialogueLog.ps1', 'broco-observer.mjs') {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot $file) -Destination $integrationDir
    }
    Copy-Item -LiteralPath (Join-Path $root 'lib\gates.mjs') -Destination (Join-Path $fixture 'lib')
    Copy-Item -LiteralPath (Join-Path $root 'test\model-gate-fixture.mjs') -Destination $fixtureScript
    $null = Run-Local node.exe @('--no-warnings', $fixtureScript, 'build')

    $channels = [ordered]@{ 'claude-gala' = 'claude-gala'; 'claude-me' = 'claude-me'; 'codex-gala' = 'codex-gala'; 'codex-me' = 'codex' }
    $wrapperBody = @'
[CmdletBinding()]
param([string]$Dir, [string]$Resume)
__LOG__
& node.exe (Join-Path $Dir 'fake-worker.mjs') '__NAME__'
$fixtureExit = $LASTEXITCODE
__COMPLETE__
exit $fixtureExit
'@
    $legacy = @'
# AgentDialogue begin: existing logging
. '__LOGGER__'
$dialogueCall = Start-AgentDialogueCall -Worker 'claude-me' -Project $Dir -Prompt 'fixture prompt'
# AgentDialogue end
'@
    $legacy = $legacy.Replace('__LOGGER__', (Join-Path $integrationDir 'DialogueLog.ps1').Replace("'", "''"))
    foreach ($name in $channels.Keys) {
        $body = $wrapperBody.Replace('__NAME__', $name)
        if ($name -eq 'claude-me') {
            $body = $body.Replace('__LOG__', $legacy).Replace('__COMPLETE__', 'Complete-AgentDialogueCall -Call $dialogueCall -Reply "fixture reply" -ExitCode $fixtureExit')
            [IO.File]::WriteAllText((Join-Path $bin "$name.ps1"), ($body -replace '\r?\n', "`r`n"), $bom)
        } else {
            [IO.File]::WriteAllText((Join-Path $bin "$name.ps1"), $body.Replace('__LOG__', '').Replace('__COMPLETE__', ''), $utf8)
        }
    }
    [IO.File]::WriteAllText($registry, '{"schema":1,"installedAt":"2026-12-01T01:02:03Z","workers":{"claude-me":true}}', $utf8)
    $paths = @($channels.Keys | ForEach-Object { Join-Path $bin "$_.ps1" })
    $paths += $broco, (Join-Path $fixture 'broco\lib\crew.mjs'), (Join-Path $fixture 'broco\lib\cli.mjs'), (Join-Path $fixture 'broco\lib\runner-main.mjs'), $registry
    $originals = Hashes $paths

    $null = Install-Fixture @('-PrepareOnly')
    $prepared = (Get-ChildItem -LiteralPath (Join-Path $data 'integration-backups') -File -Recurse -Filter installation.json).FullName
    $plan = [IO.File]::ReadAllText($prepared, $utf8) | ConvertFrom-Json
    Assert-True ((Hashes $paths) -eq $originals -and $plan.preparedOnly) 'PrepareOnly leaves every entry and the registry unchanged'
    Assert-True (@($plan.backups.PSObject.Properties).Count -eq 8) 'prepared manifest covers four wrappers and every broco hook'
    $null = Install-Fixture @('-Rollback', '-ManifestPath', $prepared) 1
    Assert-True ((Hashes $paths) -eq $originals) 'a prepared-only manifest cannot roll back a deployment'

    $null = Install-Fixture
    $active = [IO.File]::ReadAllText($registry, $utf8) | ConvertFrom-Json
    $installed = Hashes $paths
    $loggedWrapper = [IO.File]::ReadAllText((Join-Path $bin 'claude-me.ps1'), $utf8)
    Assert-True ($installed -ne $originals -and $active.firstInstalledAt -eq '2026-12-01T01:02:03Z' -and $active.workers.'claude-me') 'installation preserves prior registration time and legacy logging'
    Assert-True ([regex]::Matches($loggedWrapper, '# AgentDialogue begin').Count -eq 1 -and [regex]::Matches($loggedWrapper, '# AgentDialogue gate begin').Count -eq 1) 'legacy logger and gate both appear once'
    $null = Install-Fixture
    Assert-True ((Hashes $paths) -eq $installed -and @(Get-ChildItem -LiteralPath (Join-Path $data 'integration-backups') -Directory).Count -eq 2) 'reinstallation is byte-for-byte idempotent'

    foreach ($name in $channels.Keys) {
        $channel = $channels[$name]
        $null = Run-Local node.exe @('--no-warnings', $fixtureScript, 'set', $channel, 'false')
        $denied = Start-Wrapper $name 73
        if ($denied -notmatch "channel=$channel reason=channel_disabled request=[0-9a-f-]{36}" -or $denied -notmatch '临时放行') {
            throw "FAILED: $name returned unexpected gate diagnostics. $denied"
        }
        Assert-True $true "$name returns the channel, reason, request ID and one-shot guidance"
    }
    Assert-True ((Get-Item -LiteralPath $trace).Length -eq 0 -and -not (Test-Path -LiteralPath (Join-Path $data 'calls'))) 'disabled wrappers start no model child and append no dialogue log'

    $null = Run-Local node.exe @('--no-warnings', $fixtureScript, 'issue', 'claude-me')
    $allowed = Start-Wrapper 'claude-me' 0
    $null = Start-Wrapper 'claude-me' 73
    $call = Get-ChildItem -LiteralPath (Join-Path $data 'calls') -File -Filter '*.json'
    $record = [IO.File]::ReadAllText($call.FullName, $utf8) | ConvertFrom-Json
    Assert-True ($allowed -eq 'fixture reply' -and [IO.File]::ReadAllLines($trace).Count -eq 1 -and $record.reply -eq 'fixture reply' -and $record.status -eq 'returned') 'one override starts one child and preserves its reply and legacy log'

    $null = Run-Local node.exe @('--no-warnings', $fixtureScript, 'issue', 'codex-gala', $fixture, 'fixture-task')
    $policy = [IO.File]::ReadAllBytes($config)
    $invalidPolicy = '{"schema":1,"revision":1,"updatedAt":"2026-12-03T00:00:00Z","channels":{"codex-gala":"true"}}'
    foreach ($invalid in '{bad JSON', $invalidPolicy) {
        [IO.File]::WriteAllText($config, $invalid, $utf8)
        $denied = Start-Wrapper 'codex-gala' 74 @('-Resume', 'fixture-task')
        if ($denied -notmatch 'channel=codex-gala reason=corrupted request=[0-9a-f-]{36}' -or [IO.File]::ReadAllText($config, $utf8) -ne $invalid) {
            throw 'FAILED: bad policy was not rejected and preserved'
        }
    }
    Assert-True ([IO.File]::ReadAllLines($trace).Count -eq 1) 'invalid JSON and schema block the worker even with a valid ticket'
    [IO.File]::WriteAllBytes($config, $policy)
    $null = Start-Wrapper 'codex-gala' 73 @('-Resume', 'other-task')
    $null = Start-Wrapper 'codex-gala' 0 @('-Resume', 'fixture-task')
    $null = Start-Wrapper 'codex-gala' 73 @('-Resume', 'fixture-task')
    Assert-True ([IO.File]::ReadAllLines($trace).Count -eq 2) 'the matching task can spend its ticket once after policy repair'

    $brocoResults = Run-Local node.exe @('--no-warnings', $fixtureScript, 'exercise')
    Write-Output $brocoResults
    Assert-True ($brocoResults -match 'PASS: dequeue') 'broco worker and queue fixture completed'

    $plan = [IO.File]::ReadAllText($active.manifestPath, $utf8) | ConvertFrom-Json
    $changedPath = Join-Path $bin 'codex-me.ps1'
    $installedBytes = [IO.File]::ReadAllBytes($changedPath)
    [IO.File]::AppendAllText($changedPath, "`n# independent user edit", $utf8)
    $withUserEdit = Hashes $paths
    $null = Install-Fixture @('-Rollback') 1
    Assert-True ((Hashes $paths) -eq $withUserEdit) 'rollback leaves the whole installation intact when an entry has a user edit'
    [IO.File]::WriteAllBytes($changedPath, $installedBytes)
    $backup = $plan.backups.'claude-gala'.original
    $backupBytes = [IO.File]::ReadAllBytes($backup)
    [IO.File]::AppendAllText($backup, "`n# damaged backup", $utf8)
    $null = Install-Fixture @('-Rollback') 1
    Assert-True ((Hashes $paths) -eq $installed) 'rollback verifies the hash of the saved original'
    [IO.File]::WriteAllBytes($backup, $backupBytes)
    $null = Install-Fixture @('-Rollback')
    Assert-True ((Hashes $paths) -eq $originals) 'rollback restores the exact original bytes of all entries and the registry'

    $null = Start-Wrapper 'codex-me' 0
    Assert-True ([IO.File]::ReadAllLines($trace).Count -eq 6) 'the restored wrapper runs with its original behavior'
    Write-Output "RESULT: $checks checks passed; isolated wrapper and broco fixtures only"
} finally {
    foreach ($name in $previous.Keys) { [Environment]::SetEnvironmentVariable($name, $previous[$name]) }
    if (Test-Path -LiteralPath $sandbox) {
        $resolved = (Resolve-Path -LiteralPath $sandbox).ProviderPath
        if ($resolved -eq $sandbox -and (Split-Path -Parent $resolved) -eq $tempBase) {
            Remove-Item -LiteralPath $resolved -Recurse -Force
        }
    }
}
