[CmdletBinding()]
param([switch]$NoOpen, [switch]$InstallOnly, [switch]$Update, [switch]$Restart)
$ErrorActionPreference = 'Stop'
$exe = Join-Path $PSScriptRoot 'build\desktop\AgentWorkbench.exe'
if ($InstallOnly -or !(Test-Path -LiteralPath $exe)) {
    $env:DOTNET_CLI_TELEMETRY_OPTOUT = '1'
    dotnet publish (Join-Path $PSScriptRoot 'desktop\AgentWorkbench.csproj') -c Release --no-self-contained -o (Split-Path $exe)
    if ($LASTEXITCODE -ne 0) { throw 'Desktop build failed. Check .NET 10 SDK and NuGet.' }
    $shortcut = Join-Path ([Environment]::GetFolderPath('Desktop')) 'AgentWorkbench.lnk'
    $shell = New-Object -ComObject WScript.Shell
    $link = $shell.CreateShortcut($shortcut)
    if (!(Test-Path -LiteralPath $shortcut) -or $link.TargetPath -eq $exe) {
        $link.TargetPath = $exe
        $link.WorkingDirectory = $PSScriptRoot
        $link.IconLocation = "$exe,0"
        $link.Save()
    } else { Write-Warning 'Existing shortcut retained.' }
}
if ($InstallOnly) { return }
$mode = if ($Update) { '--update' } elseif ($Restart) { '--restart' } elseif ($NoOpen) { '--background' } else { '--open' }
if ($NoOpen) {
    Start-Process -FilePath $exe -ArgumentList $mode -WorkingDirectory $PSScriptRoot -WindowStyle Hidden
} else {
    Start-Process -FilePath $exe -ArgumentList $mode -WorkingDirectory $PSScriptRoot -WindowStyle Normal
}
