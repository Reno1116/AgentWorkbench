import { existsSync } from 'node:fs';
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
const writeBoundary = project => `当前为写入回合，仅允许修改 ${project} 目录内的文件，禁止 git commit/git push，禁止访问 worktree 之外的路径。严禁读取凭据、转派其他模型或启动后台任务。`;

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
    args.push('--', host, remote);
    return { command, args };
  };
  const wrapperExists = () => existsSync(wrapperPath('claude-me'));
  const useWrapper = () => options.fixture || options.blockedReason || inWorker() || wrapperExists();
  const usesStream = req => (!options.fixture || options.streamFixture)
    && req.mode === 'write'
    && Boolean(options.streamFixture || options.remoteStreamCommand || process.env.AGENT_DIALOGUE_CLAUDE_ME_STREAM_COMMAND);
  const remoteConfigured = () => options.sshHost || process.env.AGENT_DIALOGUE_CLAUDE_ME_SSH_HOST || wrapperExists();
  const stream = createClaudeStreamAdapter({
    ...options,
    fixture: options.streamFixture,
    handshakeTimeoutMs: options.handshakeTimeoutMs ?? 45_000,
    supportsEffort: false,
    prompt: (req, project) => `${(req.mode === 'write' ? writeBoundary : boundary)(project)}\n\n${contextualPrompt(req)}`,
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
      if (usesStream(req)) return stream.auditArgsFor(req);
      if (useWrapper()) return wrapper.auditArgs;
      const cli = officialCli();
      return cli ? [cli.command, ...cli.args, '-p', '<prompt>', '--output-format', 'text', '--tools', ''] : wrapper.auditArgs;
    },
    async *dispatch(ctx) {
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
