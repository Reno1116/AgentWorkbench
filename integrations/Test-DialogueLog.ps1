$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'DialogueLog.ps1')
$testRoot = Join-Path (Split-Path -Parent $PSScriptRoot) ('evidence\logger-test-' + [guid]::NewGuid().ToString('N'))
$previousData = $env:AGENT_DIALOGUE_DATA
$env:AGENT_DIALOGUE_DATA = $testRoot
$checks = 0
function Assert-True([bool]$Condition, [string]$Label) {
    if (-not $Condition) { throw "FAILED: $Label" }
    $script:checks++
    Write-Output "PASS: $Label"
}
try {
    $call = Start-AgentDialogueCall -Worker 'claude-gala' -Project 'D:\测试项目' -Prompt '任务原文：阅读接口并回复。' -Model 'fixture'
    $record = [IO.File]::ReadAllText($call.File, [Text.Encoding]::UTF8) | ConvertFrom-Json
    Assert-True ($record.status -eq 'running' -and $record.prompt -eq '任务原文：阅读接口并回复。') 'start preserves Chinese prompt and running state'
    Assert-True ($record.pid -eq $PID -and $record.processStartedAt) 'process identity recorded'
    $session = [guid]::NewGuid().ToString()
    Complete-AgentDialogueCall -Call $call -Reply '原始回复，未验收' -SessionId $session
    $record = [IO.File]::ReadAllText($call.File, [Text.Encoding]::UTF8) | ConvertFrom-Json
    Assert-True ($record.status -eq 'returned' -and $record.reply -eq '原始回复，未验收' -and $record.sessionId -eq $session -and $record.finishedAt) 'reply stored as returned, not accepted'
    Close-AgentDialogueCall $call
    Assert-True ($call.Record.status -eq 'returned') 'finally preserves a known completion'
    $resume = Start-AgentDialogueCall -Worker 'claude-me' -Project 'D:\测试项目' -Prompt '请再检查边界' -Resume $session
    Complete-AgentDialogueCall -Call $resume -Reply '继续的回复'
    Assert-True ($resume.Record.resume -eq $session -and $resume.Record.sessionId -eq $session) 'resume identity retained'
    $failed = Start-AgentDialogueCall -Worker 'claude-gala' -Project 'D:\测试项目' -Prompt '故障样本'
    Complete-AgentDialogueCall -Call $failed -ExitCode 1 -ErrorText 'fixture transport failure'
    Assert-True ($failed.Record.status -eq 'error' -and $failed.Record.exitCode -eq 1) 'failure remains failure'
    $aborted = Start-AgentDialogueCall -Worker 'claude-me' -Project 'D:\测试项目' -Prompt '中断样本'
    Close-AgentDialogueCall $aborted
    Assert-True ($aborted.Record.status -eq 'interrupted' -and $aborted.Record.error -match '未知') 'interruption remains unknown'
    $empty = Start-AgentDialogueCall -Worker 'claude-gala' -Project 'D:\测试项目' -Prompt 'empty response'
    Complete-AgentDialogueCall -Call $empty -Reply ' ' -ExitCode 0
    Assert-True ($empty.Record.status -eq 'unknown') 'empty success output is not an accepted reply'
    $missingCode = Start-AgentDialogueCall -Worker 'claude-me' -Project 'D:\测试项目' -Prompt 'missing exit code'
    Complete-AgentDialogueCall -Call $missingCode -Reply 'text' -ExitCode $null
    Assert-True ($missingCode.Record.status -eq 'unknown') 'missing exit code is not coerced to success'
    $warning = Start-AgentDialogueCall -Worker 'claude-me' -Project 'D:\测试项目' -Prompt 'stderr notice'
    Complete-AgentDialogueCall -Call $warning -Reply 'actual reply' -ErrorText 'non-error SSH notice' -ExitCode 0
    Assert-True ($warning.Record.status -eq 'returned' -and $null -eq $warning.Record.error) 'successful stderr notice does not become an error message'
    $oldClaude = $env:CLAUDECODE; $oldCaller = $env:AGENT_DIALOGUE_CALLER; $oldCodex = $env:CODEX_THREAD_ID
    try {
        $env:CLAUDECODE = '1'; $env:AGENT_DIALOGUE_CALLER = ''; $env:CODEX_THREAD_ID = 'outer-session'
        $ambiguous = Start-AgentDialogueCall -Worker 'claude-me' -Project 'D:\测试项目' -Prompt 'nested identity'
        Assert-True ($ambiguous.Record.caller -eq '调用方未记录' -and -not $ambiguous.Record.callerSessionId) 'ambiguous inherited identities are not attributed to outer Codex'
    } finally { $env:CLAUDECODE = $oldClaude; $env:AGENT_DIALOGUE_CALLER = $oldCaller; $env:CODEX_THREAD_ID = $oldCodex }
    $oldAgy = $env:ANTIGRAVITY_CONVERSATION_ID
    try {
        $env:CLAUDECODE = ''; $env:AGENT_DIALOGUE_CALLER = ''; $env:CODEX_THREAD_ID = ''; $env:ANTIGRAVITY_CONVERSATION_ID = 'agy-conv-1'
        $agy = Start-AgentDialogueCall -Worker 'codex-me' -Project 'D:\测试项目' -Prompt 'antigravity identity'
        Assert-True ($agy.Record.caller -eq 'Antigravity' -and $agy.Record.callerSessionId -eq 'agy-conv-1') 'Antigravity conversation flag identifies the caller'
        $env:CODEX_THREAD_ID = 'inner-codex'
        $mixed = Start-AgentDialogueCall -Worker 'claude-gala' -Project 'D:\测试项目' -Prompt 'mixed identity'
        Assert-True ($mixed.Record.caller -eq '调用方未记录' -and -not $mixed.Record.callerSessionId) 'Antigravity plus Codex flags stay unattributed'
    } finally { $env:CLAUDECODE = $oldClaude; $env:AGENT_DIALOGUE_CALLER = $oldCaller; $env:CODEX_THREAD_ID = $oldCodex; $env:ANTIGRAVITY_CONVERSATION_ID = $oldAgy }
    $redacted = Protect-DialogueText 'Authorization: Bearer abc123SECRET; api_key="private-secret" password=secret123; 普通任务保留'
    Assert-True ($redacted -notmatch 'abc123SECRET|private-secret|secret123' -and $redacted -match '普通任务保留') 'credentials redacted, task retained'
    $blocker = Join-Path $testRoot 'not-a-folder'
    [IO.File]::WriteAllText($blocker, 'fixture')
    $env:AGENT_DIALOGUE_DATA = $blocker
    $ignored = Start-AgentDialogueCall -Worker 'claude-gala' -Project 'D:\test' -Prompt 'unwritable'
    Complete-AgentDialogueCall -Call $ignored -Reply 'unchanged stdout'
    Assert-True $true 'logging failure cannot throw into invocation'
    $tmpFiles = @(Get-ChildItem -LiteralPath (Join-Path $testRoot 'calls') -Filter '*.tmp')
    Assert-True ($tmpFiles.Count -eq 0) 'atomic writes leave no temporary fragments'
    Write-Output "RESULT: $checks checks passed; fixture: $testRoot"
} finally { $env:AGENT_DIALOGUE_DATA = $previousData }
