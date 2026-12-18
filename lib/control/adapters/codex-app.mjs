import { codexActivity } from '../rpc-activity.mjs';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { delimiter, dirname, extname, isAbsolute, join } from 'node:path';
import { on } from 'node:events';
import { createInterface } from 'node:readline';
import { setImmediate as afterIo } from 'node:timers/promises';
import { contextualPrompt } from '../relay.mjs';
import { adapterErrors, inWorker, localReadOnly, readOnlyBoundary, runLocalProcess } from './local-readonly.mjs';

const windows = process.platform === 'win32';
const APP_VERSION = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).version;
const approvalMethods = new Map([
  ['item/commandExecution/requestApproval', ['accept', 'decline']],
  ['item/fileChange/requestApproval', ['accept', 'decline']],
  ['execCommandApproval', ['approved', 'denied']],
  ['applyPatchApproval', ['approved', 'denied']],
]);
const launchArgs = ['app-server', '--stdio'];
const providerEnvKey = 'AGENTDIALOGUE_CODEX_PROVIDER_KEY';
const nonBlank = value => typeof value === 'string' && value.trim() ? value : undefined;

export function wrapWindowsCli(command, args = []) {
  if (!windows) return { command, args };
  const extension = extname(command).toLowerCase();
  if (extension === '.cmd' || extension === '.bat') {
    return { command: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', command, ...args] };
  }
  if (extension === '.ps1') {
    return { command: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', command, ...args] };
  }
  return { command, args };
}

export function resolveNpmCli(command, packageName, entries, args = []) {
  if (windows) {
    for (const entry of entries) {
      const file = join(dirname(command), 'node_modules', ...packageName.split('/'), ...entry.split('/'));
      if (existsSync(file)) return file.endsWith('.js')
        ? { command: process.execPath, args: [file, ...args] } : { command: file, args };
    }
  }
  return wrapWindowsCli(command, args);
}

function resolveCodex() {
  if (!windows) return { command: 'codex', args: launchArgs };
  for (const folder of (process.env.PATH ?? '').split(delimiter).filter(isAbsolute)) {
    const entry = join(folder, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    if (existsSync(entry)) return { command: process.execPath, args: [entry, ...launchArgs], standaloneNpm: true };
    for (const extension of ['.exe', '.cmd', '.bat', '.ps1']) {
      const command = join(folder, `codex${extension}`);
      if (existsSync(command)) return wrapWindowsCli(command, launchArgs);
    }
  }
  return { command: 'codex.exe', args: launchArgs };
}

export const degraded = reason => ({ type: 'degraded', reason, forcedReadOnly: true });

const deniedPermission = reason => ({ allowed: false, decision: 'deny', reason });

export async function permissionDecision(req, request, signal) {
  if (signal.aborted) return deniedPermission('cancelled');
  if (!req.onPermissionRequest) return deniedPermission('missing_permission_handler');
  try {
    const result = await req.onPermissionRequest(request, signal);
    if (signal.aborted) return deniedPermission('cancelled');
    const decision = result === true ? 'allow' : typeof result === 'string' ? result : result?.decision ?? result?.behavior;
    const response = { allowed: ['allow', 'allow_session'].includes(decision), decision: decision || 'deny' };
    for (const key of ['actor', 'rule', 'reason']) {
      if (typeof result?.[key] === 'string') response[key] = result[key];
    }
    return response;
  } catch {
    return deniedPermission('permission_handler_error');
  }
}

export async function permissionAllowed(req, request, signal) {
  return (await permissionDecision(req, request, signal)).allowed;
}

async function stopProcess(child) {
  if (!child.pid) return;
  if (windows) {
    // Kill the tree before closing the app server's input, while its PID is still available.
    if (child.exitCode === null && child.signalCode === null) {
      const command = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
      await runLocalProcess({ command, args: ['/PID', String(child.pid), '/T', '/F'] }, { timeoutMs: 3000 });
      child.kill();
    }
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch { child.kill(); }
  }
}

export function openStdioRpc({
  command, args, env, cwd, spawnImpl = spawn, signal, timeoutMs = 600000, handshakeTimeoutMs = 15000,
}) {
  signal?.throwIfAborted();
  const child = spawnImpl(command, args, {
    cwd, env, shell: false, windowsHide: true, detached: !windows,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const controller = new AbortController();
  const stop = error => controller.abort(error);
  const abort = () => stop(signal.reason);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();

  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const messages = on(lines, 'line', { signal: controller.signal, close: ['close'] });
  const outputClosed = new AbortController();
  const permissionSignal = AbortSignal.any([controller.signal, outputClosed.signal]);
  lines.once('close', () => outputClosed.abort());
  child.on('error', stop);
  child.stdin.on('error', stop);
  child.stdout.on('error', stop);
  let stderr = Buffer.alloc(0);
  child.stderr?.on('data', chunk => {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    stderr = bytes.length >= 8192
      ? Buffer.from(bytes.subarray(-8192))
      : Buffer.concat([stderr.subarray(Math.max(0, stderr.length + bytes.length - 8192)), bytes]);
  });
  child.stderr?.on('error', stop);

  const expire = () => stop(Object.assign(new Error('RPC timeout'), { code: 'TIMEOUT' }));
  let timer = setTimeout(expire, handshakeTimeoutMs).unref();

  return {
    signal: controller.signal,
    abort: stop,
    stderr: () => stderr.toString('utf8'),
    ready() { clearTimeout(timer); timer = setTimeout(expire, timeoutMs).unref(); },
    send(message) {
      controller.signal.throwIfAborted();
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
    },
    async *receive() {
      try {
        for await (const [line] of messages) {
          controller.signal.throwIfAborted();
          if (line.trim()) yield JSON.parse(line);
        }
        // ENOENT can arrive just before stdout closes.
        controller.signal.throwIfAborted();
      } catch (error) {
        throw controller.signal.reason ?? error;
      }
    },
    async approve(req, request, requestSignal) {
      return (await this.decide(req, request, requestSignal)).allowed;
    },
    async decide(req, request, requestSignal) {
      const signal = requestSignal ? AbortSignal.any([permissionSignal, requestSignal]) : permissionSignal;
      if (signal.aborted) return deniedPermission('cancelled');
      let cancel;
      try {
        return await Promise.race([
          new Promise(resolve => {
            cancel = () => resolve(deniedPermission('cancelled'));
            signal.addEventListener('abort', cancel, { once: true });
          }),
          permissionDecision(req, request, signal),
        ]);
      } finally {
        signal.removeEventListener('abort', cancel);
      }
    },
    async close() {
      clearTimeout(timer);
      stop(new Error('RPC closed'));
      signal?.removeEventListener('abort', abort);
      await messages.return();
      lines.close();
      await stopProcess(child);
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr?.destroy();
    },
  };
}

export function createCodexAppAdapter({
  command, args, spawnImpl, providerId, baseUrl, apiKey, model, timeoutMs, handshakeTimeoutMs,
} = {}) {
  async function probe() {
    if (!command && !spawnImpl && inWorker()) return { status: 'offline', detail: '当前由工人进程托管，模型入口停用' };
    return command || spawnImpl || !windows || existsSync(resolveCodex().command)
      ? { status: 'ready' }
      : { status: 'missing', detail: '未找到本机 Codex CLI' };
  }
  async function* dispatch(req) {
    const writing = req.mode === 'write';
    const cwd = (writing && req.worktreePath) || req.project;
    const direct = writing && req.approvalTier === 'full' && req.permissionMode !== 'read_only';
    const sandbox = direct ? 'danger-full-access' : writing ? 'workspace-write' : 'read-only';
    const approvalPolicy = direct ? 'never' : 'on-request';
    let rpc;
    let stage = 1;
    let text = '';
    let threadId, turnId;
    let turnEnded = false;
    const items = new Map();
    const ownTurn = params => turnId && params?.threadId === threadId && params.turnId === turnId;
    const itemKey = itemId => `${threadId}:${turnId}:${itemId}`;
    const changesOf = changes => Array.isArray(changes) ? changes : [];
    const resumeId = !providerId && !writing && !req.guest ? req.session?.nativeSessionId : undefined;

    // Only activity accepted for this turn resets the idle timeout.
    function onProgress(event) {
      if (event.kind !== 'text' || event.text) rpc.ready();
      req.onActivity?.(event);
    }
    async function respondToApproval(msg, decisions) {
      const params = msg.params ?? {};
      let allowed = false;
      let reason;
      let approval = { ...params, method: msg.method, id: msg.id };
      if (writing && stage >= 3) {
        const fileChange = msg.method === 'item/fileChange/requestApproval';
        const modern = fileChange || msg.method === 'item/commandExecution/requestApproval';
        if (modern) {
          const { itemId, startedAtMs, grantRoot, changes, targets, target, command, cwd } = params;
          approval = { method: msg.method, id: msg.id, threadId: params.threadId, turnId: params.turnId,
            itemId, startedAtMs, grantRoot, changes, targets, target, command, cwd };
        }
        const item = modern && turnId && nonBlank(params.itemId)
          ? items.get(itemKey(params.itemId)) : undefined;
        if (modern && threadId && params.threadId !== undefined && params.threadId !== threadId) {
          reason = 'thread_id_mismatch';
        } else if (modern && turnId && params.turnId !== undefined && params.turnId !== turnId) {
          reason = 'turn_id_mismatch';
        } else if (item && item.type !== (fileChange ? 'fileChange' : 'commandExecution')) {
          reason = 'item_type_mismatch';
        } else if (item?.type === 'fileChange') {
          const { version } = item;
          const scope = item.approvalScope ??= new AbortController();
          let deniedByPolicy;
          item.pending++;
          try {
            allowed = await rpc.approve(req, {
              ...approval, changes: item.changes, targets: undefined, target: undefined, command: undefined, cwd: undefined,
            }, scope.signal);
            deniedByPolicy = !allowed && !scope.signal.aborted;
            // Drain patch notifications already available on stdio before sending the decision.
            await afterIo();
          } finally {
            item.pending--;
          }
          if (item.version !== version || scope.signal.aborted) {
            allowed = false;
            if (!deniedByPolicy) reason = 'file_patch_changed';
          }
          if (allowed && !turnEnded && !rpc.signal.aborted) item.approved = true;
        } else {
          if (item) approval = { ...approval, command: item.command, cwd: item.cwd };
          allowed = await rpc.approve(req, approval);
        }
      }
      if (turnEnded || rpc.signal.aborted) return;
      if (reason) req.onPermissionRequest?.reportDenial?.(approval, reason);
      rpc.send({ id: msg.id, result: { decision: decisions[allowed ? 0 : 1] } });
    }

    try {
      if ((await probe()).status === 'offline') {
        yield degraded('handshake_failed');
        return;
      }
      const launch = command ? resolveNpmCli(command, '@openai/codex', ['bin/codex.js'], args ?? launchArgs) : resolveCodex();
      const argv = [...(!command && args ? args : launch.args),
        '-c', `sandbox="${sandbox}"`, '-c', `sandbox_mode="${sandbox}"`, '-c', `approval_policy="${approvalPolicy}"`];
      const selectedModel = nonBlank(req.model) ?? nonBlank(model);
      const env = { ...process.env, AGENT_CROSS_CALL: '1' };
      // The desktop registered Core launch contract does not apply to the standalone npm CLI.
      if (launch.standaloneNpm) delete env.CODEX_WINDOWS_REGISTERED_CORE;
      if (providerId || baseUrl || apiKey) {
        if (!/^[a-zA-Z0-9_-]+$/.test(providerId ?? '') || !baseUrl || !apiKey || !selectedModel) {
          yield degraded('handshake_failed');
          return;
        }
        const url = new URL(baseUrl);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
          yield degraded('handshake_failed');
          return;
        }
        const prefix = `model_providers.${providerId}`;
        argv.push('-c', `model_provider=${JSON.stringify(providerId)}`,
          '-c', `${prefix}.name=${JSON.stringify(providerId)}`,
          '-c', `${prefix}.base_url=${JSON.stringify(baseUrl)}`,
          '-c', `${prefix}.env_key=${JSON.stringify(providerEnvKey)}`,
          '-c', `${prefix}.requires_openai_auth=false`,
          '-c', `${prefix}.wire_api="responses"`,
          '-c', `shell_environment_policy.set.${providerEnvKey}=""`);
        env[providerEnvKey] = apiKey;
      }

      rpc = openStdioRpc({
        command: launch.command, args: argv, env, cwd, spawnImpl, signal: req.signal, timeoutMs,
        handshakeTimeoutMs: req.handshakeTimeoutMs ?? handshakeTimeoutMs,
      });
      rpc.send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'agentdialogue', version: APP_VERSION } } });
      for await (const msg of rpc.receive()) {
        if (stage >= 3 && msg.id == null && msg.method?.startsWith('item/')
          && !codexActivity(onProgress, msg, threadId, turnId)) continue;
        if (msg.method && msg.id != null) {
          const decisions = approvalMethods.get(msg.method);
          if (!decisions) {
            rpc.send({ id: msg.id, error: { code: -32601, message: 'Unsupported server request' } });
            turnEnded = true;
            yield degraded('no_tool_call_support');
            return;
          }
          void respondToApproval(msg, decisions).catch(rpc.abort);
        } else if (!msg.method && msg.id === stage && stage <= 3) {
          if (msg.error || !msg.result) throw new Error('RPC request failed');
          if (stage === 1) {
            rpc.send({ method: 'initialized' });
            rpc.send({
              id: 2, method: resumeId ? 'thread/resume' : 'thread/start',
              params: { cwd, sandbox, approvalPolicy, model: selectedModel, threadId: resumeId },
            });
          } else if (stage === 2) {
            threadId = msg.result.thread?.id;
            if (!threadId) throw new Error('Missing thread ID');
            const prompt = contextualPrompt(req);
            rpc.ready();
            rpc.send({
              id: 3, method: 'turn/start',
              params: {
                threadId, effort: nonBlank(req.effort),
                input: [{ type: 'text', text: writing ? prompt : `${readOnlyBoundary}\n\n${prompt}`, textElements: [] }],
              },
            });
          } else {
            const id = nonBlank(msg.result.turn?.id);
            if (turnId && id && id !== turnId) throw new Error('Turn ID mismatch');
            turnId ??= id;
          }
          stage++;
        } else if (stage >= 3 && msg.method === 'turn/started'
          && (msg.params?.threadId === undefined || msg.params.threadId === threadId)) {
          turnId ??= nonBlank(msg.params?.turn?.id) ?? nonBlank(msg.params?.turnId);
        } else if (msg.method === 'item/started' && ownTurn(msg.params)) {
          const { item } = msg.params;
          if (!nonBlank(item?.id) || items.has(itemKey(item.id))) continue;
          if (item.type === 'fileChange') {
            items.set(itemKey(item.id), { type: item.type, changes: changesOf(item.changes), version: 1, pending: 0 });
          } else if (item.type === 'commandExecution') {
            items.set(itemKey(item.id), { type: item.type, command: item.command, cwd: item.cwd, version: 1 });
          }
        } else if (msg.method === 'item/fileChange/patchUpdated' && ownTurn(msg.params)) {
          const item = items.get(itemKey(msg.params.itemId));
          if (item?.type !== 'fileChange') continue;
          if (item.pending || item.approved) item.approvalScope?.abort('file_patch_changed');
          item.approvalScope = undefined;
          item.approved = false;
          item.changes = changesOf(msg.params.changes);
          item.version++;
        } else if (stage >= 3 && msg.method === 'item/agentMessage/delta') {
          text += msg.params?.delta ?? '';
        } else if (stage >= 3 && msg.method === 'turn/completed') {
          const { threadId: completedThread, turnId: completedTurn, turn } = msg.params ?? {};
          const completedId = completedTurn ?? turn?.id;
          if ((completedThread !== undefined && completedThread !== threadId)
            || (turnId && completedId !== undefined && completedId !== turnId)) continue;
          turnEnded = true;
          items.clear();
          if (msg.params?.turn?.status !== 'completed') throw new Error('Turn failed');
          if (text.trim()) yield { type: 'message', text, format: 'markdown', partial: false };
          if (!req.guest && !writing && !providerId) yield { type: 'session', nativeSessionId: threadId };
          return;
        }
      }
      throw new Error('RPC stream closed');
    } catch (error) {
      turnEnded = true;
      if (text.trim()) yield { type: 'message', text, format: 'markdown', partial: true };
      if (req.signal?.aborted) yield { type: 'error', code: 'CANCELLED', message: adapterErrors.CANCELLED };
      else if (stage < 3) yield degraded('handshake_failed');
      else {
        const code = error.code === 'TIMEOUT' ? 'TIMEOUT' : 'ADAPTER_ERROR';
        yield { type: 'error', code, message: adapterErrors[code] };
      }
    } finally {
      turnEnded = true;
      items.clear();
      await rpc?.close();
    }
  }

  return { probe, dispatch, auditArgs: ['codex', ...launchArgs] };
}

export function createCodexCliAdapter(id, options = {}) {
  const legacy = localReadOnly(id, { ...options, supportsEffort: true });
  const appConfigured = options.command || options.spawnImpl || options.baseUrl || options.providerId || options.apiKey;
  const app = createCodexAppAdapter({
    ...options,
    // The legacy registry supplies PowerShell wrapper arguments, not app-server arguments.
    args: options.command || options.spawnImpl ? options.args : undefined,
  });
  return {
    ...legacy,
    auditArgs: appConfigured ? app.auditArgs : legacy.auditArgs,
    async probe() {
      if (appConfigured) return app.probe();
      return legacy.probe();
    },
    dispatch(req) {
      const native = req.mode === 'write' || req.onPermissionRequest || (req.onActivity && !options.fixture) || appConfigured;
      return (native ? app : legacy).dispatch(req);
    },
  };
}
