# 由 Setup.ps1 调用，共用安装开关、命令查找和体检报告。
function Test-DesktopDotNet([string]$Option, [string]$Pattern) {
    $hostPath = Find-Cmd 'dotnet.exe' @("$env:ProgramW6432\dotnet\dotnet.exe")
    if (!$hostPath) { return $false }
    $x86 = [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')
    if ($x86 -and $hostPath.StartsWith("$x86\", 'OrdinalIgnoreCase')) { return $false }
    try {
        $lines = & $hostPath $Option 2>$null
        return ($LASTEXITCODE -eq 0 -and [bool](@($lines) -match $Pattern))
    } catch { return $false }
}

function Test-DesktopWebView {
    $client = 'Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
    $machine = if ([Environment]::Is64BitProcess) { 'HKLM:\SOFTWARE\WOW6432Node' } else { 'HKLM:\SOFTWARE' }
    foreach ($key in @("$machine\$client", "HKCU:\SOFTWARE\$client")) {
        $pv = Get-ItemPropertyValue -LiteralPath $key -Name pv -ErrorAction SilentlyContinue
        if (($pv -as [version]) -gt [version]'0.0.0.0') { return $true }
    }
    return $false
}

function Confirm-DesktopDependency([string]$Id, [string]$Label, [scriptblock]$Probe) {
    $ready = & $Probe
    if (!$ready -and !$CheckOnly -and !$SkipWinget) {
        $null = Try-WingetInstall $Id $Label
        $ready = & $Probe
    }
    if ($ready) {
        Add-Report 'ok' $Label '已安装'
    } else {
        Add-Report 'fail' $Label "未检测到可用版本，请安装 $Id 后重新打开终端并复查"
    }
}

if (![Environment]::Is64BitOperatingSystem -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64' -or $env:PROCESSOR_ARCHITECTURE -eq 'ARM64') {
    Add-Report 'fail' '桌面版' '需要 x64 Windows'
    return
}
Confirm-DesktopDependency 'Microsoft.DotNet.SDK.10' '.NET SDK 10+ (x64)' {
    Test-DesktopDotNet '--list-sdks' '^[1-9]\d+\.0\.\d+\s+\['
}
Confirm-DesktopDependency 'Microsoft.DotNet.DesktopRuntime.10' '.NET 10 Desktop Runtime (x64)' {
    Test-DesktopDotNet '--list-runtimes' '^Microsoft\.WindowsDesktop\.App 10\.0\.\d+\s+\['
}
Confirm-DesktopDependency 'Microsoft.EdgeWebView2Runtime' 'WebView2 Runtime' { Test-DesktopWebView }
