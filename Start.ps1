[CmdletBinding()]
param([switch]$NoOpen)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$data = Join-Path $root 'data'
$pidFile = Join-Path $data 'server.pid'
$url = 'http://127.0.0.1:4520'
$isSelf = $false
try {
    $health = Invoke-RestMethod -Uri ($url + '/api/health') -TimeoutSec 2
    if ($health.app -eq 'agent-dialogue') { $isSelf = $true }
    else { throw '端口 4520 已由其他程序使用' }
} catch {
    if ($_.Exception.Message -match '已由其他程序') { throw }
}
$oldPids = @()
if ($isSelf) {
    $oldPids += @(Get-NetTCPConnection -LocalPort 4520 -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique)
}
if (Test-Path -LiteralPath $pidFile) {
    $rawPid = ([IO.File]::ReadAllText($pidFile)).Trim()
    $savedPid = 0
    if ([int]::TryParse($rawPid, [ref]$savedPid)) {
        $proc = Get-Process -Id $savedPid -ErrorAction SilentlyContinue
        if ($proc -and $proc.ProcessName -eq 'node') { $oldPids += $savedPid }
    }
}
$oldPids = @($oldPids | Where-Object { $_ -gt 0 } | Select-Object -Unique)
if ($oldPids.Count -gt 0) {
    foreach ($oldPid in $oldPids) {
        Stop-Process -Id $oldPid -Force -ErrorAction SilentlyContinue
    }
    for ($wait = 0; $wait -lt 30; $wait++) {
        $stillListening = Get-NetTCPConnection -LocalPort 4520 -State Listen -ErrorAction SilentlyContinue
        if (-not $stillListening) { break }
        Start-Sleep -Milliseconds 100
    }
    Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
}
$listener = Get-NetTCPConnection -LocalPort 4520 -State Listen -ErrorAction SilentlyContinue
if ($listener) { throw '端口 4520 已由其他程序使用或现有服务无响应，请先核对' }
$node = (Get-Command node.exe -ErrorAction Stop).Source
$null = New-Item -ItemType Directory -Force -Path $data
$process = Start-Process -FilePath $node -ArgumentList ('"' + (Join-Path $root 'server.mjs') + '"') -WorkingDirectory $root -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $data 'server.out.log') -RedirectStandardError (Join-Path $data 'server.err.log')
$running = $false
for ($attempt = 0; $attempt -lt 30; $attempt++) {
    Start-Sleep -Milliseconds 200
    try { $health = Invoke-RestMethod -Uri ($url + '/api/health') -TimeoutSec 1; if ($health.app -eq 'agent-dialogue') { $running = $true; break } } catch {}
    if ($process.HasExited) { break }
}
if (-not $running) { throw ('未能启动协作对话，请查看 ' + (Join-Path $data 'server.err.log')) }
[IO.File]::WriteAllText($pidFile, [string]$process.Id)
if (-not $NoOpen) {
    $edge = Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe'
    if (Test-Path -LiteralPath $edge) {
        $edgeArgs = $null
        try {
            $edgeUserData = Join-Path $env:LOCALAPPDATA 'Microsoft\Edge\User Data'
            if (Test-Path -LiteralPath $edgeUserData) {
                $appDirs = Get-ChildItem -Path $edgeUserData -Directory -ErrorAction SilentlyContinue | ForEach-Object {
                    $profileDir = $_.Name
                    $webAppsDir = Join-Path $_.FullName 'Web Applications'
                    if (Test-Path -LiteralPath $webAppsDir) {
                        Get-ChildItem -Path $webAppsDir -Directory -Filter '_crx_*' -ErrorAction SilentlyContinue | Where-Object {
                            Test-Path -Path (Join-Path $_.FullName '*AgentWorkbench*.ico')
                        } | ForEach-Object {
                            [PSCustomObject]@{ Profile = $profileDir; AppId = $_.Name.Substring(5) }
                        }
                    }
                } | Select-Object -First 1
                if ($appDirs) {
                    $edgeArgs = @("--profile-directory=$($appDirs.Profile)", "--app-id=$($appDirs.AppId)")
                }
            }
        } catch {}
        if ($edgeArgs) { Start-Process -FilePath $edge -ArgumentList $edgeArgs -WindowStyle Normal }
        else { Start-Process -FilePath $edge -ArgumentList ('--app=' + $url) -WindowStyle Normal }
    }
    else { Start-Process $url }
}
Write-Output $url
