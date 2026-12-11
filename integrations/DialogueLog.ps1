# Fail-open, local-only recording at the request/reply boundary. Compatible with PS 5.1.
function Protect-DialogueText {
    param([AllowNull()][string]$Text)
    if ($null -eq $Text) { return $null }
    $value = [regex]::Replace($Text, '(?i)\bBearer\s+[A-Za-z0-9._~+/-]+=*', 'Bearer [已遮盖]')
    $value = [regex]::Replace($value, '\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}', '[已遮盖]')
    $value = [regex]::Replace($value, '(?i)(["'']?(?:api[_-]?key|access[_-]?token|auth[_-]?token|password|secret)["'']?\s*[:=]\s*)(["''])([^\r\n]*?)\2', '$1$2[已遮盖]$2')
    $value = [regex]::Replace($value, '(?i)(\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|password|secret)\s*[:=]\s*)(?!["''])([^\s,;}]+)', '$1[已遮盖]')
    return $value
}

function Save-AgentDialogueCall {
    param($Call)
    if ($null -eq $Call) { return }
    try {
        $folder = [IO.Path]::GetDirectoryName($Call.File)
        $null = [IO.Directory]::CreateDirectory($folder)
        $tmp = $Call.File + '.' + [guid]::NewGuid().ToString('N') + '.tmp'
        $Call.Record.updatedAt = [DateTime]::UtcNow.ToString('o')
        $json = ConvertTo-Json -InputObject $Call.Record -Depth 6 -Compress
        [IO.File]::WriteAllText($tmp, $json, (New-Object Text.UTF8Encoding $false))
        if ([IO.File]::Exists($Call.File)) { [IO.File]::Replace($tmp, $Call.File, [NullString]::Value) }
        else { [IO.File]::Move($tmp, $Call.File) }
    } catch {
        if ($tmp -and [IO.File]::Exists($tmp)) { try { [IO.File]::Delete($tmp) } catch {} }
    }
}

function Start-AgentDialogueCall {
    param([string]$Worker, [string]$Project, [string]$Prompt, [string]$Resume, [string]$Model)
    try {
        $root = $env:AGENT_DIALOGUE_DATA
        if (-not $root) { $root = Join-Path (Split-Path -Parent $PSScriptRoot) 'data' }
        $caller = '调用方未记录'
        $callerSessionId = $null
        if ($env:AGENT_DIALOGUE_CALLER -in @('Codex', 'Claude', 'DeepSeek', 'Antigravity', '用户')) {
            $caller = $env:AGENT_DIALOGUE_CALLER
            $callerSessionId = $env:AGENT_DIALOGUE_CALLER_SESSION
        } else {
            # Flags may be inherited by nested processes; with more than one, do not guess the sender.
            $marks = @()
            if ($env:CLAUDECODE -eq '1') { $marks += 'Claude' }
            if ($env:CODEX_THREAD_ID) { $marks += 'Codex' }
            if ($env:ANTIGRAVITY_CONVERSATION_ID) { $marks += 'Antigravity' }
            if ($marks.Count -eq 1) {
                $caller = $marks[0]
                if ($caller -eq 'Codex') { $callerSessionId = $env:CODEX_THREAD_ID }
                elseif ($caller -eq 'Antigravity') { $callerSessionId = $env:ANTIGRAVITY_CONVERSATION_ID }
                elseif ($caller -eq 'Claude') { $callerSessionId = $(if ($env:CLAUDE_SESSION_ID) { $env:CLAUDE_SESSION_ID } else { $env:CLAUDE_CODE_SESSION_ID }) }
            }
        }
        $id = [guid]::NewGuid().ToString()
        $now = [DateTime]::UtcNow.ToString('o')
        $record = [ordered]@{
            schema = 1; id = $id; worker = $Worker; caller = $caller; callerSessionId = $callerSessionId
            project = $Project; prompt = (Protect-DialogueText $Prompt); startedAt = $now; updatedAt = $now
            finishedAt = $null; status = 'running'; pid = $PID
            processStartedAt = ([Diagnostics.Process]::GetCurrentProcess().StartTime.ToUniversalTime().ToString('o'))
            sessionId = $null; resume = $(if ($Resume) { $Resume } else { $null }); model = $(if ($Model) { $Model } else { $null })
            reply = $null; error = $null; exitCode = $null; origin = 'wrapper'
        }
        $call = [pscustomobject]@{ File = (Join-Path (Join-Path $root 'calls') ($id + '.json')); Record = $record }
        Save-AgentDialogueCall $call
        return $call
    } catch { return $null }
}

function Complete-AgentDialogueCall {
    param($Call, [string]$Reply, [string]$ErrorText, [Nullable[int]]$ExitCode = 0, [string]$SessionId, [string]$Status)
    if ($null -eq $Call) { return }
    try {
        if (-not $SessionId -and $Reply) {
            $match = [regex]::Match($Reply, '(?i)(?:session[_ -]?id|会话\s*ID)\s*[:：=]\s*([0-9a-f]{8}-[0-9a-f-]{27,})')
            if ($match.Success) { $SessionId = $match.Groups[1].Value }
        }
        if (-not $SessionId -and $Call.Record.resume) { $SessionId = $Call.Record.resume }
        $Call.Record.sessionId = $(if ($SessionId) { $SessionId } else { $null })
        $Call.Record.reply = $(if ($Reply) { Protect-DialogueText $Reply } else { $null })
        $Call.Record.exitCode = $ExitCode
        $Call.Record.status = $(if ($Status) { $Status } elseif ($null -eq $ExitCode) { 'unknown' } elseif ($ExitCode -ne 0) { 'error' } elseif ([string]::IsNullOrWhiteSpace($Reply)) { 'unknown' } else { 'returned' })
        if ($Call.Record.status -eq 'returned') { $Call.Record.error = $null }
        elseif ($ErrorText) { $Call.Record.error = Protect-DialogueText $ErrorText }
        elseif ($null -eq $ExitCode) { $Call.Record.error = '调用结束，但未取得退出码，结果未知' }
        elseif ([string]::IsNullOrWhiteSpace($Reply)) { $Call.Record.error = '调用结束，但没有可显示的回复，交付结果未知' }
        $Call.Record.finishedAt = [DateTime]::UtcNow.ToString('o')
        Save-AgentDialogueCall $Call
    } catch {}
}

function Close-AgentDialogueCall {
    param($Call)
    if ($null -ne $Call -and $Call.Record.status -eq 'running') {
        Complete-AgentDialogueCall -Call $Call -ExitCode -1 -Status 'interrupted' -ErrorText '调用在写入结束记录前退出，结果未知'
    }
}
