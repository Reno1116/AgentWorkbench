import { geminiActivity } from '../rpc-activity.mjs';
import { existsSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { adapterErrors, readOnlyBoundary, runLocalProcess } from './local-readonly.mjs';

import { contextualPrompt } from '../relay.mjs';
import { checkHardBlock, isReadOnlyTool } from '../policy/hardblock.mjs';
import { formatRedlinesPrompt } from '../policy/redlines.mjs';
import { degraded, openStdioRpc } from './codex-app.mjs';

const TIMEOUT_MS = 10 * 60 * 1000;
const HISTORY_LIMIT = 8000;
const windows = process.platform === 'win32';
const TEXT_ARGS = ['--disable-slash-commands', '--output-format', 'text'];

export function findOnPath(command, extensions = windows ? ['.exe', '.cmd', '.ps1', '.bat', ''] : ['']) {
  for (const folder of (process.env.PATH ?? '').split(delimiter).filter(isAbsolute)) {
    for (const extension of extensions) {
      const full = join(folder, `${command}${extension}`);
      if (existsSync(full)) return full;
    }
  }
  return null;
}

export function onPath(command) {
  return Boolean(findOnPath(command));
}

const ACP_ARGS = ['acp', '--stdio', '--sandbox'];
const isWriting = req => req.mode === 'write' && req.permissionMode !== 'read_only';
const isFullWrite = req => isWriting(req) && req.approvalTier === 'full';
const launchArgs = (args, req) => isFullWrite(req) && req.onPermissionRequest
  ? args.filter(arg => arg !== '--sandbox') : args;
const readonlyToolHint = '优先使用内置读文件、列目录和搜索工具，尽量避免调用 run_command。';
const inputPaths = ['AbsolutePath', 'DirectoryPath', 'SearchPath', 'SearchDirectory', 'TargetFile',
  'Path', 'FilePath', 'file_path', 'path', 'target', 'targets'];
const unattended = () => ['AGENT_UNATTENDED', 'BROCO_IN_WORKER', 'AGENT_CROSS_CALL']
  .some(key => process.env[key] === '1');

function permissionOption(options, allowed) {
  const kinds = allowed ? ['allow_once', 'allow', 'allow_always'] : ['reject_once', 'reject_always'];
  for (const kind of kinds) {
    const option = options.find(option => option.kind === kind && typeof option.optionId === 'string');
    if (option) return option.optionId;
  }
}

function mergeToolCall(previous, current) {
  const fields = Object.fromEntries(Object.entries(current).filter(([, value]) => value != null));
  const input = {
    ...previous?.input, ...current.rawInput, ...current.args, ...current.input,
  };
  const locations = [...(previous?.locations ?? []),
    ...(Array.isArray(current.locations) ? current.locations : [])]
    .filter(loc => typeof loc?.path === 'string' && loc.path.trim())
    .map(loc => ({ ...loc, path: loc.path.trim().replace(/^\/(?=[a-z]:[\\/])/i, '') }));
  const merged = { ...previous, ...fields, input,
    locations: [...new Map(locations.map(loc => [loc.path, loc])).values()] };
  for (const key of inputPaths) {
    if (typeof input[key] === 'string') input[key] = input[key].trim().replace(/^\/(?=[a-z]:[\\/])/i, '');
  }
  return merged;
}

function diagnosticLabel(value, fallback) {
  return /^[a-z][a-z0-9_./:-]{0,79}$/i.test(value ?? '') && !/^(?:sk-|ghp_|AKIA)/i.test(value) ? value : fallback;
}

function denialSummary(denials) {
  return denials.map(({ name, rule, reason }) => `${name} · ${[rule, reason].filter(Boolean).join(' · ')}`).join('；') || '无';
}

export function gemini({ fixture, binary, args = ACP_ARGS, spawnImpl, handshakeTimeoutMs = 15000 } = {}) {
  const findBinary = () => binary ?? findOnPath('agy', windows ? ['.exe'] : ['']);

  async function probe() {
    if (fixture) return { status: 'ready', detail: 'Gemini 测试替身' };
    if (unattended()) {
      return { status: 'offline', detail: '当前由工人进程托管，agy 入口停用' };
    }
    return findBinary()
      ? { status: 'ready', detail: '通过本机 agy ACP 沙箱接入' }
      : { status: 'missing', detail: '未安装 agy' };
  }

  async function* dispatchText({ project, prompt, signal, mode, model, history, guest, allowSilence, instruction }) {
    if (mode !== 'chat') {
      yield { type: 'error', code: 'ADAPTER_OFFLINE', message: 'agy 入口不可用' };
      return;
    }
    const args = [...TEXT_ARGS];
    if (model) args.push('--model', model);
    const boundary = '只做项目内的只读分析和回答。只能用纯文字回复。不要尝试调用任何工具。不要执行终端命令、访问凭据、调用其他模型或启动后台任务。';
    args.push(`--print=${boundary}\n\n${contextualPrompt({ prompt, history, guest, allowSilence, instruction, historyLimit: HISTORY_LIMIT })}`);
    const invocation = fixture(args);
    if (invocation?.command !== process.execPath) {
      yield { type: 'error', code: 'ADAPTER_OFFLINE', message: 'Gemini 测试替身仅允许运行 Node' };
      return;
    }
    const { stdout, stderr, failure } = await runLocalProcess(invocation, {
      project, signal, timeoutMs: TIMEOUT_MS, captureStderr: true,
    });
    const text = stdout.trim();
    if (text) yield { type: 'message', text, format: 'markdown', partial: Boolean(failure) };
    if (failure) yield { type: 'error', code: failure, message: failure === 'CANCELLED' ? '已取消回合' : 'agy 调用失败' };
    else if (!text) {
      if (/no output produced|permission that headless mode cannot prompt|auto-denied/i.test(stderr)) {
        yield { type: 'error', code: 'TOOL_DENIED', message: 'agy 在无头模式下尝试调用受限工具被自动拒绝，未生成文字。请改用不需要执行命令的提问方式。' };
      } else if (!allowSilence) {
        yield { type: 'error', code: 'EMPTY_REPLY', message: 'agy 未返回任何文字' };
      }
    }
  }

  async function* dispatch(req) {
    if (req.unattended === true || (!fixture && unattended())) {
      yield {
        ...degraded('interactive_only'),
        detail: 'Gemini/agy 仅限用户前台交互，禁止进入无人值守任务',
      };
      return;
    }
    if (fixture) {
      yield* dispatchText(req);
      return;
    }
    const command = findBinary();
    if (!command) {
      yield degraded('sandbox_unavailable');
      return;
    }

    const writing = isWriting(req);
    const cwd = (writing && req.worktreePath) || req.project;
    let rpc;
    let stage = 1;
    let session;
    let text = '';
    let stopReason;
    const toolCalls = new Map();
    const toolEvents = new Map();
    const denials = [];
    const diagnostics = () => {
      const events = [...toolEvents.values()].slice(-3).map(event => event.summary).join('；') || '无';
      return `被拒工具与原因: ${denialSummary(denials)}；最近工具事件: ${events}；stderr 尾部缓冲: ${rpc.stderr() ? '有输出' : '无输出'}`;
    };
    try {
      rpc = openStdioRpc({
        command, args: launchArgs(args, req), cwd, spawnImpl, signal: req.signal, timeoutMs: TIMEOUT_MS,
        handshakeTimeoutMs: req.handshakeTimeoutMs ?? handshakeTimeoutMs,
      });
      rpc.send({
        id: 1, method: 'initialize',
        params: { protocolVersion: 1, clientCapabilities: {} },
      });
      for await (const msg of rpc.receive()) {
        if (msg.method === 'session/request_permission' && msg.id != null) {
          const { sessionId, toolCall, options } = msg.params ?? {};
          const valid = (stage === 3 || stage === 4) && toolCall && (sessionId == null || sessionId === session.sessionId);
          let decision = { allowed: false, reason: 'invalid_permission_request' };
          let name;
          if (valid) {
            const merged = mergeToolCall(toolCalls.get(toolCall.toolCallId), toolCall);
            const { input } = merged;
            const command = input.command ?? input.CommandLine ?? merged.command;
            name = diagnosticLabel(merged.toolName ?? merged.name, command ? 'run_command' : diagnosticLabel(merged.kind, 'unknown_tool'));
            if (stage === 4) {
              decision.reason = 'recovery_no_tools';
            } else if (req.onPermissionRequest) {
              decision = await rpc.decide(req, { ...msg.params, method: msg.method, id: msg.id,
                sessionId: session.sessionId, toolCall: merged });
            } else {
              const localTool = { ...input, name: merged.toolName ?? merged.name ?? (merged.kind === 'search' ? 'read' : merged.kind),
                kind: merged.kind, method: input.method ?? merged.method, content: input.content ?? input.Content ?? merged.content,
                command, target: undefined };
              const targets = [merged.target, merged.targets, ...inputPaths.map(key => input[key]),
                ...merged.locations.map(location => location.path)].filter(value => value !== undefined).flat();
              if (!writing && msg.params.cwd === undefined && input.BypassSandbox !== true
                && merged.BypassSandbox !== true && isReadOnlyTool(localTool)) {
                const ctx = { workspaceRoot: cwd, cwd };
                const blocks = [checkHardBlock(localTool, ctx),
                  ...targets.map(target => checkHardBlock({ ...localTool, target }, ctx))];
                const block = blocks.find(verdict => verdict.block);
                decision = block ? { ...block, allowed: false } : { allowed: true };
              } else {
                decision.reason = writing ? 'missing_permission_handler' : 'readonly_fallback';
              }
            }
          }
          const candidates = Array.isArray(options) ? options : [];
          const accepted = decision.allowed ? permissionOption(candidates, true) : undefined;
          if (valid && accepted === undefined) {
            const reason = decision.allowed ? 'missing_allow_option' : decision.reason ?? decision.decision;
            denials.push({ name, rule: diagnosticLabel(decision.rule, undefined),
              reason: typeof reason === 'string' && /^[\p{L}\p{N}_ :：，。、（）「」-]{1,140}$/u.test(reason)
                && !/(?:sk-|ghp_|AKIA|token|secret|password|bearer)/i.test(reason) ? reason : 'permission_denied' });
          }
          const optionId = accepted ?? permissionOption(candidates, false);
          const outcome = optionId === undefined ? { outcome: 'cancelled' } : { outcome: 'selected', optionId };
          rpc.send({ id: msg.id, result: { outcome } });
        } else if (msg.method && msg.id != null) {
          rpc.send({ id: msg.id, error: { code: -32601, message: 'Unsupported client method' } });
        } else if (!msg.method && msg.id === stage) {
          if (msg.error || !msg.result) throw new Error('ACP request failed');
          if (stage === 1) {
            if (msg.result.protocolVersion !== 1) throw new Error('Unsupported ACP version');
            rpc.send({ id: 2, method: 'session/new', params: { cwd, mcpServers: [] } });
          } else if (stage === 2) {
            const { sessionId, availableModes, availableModels, modes, models } = msg.result;
            if (!sessionId) throw new Error('Missing ACP session ID');
            session = { sessionId, availableModes: availableModes ?? modes?.availableModes,
              availableModels: availableModels ?? models?.availableModels };
            const prompt = contextualPrompt({ ...req, historyLimit: HISTORY_LIMIT });
            const boundary = writing ? (isFullWrite(req) ? formatRedlinesPrompt() : '')
              : `${readOnlyBoundary}\n${readonlyToolHint}`;
            rpc.ready();
            rpc.send({
              id: 3, method: 'session/prompt',
              params: {
                sessionId,
                prompt: [{ type: 'text', text: [boundary, prompt].filter(Boolean).join('\n\n') }],
              },
            });
          } else {
            const reason = msg.result.stopReason ?? 'unknown';
            stopReason = diagnosticLabel(reason, 'unexpected');
            if (reason === 'cancelled' || !['end_turn', 'max_tokens', 'unknown', 'refusal', 'max_turn_requests'].includes(reason)) {
              throw Object.assign(new Error('ACP turn interrupted'), { code: reason === 'cancelled' ? 'CANCELLED' : 'ADAPTER_ERROR' });
            }
            if (stage === 3 && stopReason === 'end_turn' && !text.trim() && denials.length) {
              text = '';
              stopReason = undefined;
              stage = 4;
              rpc.send({ id: 4, method: 'session/prompt', params: {
                sessionId: session.sessionId,
                prompt: [{ type: 'text', text: `上一步工具调用已被策略拒绝（${denialSummary(denials)}）。请不要再执行命令，基于你已经获取的信息直接用中文回答用户。` }],
              } });
              continue;
            }
            if (text.trim()) yield { type: 'message', text, format: 'markdown', partial: false };
            else if (!req.allowSilence || denials.length) yield { type: 'error', code: 'EMPTY_REPLY',
              message: `agy 未返回文字${stopReason === 'unknown' && stage === 3 ? '' : `（stopReason: ${stopReason}）`} · ${diagnostics()}` };
            return;
          }
          stage++;
        } else if (msg.method === 'session/update' && (stage === 3 || stage === 4) && msg.params?.sessionId === session.sessionId) {
          const update = msg.params.update;
          if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
            const chunk = update.content.text;
            if (typeof chunk === 'string') {
              req.onActivity?.({ kind: 'text', text: chunk });
              text += chunk;
            }
          } else if (update?.sessionUpdate === 'agent_thought_chunk') {
            req.onActivity?.({ kind: 'thinking' });
          } else if (['tool_call', 'tool_call_update'].includes(update?.sessionUpdate) && update.toolCallId != null) {
            const call = mergeToolCall(toolCalls.get(update.toolCallId), update);
            toolCalls.set(update.toolCallId, call);
            const kind = diagnosticLabel(call.kind, 'unknown_kind');
            const title = diagnosticLabel(call.title, undefined);
            const name = diagnosticLabel(call.toolName ?? call.name, title ?? kind);
            const status = diagnosticLabel(call.status, 'unknown_status');
            geminiActivity(req.onActivity, call, name, status);
            toolEvents.delete(update.toolCallId);
            toolEvents.set(update.toolCallId, { name, title, kind, status, summary: `${name} (${kind}, ${status})` });
          }
        }
      }
      throw new Error('ACP stream closed');
    } catch (error) {
      if (text.trim()) yield { type: 'message', text, format: 'markdown', partial: true };
      if (req.signal?.aborted || error.code === 'CANCELLED') yield { type: 'error', code: 'CANCELLED', message: adapterErrors.CANCELLED };
      else if (error.code === 'ENOENT' || error.code === 'EACCES') yield degraded('sandbox_unavailable');
      else if (stage < 3) yield degraded('handshake_failed');
      else {
        const code = error.code === 'TIMEOUT' ? 'TIMEOUT' : 'ADAPTER_ERROR';
        yield { type: 'error', code, message: `${adapterErrors[code]}${stopReason ? `（stopReason: ${stopReason}）` : ''} · ${diagnostics()}` };
      }
    } finally {
      await rpc?.close();
    }
  }

  const auditArgs = fixture ? ['fixture', 'gemini', ...TEXT_ARGS, '--print=<prompt>'] : ['agy', ...ACP_ARGS];
  return { probe, dispatch, interactiveOnly: true, auditArgs,
    auditArgsFor: req => fixture ? auditArgs : launchArgs(auditArgs, req) };
}
