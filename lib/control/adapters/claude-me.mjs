import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { dirname, extname, join, posix, win32 } from 'node:path';
import { contextualPrompt } from '../relay.mjs';
import { createClaudeStreamAdapter } from './claude-stream.mjs';
import { findOnPath } from './gemini.mjs';
import { adapterErrors, inWorker, localReadOnly, readOnlyBoundary, runLocalProcess, wrapperPath } from './local-readonly.mjs';

// 与 ~/.local/bin/claude-me.ps1 及远端 claude-gate 约定的白名单固定错误码。
// 只认机器可读码（[WINHANDS_ERR:<CODE>] 或独立行 WINHANDS_ERR=<CODE>），任何未命中的 stderr 内容都不得透传给前端。
const WINHANDS_ERRORS = {
  WINHANDS_NOT_MOUNTED: 'claude-me 未挂载 winhands 工具，请检查远端 claude-gate 的 MCP 配置',
  WINHANDS_UNREACHABLE: '远端 winhands 回连 Windows 失败，请检查反向隧道与本机服务状态',
  WINHANDS_PERMISSION_DENIED: 'winhands 权限校验拒绝本次操作，请检查项目目录边界或会话权限',
};

export function parseWinhandsError(stderr, { truncated = false } = {}) {
  if (!stderr) return undefined;
  // 大小写敏感 + 全局遍历（在完整 stderr 上）：闭括号标记即使落在截断尾行也已完整闭合，必须识别；
  // 独立行标记在截断时若命中的是 EOF 而非真实换行（match[3] 为空），视为残片跳过。
  for (const match of stderr.matchAll(/\[WINHANDS_ERR:([A-Z_]+)\]|^WINHANDS_ERR=([A-Z_]+)[ \t]*(\r?\n|$)/gm)) {
    if (match[1]) {
      const message = WINHANDS_ERRORS[match[1]];
      if (message) return message;
    } else {
      if (truncated && !match[3]) continue;
      const message = WINHANDS_ERRORS[match[2]];
      if (message) return message;
    }
  }
  return undefined;
}

function officialCli() {
  const command = findOnPath('claude');
  if (!command) return undefined;
  if (process.platform !== 'win32' || extname(command).toLowerCase() === '.exe') return { command, args: [] };
  const entry = join(dirname(command), 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
  if (existsSync(entry)) return { command: process.execPath, args: [entry] };
}

const sshOptions = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=15',
  '-o', 'ServerAliveCountMax=3', '-o', 'StrictHostKeyChecking=yes'];
const quote = value => "'" + String(value).replaceAll("'", "'\"'\"'") + "'";
const pathFields = new Set(['path', 'file_path', 'file_paths', 'paths', 'directory', 'cwd', 'notebook_path']);
const boundary = project => `项目目录为 ${project}。如通过远端 winhands 工具操作工作机文件，仅限此项目目录。严禁读取凭据、越出项目目录、转派其他模型或启动后台任务。`;
const writeBoundary = (project, req) => req?.approvalTier === 'full'
  ? '完整权限，允许在当前工作树 ' + project + ' 中开发、测试和本地提交。不得自行推送、读取凭据或递归调用代理。'
  : `当前为写入回合，仅允许修改 ${project} 目录内的文件，禁止 git commit/git push，禁止访问 worktree 之外的路径。严禁读取凭据、转派其他模型或启动后台任务。`;

function permissionPaths(input, localRoot, remoteRoot, field) {
  if (Array.isArray(input)) return input.map(value => permissionPaths(value, localRoot, remoteRoot, field));
  if (input && typeof input === 'object') {
    return Object.fromEntries(Object.entries(input).map(([key, value]) =>
      [key, permissionPaths(value, localRoot, remoteRoot, key)]));
  }
  if (typeof input !== 'string' || !pathFields.has(field)) return input;
  const root = /^([a-z]:[\\/]|\\\\)/i.test(input) ? localRoot : remoteRoot;
  if (!root) return input;
  const paths = root === localRoot && /^([a-z]:[\\/]|\\\\)/i.test(root) ? win32 : posix;
  if (!paths.isAbsolute(input) || !paths.isAbsolute(root)) return input;
  const relative = paths.relative(root, input);
  if (paths.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + paths.sep)) return input;
  return relative.split(paths.sep).join('/') || '.';
}

