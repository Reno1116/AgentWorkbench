[CmdletBinding()]
param([switch]$NoOpen)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$url = 'http://127.0.0.1:4520'
$running = $false
try {
    $health = Invoke-RestMethod -Uri ($url + '/api/health') -TimeoutSec 2
    if ($health.app -eq 'agent-dialogue') { $running = $true }
    else { throw '端口 4520 已由其他程序使用' }
} catch {
    if ($_.Exception.Message -match '已由其他程序') { throw }
    $listener = Get-NetTCPConnection -LocalPort 4520 -State Listen -ErrorAction SilentlyContinue
    if ($listener) { throw '端口 4520 已由其他程序使用或现有服务无响应，请先核对' }
}
if (-not $running) {
    $node = (Get-Command node.exe -ErrorAction Stop).Source
    $data = Join-Path $root 'data'
    $null = New-Item -ItemType Directory -Force -Path $data
    $process = Start-Process -FilePath $node -ArgumentList ('"' + (Join-Path $root 'server.mjs') + '"') -WorkingDirectory $root -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $data 'server.out.log') -RedirectStandardError (Join-Path $data 'server.err.log')
    for ($attempt = 0; $attempt -lt 30; $attempt++) {
        Start-Sleep -Milliseconds 200
        try { $health = Invoke-RestMethod -Uri ($url + '/api/health') -TimeoutSec 1; if ($health.app -eq 'agent-dialogue') { $running = $true; break } } catch {}
        if ($process.HasExited) { break }
    }
    if (-not $running) { throw ('未能启动协作对话，请查看 ' + (Join-Path $data 'server.err.log')) }
    [IO.File]::WriteAllText((Join-Path $data 'server.pid'), [string]$process.Id)
}
if (-not $NoOpen) {
    $edge = Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe'
    if (Test-Path -LiteralPath $edge) { Start-Process -FilePath $edge -ArgumentList ('--app=' + $url) -WindowStyle Normal }
    else { Start-Process $url }
}
Write-Output $url
