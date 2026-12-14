[CmdletBinding()]
param([switch]$NoOpen, [switch]$InstallOnly, [switch]$Update, [switch]$Restart, [switch]$AutoLaunch)
$ErrorActionPreference = 'Stop'
$exe = Join-Path $PSScriptRoot 'build\desktop\AgentWorkbench.exe'
if ($AutoLaunch) {
    function Invoke-LaunchGit {
        $result = & git -C $PSScriptRoot @args
        if ($LASTEXITCODE -ne 0) { throw 'Git 操作失败，请检查仓库、网络和访问权限。' }
        return $result
    }
    function Assert-LaunchSource {
        if ((Invoke-LaunchGit branch --show-current) -ne 'main') {
            throw '自动更新仅适用于 main，请先确认分支。未切换分支。'
        }
        $dirty = Invoke-LaunchGit status --porcelain --untracked-files=no
        $extra = Invoke-LaunchGit ls-files --others --exclude-standard -- desktop web/src web/public lib
        if ($dirty -or $extra) { throw '存在本地改动，请先保存并处理改动后重试。' }
    }
    $buildDir = [IO.Directory]::CreateDirectory((Join-Path $PSScriptRoot 'build'))
    try {
        $lock = [IO.File]::Open((Join-Path $buildDir.FullName 'launch.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
    } catch { throw '无法锁定启动目录，请检查是否已在更新或目录不可写。' }
    try {
        Assert-LaunchSource
        Write-Host '正在同步 origin/main ...'
        Invoke-LaunchGit fetch origin main
        $target = Invoke-LaunchGit rev-parse --verify FETCH_HEAD
        Invoke-LaunchGit merge-base --is-ancestor HEAD $target
        Invoke-LaunchGit merge --ff-only $target
        Assert-LaunchSource
        if ((Invoke-LaunchGit rev-parse HEAD) -ne $target) { throw '本地与远端提交不一致，已停止。' }
        $revision = $target.Substring(0, 8)
        Write-Host "已同步 main $revision，正在检查旧工作台 ..."
        $port = if ($env:AGENT_DIALOGUE_PORT) { [int]$env:AGENT_DIALOGUE_PORT } else { 4520 }
        $key = "AgentWorkbench-$port"
        $mutex = $null
        if ([Threading.Mutex]::TryOpenExisting("Local\$key", [ref]$mutex)) {
            $mutex.Dispose()
            # 检查同一条控制管道的服务端进程，防止关闭其他仓库的工作台。
            Add-Type -Name LaunchPipe -Namespace Workbench -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("kernel32.dll")]
public static extern bool GetNamedPipeServerProcessId(Microsoft.Win32.SafeHandles.SafePipeHandle handle, out uint pid);
'@
            $pipe = [IO.Pipes.NamedPipeClientStream]::new('.', $key, [IO.Pipes.PipeDirection]::InOut)
            try {
                $pipe.Connect(8000)
                $owner = [uint32]0
                if (![Workbench.LaunchPipe]::GetNamedPipeServerProcessId($pipe.SafePipeHandle, [ref]$owner)) {
                    throw '无法核实工作台进程，已停止。'
                }
                $old = Get-Process -Id $owner
                $null = $old.Handle
                if ($old.Path -ne $exe) { throw "端口 $port 对应其他目录的工作台，请先从其托盘彻底退出。" }
                $writer = [IO.StreamWriter]::new($pipe)
                $writer.WriteLine('--exit')
                $writer.Flush()
                $reply = [IO.StreamReader]::new($pipe).ReadLine()
                if ($reply -eq 'failed') { throw '退出已取消或被阻止，请检查任务、草稿或服务详情。' }
            } finally { $pipe.Dispose() }
            if (!$old.WaitForExit(5000)) { throw '原工作台仍在运行，请检查任务、草稿或托盘中的服务详情。' }
        }
        Write-Host '正在重建桌面程序 ...'
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $PSCommandPath -InstallOnly
        if ($LASTEXITCODE -ne 0) { throw '桌面构建失败，请检查安装环境.cmd 的体检报告和 NuGet 网络。' }
        Assert-LaunchSource
        if ((Invoke-LaunchGit rev-parse HEAD) -ne $target) { throw '构建期间提交已变化，请重试。' }
        Start-Process -FilePath $exe -ArgumentList "--update-open=$revision" -WorkingDirectory $PSScriptRoot
    } finally { $lock.Dispose() }
    return
}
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