const sessionId = /^[a-z0-9][a-z0-9_-]{0,127}$/i;
const gateErrors = {
  2: '个人 Claude 拒绝了请求，请检查项目目录和模型',
  3: '个人 Claude 排队超时',
  4: '个人 Claude 回合超时',
  5: '个人 Claude 连接中断',
};

// The forced SSH command accepts one request on stdin. It does not run a remote shell.
async function* gateTurn(req, options, transport) {
  const { signal, guest, session, onActivity } = req;
  const writing = req.mode === 'write';
  const project = writing ? req.worktreePath : req.project;
  const payload = {
    // claude-gate defaults to write when mode is absent. Always restrict chat explicitly.
    cwd: project, mode: writing ? undefined : 'read', stream: true, model: req.model || undefined,
    prompt: [writing ? writeBoundary(project, req) : boundary(project) + '\n' + readOnlyBoundary, contextualPrompt(req)].join('\n\n'),
    resume: !writing && !guest && sessionId.test(session?.nativeSessionId ?? '') ? session.nativeSessionId : undefined,
  };
  let child, timer, failure, terminal, code, protocolError, seq = 0, bytes = 0, stderr = '', truncated = false;
  let stage = 'spawn', actualSeq, toolIdState;
  const stop = reason => {
    if (failure) return;
    failure = reason;
    child?.kill('SIGKILL');
  };
  const cancel = () => stop('CANCELLED');
  const tools = new Map();
  const seenTools = new Set();
  const awaitingLateInput = new Set();
  const invalidTool = state => {
    stage = 'tool';
    toolIdState = state;
    throw Error();
  };
  const event = msg => {
    if (terminal) throw Error();
    stage = 'seq';
    seq++;
    if (!msg || msg.seq !== seq || typeof msg.type !== 'string') {
      if (Number.isFinite(msg?.seq)) actualSeq = msg.seq;
      throw Error();
    }
    stage = 'read';
    const id = msg.tool_use_id;
    switch (msg.type) {
      case 'message_start': return onActivity({ kind: 'break' });
      case 'thinking_start': return onActivity({ kind: 'thinking' });
      case 'thinking_end': return onActivity({ kind: 'thoughtEnd' });
      case 'text_delta': {
        const text = msg.text ?? msg.delta;
        if (typeof text !== 'string') throw Error();
        return onActivity({ kind: 'text', text });
      }
      case 'tool_use_start': {
        if (typeof id !== 'string' || !id) invalidTool('missing');
        if (seenTools.has(id)) invalidTool('dup');
        const label = String(msg.name ?? msg.tool_name ?? msg.tool ?? 'winhands').replace(/^mcp__winhands__/, '');
        seenTools.add(id);
        tools.set(id, { label, hasInput: false });
        return onActivity({ kind: 'tool', id, label });
      }
      case 'tool_use_input': {
        const active = tools.get(id);
        if (active) {
          active.hasInput = true;
          const input = msg.input ?? msg.arguments;
          const detail = input?.path ?? input?.file_path ?? input?.directory;
          if (typeof detail === 'string') onActivity({ kind: 'tool', id, label: active.label, detail });
          return;
        }
        if (awaitingLateInput.delete(id)) return;
        invalidTool('unpaired');
      }
      case 'tool_result': {
        const active = tools.get(id);
        if (!active) invalidTool('unpaired');
        tools.delete(id);
        if (!active.hasInput) awaitingLateInput.add(id);
        return onActivity({ kind: 'toolEnd', id, failed: Boolean(msg.is_error || msg.ok === false) });
      }
      case 'result':
      case 'error':
        terminal = msg;
        stage = 'terminal';
        break;
    }
  };
  try {
    if (signal?.aborted) cancel();
    else {
      const invocation = options.gateFixture ? options.gateFixture(transport.args) : transport;
      child = spawn(invocation.command, invocation.args, { cwd: project, windowsHide: true, stdio: 'pipe' });
      timer = setTimeout(() => stop('TIMEOUT'), req.timeoutMs ?? options.timeoutMs ?? 1200000);
      signal?.addEventListener('abort', cancel, { once: true });
      const closed = new Promise(resolve => child.once('close', resolve));
      child.once('spawn', () => { if (!failure) stage = 'handshake'; });
      child.once('error', () => stop('ADAPTER_OFFLINE'));
      child.stdin.on('error', () => stop('ADAPTER_ERROR'));
      child.stderr.setEncoding('utf8').on('data', chunk => {
        truncated ||= stderr.length + chunk.length > 16384;
        stderr = (stderr + chunk).slice(0, 16384);
      });
      child.stdout.on('data', chunk => {
        if ((bytes += chunk.length) > 16 * 1024 * 1024) stop('OUTPUT_LIMIT');
      });
      const reader = createInterface({ input: child.stdout, crlfDelay: Infinity });
      child.stdin.end(JSON.stringify(payload) + '\n');
      try {
        for await (const line of reader) {
          if (failure) break;
          // Validation precedes stream setup. Only recognize known plain-text errors.
          if (seq === 0 && line === 'claude-gate: mode 只能是 read 或省略') {
            protocolError = '个人 Claude 拒绝了权限参数 mode，只读时应传 read，写入时应省略';
            stop('ADAPTER_ERROR');
            break;
          }
          if (!terminal) stage = 'parse';
          event(JSON.parse(line));
        }
      } catch { stop('ADAPTER_ERROR'); }
      code = await closed;
    }
  } catch { stop('ADAPTER_ERROR'); }
  finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
  if (code !== 0 || terminal?.type !== 'result' || terminal.is_error || terminal.ok === false
      || typeof terminal.result !== 'string') {
    if (!failure) stage = terminal ? 'terminal' : 'eof';
    failure ??= code === 255 ? 'ADAPTER_OFFLINE' : code === 4 ? 'TIMEOUT' : 'ADAPTER_ERROR';
  }
  if (failure) {
    const reason = failure === 'CANCELLED' ? undefined : parseWinhandsError(stderr, { truncated }) ?? gateErrors[code];
    const diag = { stage };
    if (typeof code === 'number') diag.exitCode = code;
    if (stage === 'seq') {
      diag.expectedSeq = seq;
      if (actualSeq !== undefined) diag.actualSeq = actualSeq;
    }
    if (stage === 'tool') diag.toolIdState = toolIdState;
    if (stage === 'terminal' && (terminal?.type === 'result' || terminal?.type === 'error')) {
      diag.terminalType = terminal.type;
    }
    yield { type: 'error', code: failure, message: protocolError ?? reason ?? adapterErrors[failure], ...diag };
    return;
  }
  if (terminal.result.trim()) yield { type: 'message', text: terminal.result, format: 'markdown', partial: false };
  if (!writing && !guest && sessionId.test(terminal.session_id ?? '')) yield { type: 'session', nativeSessionId: terminal.session_id };
}

