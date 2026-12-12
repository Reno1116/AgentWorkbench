import { resolveNpmCli } from './codex-app.mjs';
import { join } from 'node:path';
import { createClaudeStreamAdapter } from './claude-stream.mjs';
import { findOnPath } from './gemini.mjs';
import { adapterErrors, inWorker, localReadOnly, wrapperPath } from './local-readonly.mjs';

export function parseClaudeGalaError(stderr) {
  if (!stderr) return undefined;
  if (/未找到\s*claude\s*CLI|ENOENT/i.test(stderr)) {
    return '未找到 claude CLI，请先安装 @anthropic-ai/claude-code';
  }
  if (/401|403|unauthorized|invalid.*api.?key|authentication/i.test(stderr)) {
    return 'claude-gala 认证失败（Key 无效或未配置），请重新运行 安装环境.cmd';
  }
  if (/ECONNREFUSED|ETIMEDOUT|ENOTFOUND|fetch failed|network|连接|无法访问/i.test(stderr)) {
    return 'claude-gala 无法连接公司网关，请检查内网连接与 ANTHROPIC_BASE_URL';
  }
  if (/model.*not\s*found|unknown model|404/i.test(stderr)) {
    return 'claude-gala 所选模型在网关不可用，请在设置中切换模型';
  }
  return undefined;
}

function localCli() {
  const command = findOnPath('claude');
  if (!command) return { command: 'claude', args: [] };
  return resolveNpmCli(command, '@anthropic-ai/claude-code', ['bin/claude.exe', 'cli.js']);
}

// Match the Windows wrapper's project boundary when the native stream replaces it.
function blockedReadProject(project) {
  if (process.platform !== 'win32') return false;
  const path = project.replace(/[\\/]+$/, '').replaceAll('/', '\\');
  return /[%!&^]/.test(path) || /^[a-z]:$|^c:\\(?:windows|program files|programdata|users(?:\\[^\\]+)?$)/i.test(path);
}

export function claudeGala(options = {}) {
  const legacyOptions = {
    ...options,
    supportsEffort: true,
    parseStderrError: parseClaudeGalaError,
  };
  const legacy = localReadOnly('claude-gala', legacyOptions);
  const readOnlyChat = localReadOnly('claude-gala', {
    ...legacyOptions,
    fixture([dirFlag, project, fileFlag, promptFile, ...args]) {
      const chatArgs = [dirFlag, project, fileFlag, promptFile, '-ReadOnly', ...args];
      if (options.fixture) return options.fixture(chatArgs);
      const command = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      return { command, args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', wrapperPath('claude-gala'), ...chatArgs] };
    },
  });
  const canWrite = req => req.permissionMode !== 'read_only'
    && (req.mode === 'write' || (req.approvalTier === 'full' && req.onPermissionRequest));
  const stream = createClaudeStreamAdapter({
    ...options,
    env: { ...options.env, AGENT_CROSS_CALL: '1' },
    supportsEffort: true,
    parseStderrError: parseClaudeGalaError,
    fixture: options.streamFixture,
    invocation(args, req) {
      const cli = options.command ? resolveNpmCli(options.command, '@anthropic-ai/claude-code', ['bin/claude.exe', 'cli.js'], options.args ?? []) : localCli();
      if (!canWrite(req)) args.push('--tools', 'Read,Glob,Grep');
      return { command: cli.command, args: [...cli.args, ...args, '--strict-mcp-config'] };
    },
  });
  const usesStream = req => canWrite(req) || (req.mode === 'chat' && typeof req.onActivity === 'function'
    && (!options.fixture || options.streamFixture));
  return {
    ...legacy,
    auditArgsFor(req) {
      return usesStream(req) ? stream.auditArgsFor(req) : legacy.auditArgs;
    },
    async *dispatch(req) {
      if (!usesStream(req) && (await legacy.probe()).status === 'ready') {
        yield* readOnlyChat.dispatch({ ...req, mode: 'chat' });
      } else if (!usesStream(req)) {
        yield { type: 'error', code: 'ADAPTER_OFFLINE', message: adapterErrors.ADAPTER_OFFLINE };
      } else if (options.blockedReason || (inWorker() && !options.streamFixture)
        || (!canWrite(req) && blockedReadProject(req.project))) {
        yield { type: 'error', code: 'ADAPTER_OFFLINE', message: adapterErrors.ADAPTER_OFFLINE };
      } else {
        for await (const event of stream.dispatch(req)) {
          yield event;
          if (event.type === 'degraded') yield { type: 'error', code: 'ADAPTER_OFFLINE', message: event.detail };
        }
      }
    },
  };
}
