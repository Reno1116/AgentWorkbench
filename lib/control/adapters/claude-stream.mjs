import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { adapterErrors, readOnlyBoundary } from './local-readonly.mjs';
import { claudeEfforts } from '../models/catalog.mjs';
import { formatRedlinesPrompt } from '../policy/redlines.mjs';
import { contextualPrompt } from '../relay.mjs';

const windows = process.platform === 'win32';
const sessionPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const readTools = new Set(['Read', 'Glob', 'Grep', 'LS', 'mcp__winhands__read_file',
  'mcp__winhands__list_dir', 'mcp__winhands__search']);
const streamArgs = ['--print', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json',
  '--permission-prompt-tool', 'stdio', '--permission-mode', 'manual'];

export function killClaudeProcessTree(child) {
  if (!child?.pid) return Promise.resolve();
  const fallback = () => { try { child.kill('SIGKILL'); } catch {} };
  if (!windows) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { fallback(); }
    return Promise.resolve();
  }
  return new Promise(resolve => {
    let killer;
    const finish = code => {
      clearTimeout(timer);
      if (code !== 0) fallback();
      resolve();
    };
    const timer = setTimeout(() => {
      try { killer?.kill('SIGKILL'); } catch {}
      finish(1);
    }, 2500);
    try {
      killer = spawn(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
        ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.once('error', () => finish(1));
      killer.once('close', finish);
    } catch { finish(1); }
  });
}

// The CLI may send both partial events and the completed assistant block.
// Only the former go to live text when both are present.
function liveEvents(emit, redact, secrets) {
  const tools = new Set();
  let streamed = false, thinking = false, pending = '';
  const text = value => {
    const safe = redact(pending + value);
    let keep = 0;
    // A configured provider secret may be split between deltas.
    for (const secret of secrets) {
      for (let n = Math.min(safe.length, secret.length - 1); n > keep; n--) {
        if (safe.endsWith(secret.slice(0, n))) { keep = n; break; }
      }
    }
    pending = safe.slice(safe.length - keep);
    if (safe.length > keep) emit({ kind: 'text', text: safe.slice(0, safe.length - keep) });
  };
  const finish = () => {
    if (pending) emit({ kind: 'text', text: pending });
    if (thinking) emit({ kind: 'thoughtEnd' });
    pending = '';
    thinking = false;
  };
  const tool = block => {
    if (!block.id || !block.name) return;
    const detail = block.input?.file_path ?? block.input?.path ?? block.input?.command;
    if (tools.has(block.id) && !detail) return;
    tools.add(block.id);
    emit({ kind: 'tool', id: redact(String(block.id)), label: redact(String(block.name)),
      ...(typeof detail === 'string' && { detail: redact(detail).slice(0, 2000) }) });
  };
  return msg => {
    if (msg.type === 'stream_event') {
      const { type, content_block: block, delta } = msg.event ?? {};
      if (type === 'message_start') {
        finish();
        streamed = false;
        emit({ kind: 'break' });
      } else if (type === 'content_block_start') {
        if (block?.type === 'thinking') {
          thinking = true;
          emit({ kind: 'thinking' });
        } else if (block?.type === 'tool_use') tool(block);
      } else if (type === 'content_block_delta' && delta?.type === 'text_delta' && typeof delta.text === 'string') {
        streamed = true;
        text(delta.text);
      } else if (type === 'content_block_stop' || type === 'message_stop') finish();
    } else if (msg.type === 'assistant' || msg.type === 'user') {
      const blocks = msg.message?.content;
      if (!Array.isArray(blocks)) return;
      for (const block of blocks) {
        if (msg.type === 'assistant') {
          if (block?.type === 'text' && !streamed && typeof block.text === 'string') text(block.text);
          if (block?.type === 'tool_use') tool(block);
        } else if (block?.type === 'tool_result' && tools.delete(block.tool_use_id)) {
          emit({ kind: 'toolEnd', id: redact(String(block.tool_use_id)), failed: Boolean(block.is_error) });
        }
      }
    } else if (msg.type === 'result') finish();
  };
}