export function claudeMe(options = {}) {
  const wrapper = localReadOnly('claude-me', {
    ...options,
    supportsEffort: false,
    offlineExitCode: 255,
    parseStderrError: parseWinhandsError,
    writeBoundary,
    boundary,
  });
  const host = options.sshHost ?? process.env.AGENT_DIALOGUE_CLAUDE_ME_SSH_HOST ?? 'ssyyg@61.111.253.200';
  const command = options.sshCommand ?? (process.platform === 'win32'
    ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe') : 'ssh');
  const identity = options.sshIdentityFile ?? (options.sshHost || process.env.AGENT_DIALOGUE_CLAUDE_ME_SSH_HOST
    ? undefined : join(homedir(), '.ssh', 'id_ed25519_claude_me'));
  const ssh = remote => {
    const args = [...sshOptions];
    if (identity) args.push('-i', identity, '-o', 'IdentitiesOnly=yes');
    args.push('--', host);
    if (remote !== undefined) args.push(remote);
    return { command, args };
  };
  const wrapperExists = () => existsSync(wrapperPath('claude-me'));
  const useWrapper = () => options.fixture || options.blockedReason || inWorker() || wrapperExists();
  const usesStream = req => (!options.fixture || options.streamFixture)
    && req.mode === 'write'
    && Boolean(options.streamFixture || options.remoteStreamCommand || process.env.AGENT_DIALOGUE_CLAUDE_ME_STREAM_COMMAND);
  const remoteConfigured = () => options.sshHost || process.env.AGENT_DIALOGUE_CLAUDE_ME_SSH_HOST || wrapperExists();
  // The interactive remote command owns approvals. Never replace it with a one-way stream.
  const usesGate = req => typeof req.onActivity === 'function' && !usesStream(req)
    && (options.gateFixture || (!options.fixture && !options.streamFixture && remoteConfigured()))
    && (req.mode === 'chat' || (req.mode === 'write' && req.permissionMode === 'write'
      && req.worktreePath && (options.gateFixture || wrapperExists())));
  const stream = createClaudeStreamAdapter({
    ...options,
    fixture: options.streamFixture,
    handshakeTimeoutMs: options.handshakeTimeoutMs ?? 45_000,
    supportsEffort: false,
    prompt: (req, project) => `${(req.mode === 'write' ? writeBoundary : boundary)(project, req)}\n\n${contextualPrompt(req)}`,
    parseStderrError: parseWinhandsError,
    invocation(args, req, project) {
      // This remote entry point receives the Windows scope for winhands before starting the Linux CLI.
      const entry = options.remoteStreamCommand ?? process.env.AGENT_DIALOGUE_CLAUDE_ME_STREAM_COMMAND ?? 'claude-me';
      return ssh([entry, '--cwd', project, ...args].map(quote).join(' '));
    },
    permissionDetails(details, project) {
      const remoteRoot = options.remoteProjectRoot ?? process.env.AGENT_DIALOGUE_CLAUDE_ME_REMOTE_ROOT;
      return { ...details, input: permissionPaths(details.input, project, remoteRoot) };
    },
    async cleanup(req, project) {
      const remote = options.remoteCleanupCommand;
      if (!remote) return;
      const invocation = ssh([remote, project].map(quote).join(' '));
      await runLocalProcess(options.streamFixture?.(invocation.args, req, project) ?? invocation, {
        project, timeoutMs: options.remoteCleanupTimeoutMs ?? 3000,
      });
    },
  });
  return {
    ...wrapper,
    async probe() {
      if (options.streamFixture && !options.blockedReason) return { status: 'ready' };
      if (useWrapper()) return wrapper.probe();
      if (remoteConfigured()) return { status: 'ready' };
      return officialCli() ? { status: 'ready', detail: '通过本机 Claude CLI 接入（只读）' }
        : { status: 'missing', detail: '未找到 claude-me 包装器或本机 Claude CLI' };
    },
    auditArgsFor(req) {
      if (usesGate(req)) return ['claude-me', 'stream', req.mode === 'write' ? 'write' : 'read'];
      if (usesStream(req)) return stream.auditArgsFor(req);
      if (useWrapper()) return wrapper.auditArgs;
      const cli = officialCli();
      return cli ? [cli.command, ...cli.args, '-p', '<prompt>', '--output-format', 'text', '--tools', ''] : wrapper.auditArgs;
    },
    async *dispatch(ctx) {
      if (usesGate(ctx)) {
        const project = ctx.mode === 'write' ? ctx.worktreePath : ctx.project;
        if (options.blockedReason || (!options.gateFixture && inWorker())
          || (process.platform === 'win32' && /[%!&^]/.test(project))) {
          yield { type: 'error', code: 'ADAPTER_OFFLINE', message: adapterErrors.ADAPTER_OFFLINE };
        } else yield* gateTurn(ctx, options, ssh());
        return;
      }
      if (usesStream(ctx)) {
        if (options.blockedReason || (!options.streamFixture && (inWorker() || !remoteConfigured()))) {
          yield { type: 'error', code: 'ADAPTER_OFFLINE', message: adapterErrors.ADAPTER_OFFLINE };
          return;
        }
        for await (const event of stream.dispatch(ctx)) {
          yield event;
          if (event.type === 'degraded') yield { type: 'error', code: 'ADAPTER_OFFLINE', message: event.detail };
        }
        return;
      }
      if (useWrapper()) {
        yield* wrapper.dispatch(ctx);
        return;
      }
      const cli = ctx.mode === 'chat' && officialCli();
      if (!cli) {
        yield { type: 'error', code: 'ADAPTER_OFFLINE', message: adapterErrors.ADAPTER_OFFLINE };
        return;
      }
      const prompt = `${readOnlyBoundary}\n\n${contextualPrompt(ctx)}`;
      const args = [...cli.args, '-p', prompt, '--output-format', 'text', '--tools', ''];
      if (ctx.model) args.push('--model', ctx.model);
      if (ctx.effort) args.push('--effort', ctx.effort);
      const { stdout, failure } = await runLocalProcess({ command: cli.command, args }, {
        project: ctx.project, signal: ctx.signal, timeoutMs: ctx.timeoutMs ?? options.timeoutMs ?? 20 * 60 * 1000,
      });
      const text = stdout.trim();
      if (text) yield { type: 'message', text, format: 'markdown', partial: Boolean(failure) };
      if (failure) yield { type: 'error', code: failure, message: adapterErrors[failure] };
    },
  };
}
