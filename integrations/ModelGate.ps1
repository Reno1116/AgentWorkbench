[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('claude-gala', 'claude-me', 'codex-gala', 'codex-me')]
    [string]$Wrapper,
    [string]$Project,
    [string]$Task,
    [guid]$RequestId = [guid]::NewGuid()
)

$ErrorActionPreference = 'Stop'
$channel = if ($Wrapper -eq 'codex-me') { 'codex' } else { $Wrapper.ToLowerInvariant() }
$reason = 'gate_unavailable'
try {
    if (-not $Project) { $Project = (Get-Location).ProviderPath }
    elseif (-not [IO.Path]::IsPathRooted($Project)) { $Project = Join-Path (Get-Location).ProviderPath $Project }
    $Project = [IO.Path]::GetFullPath($Project)
    $request = @{
        channel = $channel; entrypoint = $Wrapper.ToLowerInvariant(); requestId = $RequestId.ToString()
        project = $Project; task = $Task
    } | ConvertTo-Json -Compress
    $node = Get-Command node.exe -CommandType Application -ErrorAction Stop
    $OutputEncoding = [Text.Encoding]::ASCII
    $encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($request))
    $result = $encoded | & $node.Source --no-warnings (Join-Path $PSScriptRoot 'broco-gate.mjs') 2>$null
    if ($LASTEXITCODE -eq 0) {
        $decision = $result | ConvertFrom-Json
        if ($decision.allowed -is [bool] -and $decision.allowed) {
            Write-Output 'AgentDialogueGate/1:allow'
            exit 0
        }
        if ($decision.reason -in @('channel_disabled', 'override_unavailable', 'corrupted', 'storage_unavailable')) {
            $reason = $decision.reason
        }
    }
} catch {}

$detail = switch ($reason) {
    'channel_disabled' { '通道已关闭。' }
    'override_unavailable' { '临时票据不可用。' }
    'corrupted' { '请先修复 data/model-gates.json。' }
    'storage_unavailable' { '请先恢复门禁票据存储。' }
    default { '请先恢复门禁模块。' }
}
[Console]::Error.WriteLine("[AgentDialogue gate] channel=$channel reason=$reason request=$RequestId。${detail}可在协作对话的对应通道点击「临时放行 · 仅下一次」后重试。")
if ($reason -in @('channel_disabled', 'override_unavailable')) { exit 73 }
exit 74