export function createClaudeStreamAdapter(options = {}) {
  const writingFor = req => req.permissionMode !== 'read_only'
    && (req.mode === 'write' || (req.approvalTier === 'full' && Boolean(req.onPermissionRequest)));
  const projectFor = req => (writingFor(req) && req.worktreePath) || req.project;
  function invocationFor(req, project, audit = false) {
    const args = [...streamArgs];
    if (req.onActivity) args.push('--include-partial-messages');
    const model = req.model ?? options.model;
    if (model) args.push('--model', model);
    if (options.supportsEffort && claudeEfforts.includes(req.effort)) args.push('--effort', req.effort);
    if (req.mode !== 'write' && !req.guest && sessionPattern.test(req.session?.nativeSessionId ?? '')) {
      args.push('--resume', audit ? '<session>' : req.session.nativeSessionId);
    }
    return options.invocation?.(args, req, project) ?? {
      command: options.command ?? 'claude', args: [...(options.args ?? []), ...args],
    };
  }
  function auditArgsFor(req = {}) {
    const { command, args } = invocationFor(req, '<project>', true);
    const secret = req.apiKey ?? options.apiKey;
    return [command, ...args].map(arg => secret ? arg.replaceAll(secret, '[已隐藏]') : arg);
  }
  return {
    get auditArgs() { return auditArgsFor(); },
    auditArgsFor,
    async *dispatch(req) {
      const signal = req.signal;
      const project = projectFor(req);
      const apiKey = req.apiKey ?? options.apiKey;
      const apiBaseUrl = req.apiBaseUrl ?? options.apiBaseUrl;
      const env = { ...process.env, ...options.env };
      const secrets = [env.ANTHROPIC_AUTH_TOKEN, env.ANTHROPIC_API_KEY, apiKey]
        .filter(value => typeof value === 'string' && value.length);
      if (apiBaseUrl !== undefined) env.ANTHROPIC_BASE_URL = apiBaseUrl;
      if (apiKey !== undefined) {
        delete env.ANTHROPIC_API_KEY;
        env.ANTHROPIC_AUTH_TOKEN = apiKey;
      }
      const redact = value => secrets.reduce((text, secret) => text.replaceAll(secret, '[已隐藏]'), value);
      const activity = req.onActivity && liveEvents(req.onActivity, redact, secrets);
      const safeInput = input => {
        if (typeof input === 'string') return redact(input);
        if (Array.isArray(input)) return input.map(safeInput);
        if (input && typeof input === 'object') {
          return Object.fromEntries(Object.entries(input).map(([key, value]) => [redact(key), safeInput(value)]));
        }
        return input;
      };
      let child, reader, failure, detail, exited, exitCode, cleanup, initialized, result, nativeSessionId;
      let assistantText = '';
      let release;
      const stopped = new Promise(resolve => { release = resolve; });
      const stop = (code, reason) => {
        if (failure) return;
        failure = code;
        detail = reason;
        cleanup = killClaudeProcessTree(child);
        release();
        reader?.close();
        child?.stdin.destroy();
        child?.stdout.destroy();
      };
      const cancel = () => stop('CANCELLED');
      const processError = error => {
        if (initialized) stop('ADAPTER_ERROR');
        else stop('handshake_failed', error?.code === 'ENOENT' ? '未找到 Claude 启动入口' : 'Claude 启动失败');
      };
      const timeout = setTimeout(() => stop('TIMEOUT'), req.timeoutMs ?? options.timeoutMs ?? 20 * 60 * 1000);
      const handshake = setTimeout(() => stop('handshake_failed', '等待 Claude 初始化超时'),
        req.handshakeTimeoutMs ?? options.handshakeTimeoutMs ?? 15000);
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        if (signal?.aborted) cancel();
        if (!failure) {
          try {
            const planned = invocationFor(req, project);
            const invocation = options.fixture?.(planned.args, req, project) ?? planned;
            child = spawn(invocation.command, invocation.args, {
              cwd: project, env, windowsHide: true, detached: !windows, stdio: ['pipe', 'pipe', 'pipe'],
            });
          } catch (error) { processError(error); }
        }
        if (child) {
          const send = message => child.stdin.write(JSON.stringify(message) + '\n');
          child.once('error', processError);
          child.once('exit', code => { exited = true; exitCode = code; });
          child.once('close', () => release());
          child.stdin.on('error', () => {});
          let stderr = '';
          child.stderr.setEncoding('utf8');
          child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(0, 16384); });
          let streamBytes = 0;
          child.stdout.on('data', chunk => {
            streamBytes += chunk.length;
            if (streamBytes > 256 * 1024 * 1024) stop('OUTPUT_LIMIT');
          });
          reader = createInterface({ input: child.stdout, crlfDelay: Infinity });
          const prompt = options.prompt?.(req, project)
            ?? [writingFor(req) ? (req.mode === 'write' && req.approvalTier === 'full' ? formatRedlinesPrompt() : '') : readOnlyBoundary,
              contextualPrompt(req)].filter(Boolean).join('\n\n');
          send({ type: 'user', message: { role: 'user', content: prompt } });
          for await (const line of reader) {
            if (failure) break;
            let msg;
            try { msg = JSON.parse(line); } catch { continue; }
            if (!msg || typeof msg !== 'object') continue;
            activity?.(msg);
            if (msg.type === 'system' && msg.subtype === 'init') {
              initialized = true;
              clearTimeout(handshake);
              nativeSessionId = msg.session_id;
            } else if (msg.type === 'assistant') {
              const blocks = msg.message?.content;
              if (Array.isArray(blocks)) {
                const delta = blocks.filter(block => block?.type === 'text' && typeof block.text === 'string')
                  .map(block => block.text).join('');
                if (delta) {
                  assistantText += delta;
                  if (Buffer.byteLength(assistantText, 'utf8') > 1024 * 1024) stop('OUTPUT_LIMIT');
                }
              }
            } else if (msg.type === 'result') {
              result = msg;
              nativeSessionId = msg.session_id ?? nativeSessionId;
              clearTimeout(handshake);
              child.stdin.end();
              break;
            } else if (msg.type === 'control_request' && msg.request?.subtype === 'can_use_tool') {
              const requestId = msg.request_id;
              const { tool_name: toolName, input, description } = msg.request;
              if (typeof requestId !== 'string' || !requestId) continue;
              const readOnly = readTools.has(toolName);
              let decision;
              if (writingFor(req) || readOnly) {
                if (req.onPermissionRequest) {
                  const forwarded = safeInput({ requestId, toolName, input, description });
                  decision = await Promise.race([stopped, Promise.resolve().then(() =>
                    req.onPermissionRequest(options.permissionDetails?.(forwarded, project) ?? forwarded)
                  ).catch(() => undefined)]);
                } else if (readOnly) decision = { behavior: 'allow' };
              }
              if (failure || exited) continue;
              const response = decision?.behavior === 'allow'
                ? { behavior: 'allow', updatedInput: decision.updatedInput ?? input }
                : { behavior: 'deny', message: decision?.message || 'Denied by policy' };
              send({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
            }
          }
          if (!result && !failure) {
            stop(initialized ? 'ADAPTER_ERROR' : 'handshake_failed', 'Claude 未返回完整回复');
          }
          if (failure === 'handshake_failed' || failure === 'ADAPTER_ERROR' || result?.is_error) {
            detail = options.parseStderrError?.(stderr) ?? detail;
          }
        }
      } catch {
        stop(initialized ? 'ADAPTER_ERROR' : 'handshake_failed', 'Claude 流式协议处理失败');
      } finally {
        clearTimeout(timeout);
        clearTimeout(handshake);
        signal?.removeEventListener('abort', cancel);
        reader?.close();
        if (child && !exited && !cleanup) {
          // The stdin EOF normally lets Claude shut down cleanly after its result.
          await new Promise(resolve => {
            const finish = () => { clearTimeout(grace); child.removeListener('close', finish); resolve(); };
            const grace = setTimeout(finish, 250);
            child.once('close', finish);
          });
          if (!exited) cleanup = killClaudeProcessTree(child);
        }
        await cleanup;
        child?.stdin.destroy();
        child?.stdout.destroy();
        child?.stderr.destroy();
        if (child?.pid && ['CANCELLED', 'TIMEOUT', 'handshake_failed'].includes(failure)) {
          try { await options.cleanup?.(req, project); } catch {}
        }
      }
      if (failure === 'handshake_failed') {
        yield { type: 'degraded', reason: failure, forcedReadOnly: true, detail: redact(detail ?? 'Claude 握手失败') };
        return;
      }
      if (result?.is_error || (initialized && exited && exitCode !== 0)) failure ??= 'ADAPTER_ERROR';
      const text = redact((!result?.is_error && typeof result?.result === 'string' && result.result || assistantText).trim());
      if (text) yield { type: 'message', text, format: 'markdown', partial: Boolean(failure) };
      if (failure) yield { type: 'error', code: failure, message: redact(detail ?? adapterErrors[failure]) };
      else if (req.mode !== 'write' && !req.guest && sessionPattern.test(nativeSessionId ?? '')) {
        yield { type: 'session', nativeSessionId: redact(nativeSessionId) };
      }
    },
  };
}
