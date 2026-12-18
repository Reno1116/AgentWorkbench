import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { createCodexAppAdapter, openStdioRpc } from '../lib/control/adapters/codex-app.mjs';
import { codexGala } from '../lib/control/adapters/codex-gala.mjs';
import { codexMe } from '../lib/control/adapters/codex-me.mjs';
import { gemini } from '../lib/control/adapters/gemini.mjs';
import { readOnlyBoundary } from '../lib/control/adapters/local-readonly.mjs';
import { formatRedlinesPrompt } from '../lib/control/policy/redlines.mjs';

const keys = ['AGENT_UNATTENDED', 'BROCO_IN_WORKER', 'AGENT_CROSS_CALL'];
const request = { project: process.cwd(), mode: 'write', prompt: 'mock prompt' };
const fallback = reason => ({ type: 'degraded', reason, forcedReadOnly: true });

test('stdio RPC retains the final 8192 stderr bytes and exposes structured permission decisions', async () => {
  const stderr = new PassThrough();
  const child = new PassThrough();
  Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr });
  const rpc = openStdioRpc({ spawnImpl: (_command, _args, options) => {
    assert.deepEqual(options.stdio, ['pipe', 'pipe', 'pipe']);
    return child;
  } });
  try {
    stderr.write(Buffer.alloc(9000, 'a'));
    stderr.write('末尾');
    assert.equal(rpc.stderr(), 'a'.repeat(8186) + '末尾');
    const result = { decision: 'deny', actor: 'policy:hardblock', rule: 'R1', reason: 'outside_workspace' };
    assert.deepEqual(await rpc.decide({ onPermissionRequest: () => result }, {}), { ...result, allowed: false });
  } finally {
    await rpc.close();
  }
});

function foreground(t) {
  for (const key of keys) {
    const saved = process.env[key];
    delete process.env[key];
    t.after(() => {
      if (saved === undefined) delete process.env[key];
      else process.env[key] = saved;
    });
  }
}

function mock(handler, ...argv) {
  return ['-e', `
    const assert = require('node:assert/strict');
    const lines = require('node:readline').createInterface({ input: process.stdin });
    const send = message => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));
    const reply = (id, result) => send({ id, result });
    let step = 0;
    lines.on('line', line => {
      const msg = JSON.parse(line);
      assert.equal(msg.jsonrpc, '2.0');
      (${handler})(msg, ++step, send, reply, assert);
    });
  `, '--', ...argv];
}

async function collect(adapter, req = request) {
  const events = [];
  for await (const event of adapter.dispatch(req)) events.push(event);
  return events;
}

for (const [label, factory, writing, provider, blankSettings, direct] of [
  ['full project write', codexMe, true, undefined, false, true],
  ['custom provider', createCodexAppAdapter, true, 'compatible'],
  ['gala with explicit provider', codexGala, true, 'gala'],
  ['gala CLI without provider or model settings', codexGala, true, undefined, true],
  ['me read-only callback', codexMe, false, undefined],
]) {
  test(`Codex ${label} handshakes and answers modern and legacy approval IDs`, async () => {
    const args = mock((msg, step, send, reply, assert) => {
      const argv = process.argv.slice(1);
      const writing = argv.includes('--writing');
      const direct = argv.includes('--direct');
      const blankSettings = argv.includes('--blank-settings');
      const provider = argv.find(arg => arg.startsWith('--provider='))?.split('=')[1];
      if (step === 1) {
        assert.equal(msg.jsonrpc, '2.0');
        assert.equal(msg.id, 1);
        assert.equal(msg.method, 'initialize');
        assert.equal(msg.params?.clientInfo?.name, 'agentdialogue');
        assert.match(msg.params?.clientInfo?.version ?? '', /^\d+\.\d+\.\d+/);
        assert.equal(process.env.AGENT_CROSS_CALL, '1');
        assert.ok(argv.includes(direct ? 'sandbox="danger-full-access"' : writing ? 'sandbox="workspace-write"' : 'sandbox="read-only"'));
        if (writing) assert.ok(argv.includes(direct ? 'approval_policy="never"' : 'approval_policy="on-request"'));
        if (provider) {
          assert.ok(argv.includes(`model_provider="${provider}"`));
          assert.ok(argv.includes(`model_providers.${provider}.base_url="http://mock.invalid/v1"`));
          assert.ok(argv.includes(`model_providers.${provider}.env_key="AGENTDIALOGUE_CODEX_PROVIDER_KEY"`));
          assert.ok(argv.includes('shell_environment_policy.set.AGENTDIALOGUE_CODEX_PROVIDER_KEY=""'));
          assert.equal(process.env.AGENTDIALOGUE_CODEX_PROVIDER_KEY, 'mock-secret');
          assert.ok(!argv.some(arg => arg.includes('mock-secret')));
        } else {
          assert.ok(!argv.some(arg => arg.startsWith('model_provider=') || arg.startsWith('model_providers.')));
        }
        reply(msg.id, {});
      } else if (step === 2) {
        assert.equal(msg.method, 'initialized');
      } else if (step === 3) {
        assert.equal(msg.method, 'thread/start');
        assert.equal(msg.params.sandbox, direct ? 'danger-full-access' : writing ? 'workspace-write' : 'read-only');
        assert.equal(msg.params.approvalPolicy, direct ? 'never' : 'on-request');
        if (blankSettings) assert.ok(!Object.hasOwn(msg.params, 'model'));
        else assert.equal(msg.params.model, 'mock-model');
        reply(msg.id, { thread: { id: 'thread-a' } });
      } else if (step === 4) {
        assert.equal(msg.method, 'turn/start');
        if (blankSettings) assert.ok(!Object.hasOwn(msg.params, 'effort'));
        else assert.equal(msg.params.effort, 'medium');
        assert.match(msg.params.input[0].text, /mock prompt/);
        reply(msg.id, { turn: { id: 'turn-a' } });
        send({ id: 'cmd-1', method: 'item/commandExecution/requestApproval', params: { command: 'fixture' } });
        send({ id: 51, method: 'item/fileChange/requestApproval', params: {} });
        send({ id: 52, method: 'execCommandApproval', params: {} });
        send({ id: 53, method: 'applyPatchApproval', params: {} });
      } else {
        const ids = ['cmd-1', 51, 52, 53];
        const expected = [writing ? 'accept' : 'decline', 'decline', writing ? 'approved' : 'denied', 'denied'];
        assert.equal(msg.id, ids[step - 5]);
        assert.equal(msg.result.decision, expected[step - 5]);
        if (step === 8) {
          send({ method: 'item/agentMessage/delta', params: { delta: 'codex reply' } });
          send({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
        }
      }
    }, ...(direct ? ['--direct'] : []), ...(writing ? ['--writing'] : []), ...(provider ? [`--provider=${provider}`] : []),
    ...(blankSettings ? ['--blank-settings'] : []));
    const calls = [];
    const adapter = factory({
      command: process.execPath, args, model: blankSettings ? '' : 'mock-model',
      ...(provider ? { providerId: provider, baseUrl: 'http://mock.invalid/v1', apiKey: 'mock-secret' } : {}),
    });
    assert.deepEqual(adapter.auditArgs, ['codex', 'app-server', '--stdio']);
    const events = await collect(adapter, {
      ...request, approvalTier: direct ? 'full' : 'auto', mode: writing ? 'write' : 'chat',
      model: '', effort: blankSettings ? '' : 'medium',
      onPermissionRequest: permission => {
        calls.push(permission.id);
        if (permission.id === 53) throw new Error('mock callback failure');
        return permission.id === 'cmd-1' || permission.id === 52 ? 'allow' : 'decline';
      },
    });
    assert.deepEqual(calls, writing ? ['cmd-1', 51, 52, 53] : []);
    assert.deepEqual(events[0], { type: 'message', text: 'codex reply', format: 'markdown', partial: false });
    assert.equal(events.length, writing ? 1 : 2);
  });
}

test('Codex rejects unsuccessful initialize and times out silent initialize', async () => {
  const command = process.execPath;
  const bad = mock((msg, step, send) => send({ id: msg.id, error: { code: -32600, message: 'mock' } }));
  assert.deepEqual(await collect(createCodexAppAdapter({ command, args: bad })), [fallback('handshake_failed')]);
  const silent = mock(() => {});
  assert.deepEqual(await collect(createCodexAppAdapter({ command, args: silent, handshakeTimeoutMs: 300 })), [fallback('handshake_failed')]);
});

test('Codex request handshake timeout overrides the adapter while turn timeout is independent', async () => {
  const args = mock((msg, step, send, reply) => {
    if (msg.method === 'initialize') setTimeout(() => reply(msg.id, {}), 100);
    if (msg.method === 'thread/start') reply(msg.id, { thread: { id: 'thread' } });
  });
  const adapter = createCodexAppAdapter({ command: process.execPath, args, handshakeTimeoutMs: 1, timeoutMs: 30 });
  const events = await collect(adapter, { ...request, handshakeTimeoutMs: 1500 });
  assert.deepEqual(events.map(event => event.code), ['TIMEOUT']);
});

test('Codex degrades on an unknown approval method', async () => {
  const args = mock((msg, step, send) => send({ id: 99, method: 'item/newTool/requestApproval' }));
  const events = await collect(createCodexAppAdapter({ command: process.execPath, args }), {
    ...request, onPermissionRequest: () => assert.fail('unknown method must not reach callback'),
  });
  assert.deepEqual(events, [fallback('no_tool_call_support')]);
});

test('Codex abort closes the mock child while its approval callback is pending', async () => {
  const controller = new AbortController();
  let closed;
  const args = mock((msg, step, send, reply) => {
    if (msg.method === 'initialize') reply(msg.id, {});
    if (msg.method === 'thread/start') reply(msg.id, { thread: { id: 'thread' } });
    if (msg.method === 'turn/start') {
      reply(msg.id, { turn: { id: 'turn' } });
      send({ id: 40, method: 'item/fileChange/requestApproval', params: {} });
    }
  });
  const adapter = createCodexAppAdapter({
    command: process.execPath, args,
    spawnImpl(...args) {
      const child = spawn(...args);
      closed = new Promise(resolve => child.once('close', resolve));
      return child;
    },
  });
  const result = await collect(adapter, {
    ...request, signal: controller.signal,
    onPermissionRequest() {
      controller.abort();
      return new Promise(() => {});
    },
  });
  await closed;
  assert.deepEqual(result.map(event => event.code), ['CANCELLED']);
});

for (const firstDecision of ['allow', 'deny']) {
  test(`Codex retries the same item after patchUpdated without repeating a policy denial (${firstDecision})`, async () => {
    const scope = { threadId: 'thread', turnId: 'turn' };
    const change = { path: 'note.txt', kind: { type: 'update' }, diff: '+original' };
    const updated = { ...change, diff: '+updated' };
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const child = Object.assign(new PassThrough(), { stdin, stdout, stderr: new PassThrough() });
    const send = message => stdout.write(JSON.stringify(message) + '\n');
    const responses = [];
    stdin.on('data', data => {
      const msg = JSON.parse(data);
      if (msg.method === 'initialize') send({ id: msg.id, result: {} });
      else if (msg.method === 'thread/start') send({ id: msg.id, result: { thread: { id: scope.threadId } } });
      else if (msg.method === 'turn/start') {
        send({ id: msg.id, result: { turn: { id: scope.turnId } } });
        send({ method: 'item/started', params: { ...scope, item: { id: 'patch', type: 'fileChange', changes: [change] } } });
        send({ id: 91, method: 'item/fileChange/requestApproval', params: { ...scope, itemId: 'patch' } });
      } else if (msg.id === 91 || msg.id === 92) {
        responses.push(msg.result.decision);
        if (msg.id === 91) {
          send({ id: 92, method: 'item/fileChange/requestApproval', params: { ...scope, itemId: 'patch' } });
          return;
        }
        send({ method: 'turn/completed', params: { ...scope, turn: { id: scope.turnId, status: 'completed' } } });
      }
    });
    const signals = [];
    const calls = [];
    const callback = async (permission, signal) => {
      calls.push(permission.changes);
      signals.push(signal);
      if (permission.id === 92) return 'allow';
      if (firstDecision === 'deny') {
        setImmediate(() => send({ method: 'item/fileChange/patchUpdated',
          params: { ...scope, itemId: 'patch', changes: [updated] } }));
        return 'deny';
      }
      send({ method: 'item/fileChange/patchUpdated',
        params: { ...scope, itemId: 'patch', changes: [updated] } });
      await new Promise(resolve => setImmediate(resolve));
      return 'allow';
    };
    const denials = [];
    callback.reportDenial = (permission, reason) => denials.push([permission.id, reason]);
    const adapter = createCodexAppAdapter({ command: process.execPath, spawnImpl: () => child });
    assert.deepEqual(await collect(adapter, { ...request, onPermissionRequest: callback }), []);
    assert.deepEqual(calls, [[change], [updated]]);
    assert.deepEqual(responses, ['decline', 'accept']);
    assert.deepEqual(denials, firstDecision === 'allow' ? [[91, 'file_patch_changed']] : []);
    assert.ok(signals[0].aborted);
  });
}

test('Codex uses a turn/started notification with only turnId before turn/start replies', async () => {
  const args = mock((msg, step, send, reply, assert) => {
    const scope = { threadId: 'thread', turnId: 'turn' };
    if (msg.method === 'initialize') reply(msg.id, {});
    if (msg.method === 'thread/start') reply(msg.id, { thread: { id: scope.threadId } });
    if (msg.method === 'turn/start') {
      send({ method: 'turn/started', params: { turnId: scope.turnId } });
      send({ method: 'item/started', params: { ...scope,
        item: { id: 'command', type: 'commandExecution', command: 'git status', cwd: process.cwd() } } });
      send({ id: 91, method: 'item/commandExecution/requestApproval', params: { ...scope, itemId: 'command' } });
    } else if (msg.id === 91) {
      assert.equal(msg.result.decision, 'accept');
      reply(3, { turn: { id: scope.turnId } });
      send({ method: 'item/agentMessage/delta', params: { delta: 'Command decision matched' } });
      send({ method: 'turn/completed', params: { ...scope, turn: { id: scope.turnId, status: 'completed' } } });
    }
  });
  const adapter = createCodexAppAdapter({ command: process.execPath, args, timeoutMs: 1000 });
  const calls = [];
  const events = await collect(adapter, { ...request, onPermissionRequest: permission => {
    calls.push([permission.command, permission.cwd]);
    return 'allow';
  } });
  assert.deepEqual(calls, [['git status', process.cwd()]]);
  assert.equal(events[0]?.text, 'Command decision matched');
});

for (const [mode, approvalTier] of [['write', 'full'], ['write', 'auto'], ['chat', 'full']]) {
  test(`Gemini ACP ${mode} / ${approvalTier} handles BypassSandbox using permission options`, async t => {
    foreground(t);
    const fullWrite = mode === 'write' && approvalTier === 'full';
    const calls = [];
    const args = mock((msg, step, send, reply, assert) => {
      if (step === 1) {
        assert.equal(msg.method, 'initialize');
        assert.deepEqual(msg.params, {
          protocolVersion: 1, clientCapabilities: {},
        });
        reply(msg.id, { protocolVersion: 1 });
      } else if (step === 2) {
        assert.equal(msg.method, 'session/new');
        assert.deepEqual(msg.params, { cwd: process.cwd(), mcpServers: [] });
        reply(msg.id, { sessionId: 'mock-session', availableModes: [], availableModels: [] });
      } else if (step === 3) {
        assert.equal(msg.method, 'session/prompt');
        assert.equal(msg.params.sessionId, 'mock-session');
        assert.match(msg.params.prompt[0].text, /mock prompt/);
        const reject = { kind: 'reject_once', optionId: 'refuse' };
        const always = { kind: 'allow_always', optionId: 'persistent-grant' };
        const allow = { kind: 'allow', optionId: 'generic-grant' };
        const once = { kind: 'allow_once', optionId: 'grant' };
        for (const [id, options] of [
          [31, [always, reject, allow, once]], ['bypass-denied', [always, reject, once]],
          ['always-only', [always, reject]], ['generic-only', [allow, reject]],
        ]) {
          send({ id, method: 'session/request_permission', params: {
            sessionId: 'mock-session', toolCall: { name: 'RunCommand', args: { BypassSandbox: true }, kind: 'execute' },
            options,
          } });
        }
      } else {
        assert.equal(msg.id, [31, 'bypass-denied', 'always-only', 'generic-only'][step - 4]);
        const optionId = ['grant', 'refuse', 'persistent-grant', 'generic-grant'][step - 4];
        assert.deepEqual(msg.result, { outcome: { outcome: 'selected', optionId } });
        if (step === 7) {
          for (const text of ['gemini ', 'reply']) {
            send({ method: 'session/update', params: { sessionId: 'mock-session',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
          }
          reply(3, { stopReason: 'end_turn' });
        }
      }
    }, '--sandbox');
    const adapter = gemini({ binary: process.execPath, args, spawnImpl(command, args, options) {
      assert.equal(args.includes('--sandbox'), !fullWrite);
      const child = spawn(command, args, options);
      const write = child.stdin.write.bind(child.stdin);
      child.stdin.write = (data, ...args) => {
        const msg = JSON.parse(data);
        if (msg.method === 'session/prompt') {
          const text = msg.params.prompt[0].text;
          assert.equal(text.includes(readOnlyBoundary), mode === 'chat');
          assert.equal(text.includes('优先使用内置读文件'), mode === 'chat');
          assert.equal(text.includes(formatRedlinesPrompt()), fullWrite);
        }
        return write(data, ...args);
      };
      return child;
    } });
    assert.equal(adapter.interactiveOnly, true);
    const events = await collect(adapter, {
      ...request, mode, permissionMode: mode === 'write' ? 'write' : 'read_only', approvalTier,
      onPermissionRequest: permission => {
        calls.push([permission.id, permission.toolCall.args.BypassSandbox]);
        return permission.id === 'bypass-denied' ? 'decline' : 'allow';
      },
    });
    assert.deepEqual(calls, [31, 'bypass-denied', 'always-only', 'generic-only'].map(id => [id, true]));
    assert.deepEqual(events, [
      { type: 'message', text: 'gemini reply', format: 'markdown', partial: false },
    ]);
  });
}

for (const recoveryText of ['补救正文', '']) {
  test(`Gemini retries a denied empty turn once (${recoveryText ? 'reply' : 'diagnostics'})`, async t => {
    foreground(t);
    const args = mock((msg, step, send, reply, assert) => {
      const sessionId = 'same-session';
      const update = update => send({ method: 'session/update', params: { sessionId, update } });
      if (step === 1) reply(1, { protocolVersion: 1 });
      else if (step === 2) reply(2, { sessionId });
      else if (step === 3) {
        assert.equal(msg.id, 3);
        assert.match(msg.params.prompt[0].text, /优先使用内置读文件/);
        for (const name of ['OldEvent', 'ReadFile', 'Search', 'ListFiles']) {
          update({ sessionUpdate: 'tool_call', toolCallId: name, name, kind: 'read', status: 'pending',
            rawInput: { AbsolutePath: '/C:/fixture/note.txt' }, locations: [{}, { path: '/C:/fixture/note.txt' }] });
        }
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'ReadFile', status: 'failed' });
        send({ id: 50, method: 'session/request_permission', params: {
          toolCall: { toolCallId: 'ReadFile', rawInput: { DirectoryPath: '/C:/fixture' } },
          options: [{ kind: 'reject_once', optionId: 'reject' }],
        } });
      } else if (step === 4) {
        assert.equal(msg.id, 50);
        assert.equal(msg.result.outcome.optionId, 'reject');
        reply(3, { stopReason: 'end_turn' });
      } else {
        assert.equal(step, 5);
        assert.equal(msg.id, 4);
        assert.equal(msg.method, 'session/prompt');
        assert.equal(msg.params.sessionId, sessionId);
        assert.match(msg.params.prompt[0].text, /ReadFile.*R1.*outside_workspace/);
        if (process.argv[1]) update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: process.argv[1] } });
        reply(4, { stopReason: 'end_turn' });
      }
    }, recoveryText);
    const calls = [];
    const events = await collect(gemini({ binary: process.execPath, args }), {
      ...request, mode: 'chat', onPermissionRequest: permission => {
        calls.push(permission);
        return { decision: 'deny', rule: 'R1', reason: 'outside_workspace' };
      },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].sessionId, 'same-session');
    const { input, locations, name } = calls[0].toolCall;
    assert.equal(name, 'ReadFile');
    assert.deepEqual(input, { AbsolutePath: 'C:/fixture/note.txt', DirectoryPath: 'C:/fixture' });
    assert.deepEqual(locations, [{ path: 'C:/fixture/note.txt' }]);
    assert.equal(events.length, 1);
    if (recoveryText) assert.equal(events[0].text, recoveryText);
    else {
      assert.equal(events[0].code, 'EMPTY_REPLY');
      assert.match(events[0].message, /end_turn.*ReadFile.*R1.*outside_workspace.*Search.*ListFiles.*ReadFile \(read, failed\)/);
      assert.doesNotMatch(events[0].message, /OldEvent|C:\/fixture/);
    }
  });
}

test('Gemini fixture is available in a worker but an explicit unattended request blocks it', async t => {
  foreground(t);
  process.env.BROCO_IN_WORKER = '1';
  let fixtureCalls = 0;
  const adapter = gemini({
    fixture(args) {
      assert.ok(!args.includes('--effort'));
      assert.ok(args.includes('gemini-fixture-high'));
      fixtureCalls++;
      return { command: process.execPath, args: ['-e', 'console.log("fixture reply")'] };
    },
  });
  assert.equal((await adapter.probe()).status, 'ready');
  assert.deepEqual(adapter.auditArgs, ['fixture', 'gemini', '--disable-slash-commands', '--output-format', 'text', '--print=<prompt>']);
  assert.deepEqual(await collect(adapter, { ...request, mode: 'chat', model: 'gemini-fixture-high', effort: 'high' }), [
    { type: 'message', text: 'fixture reply', format: 'markdown', partial: false },
  ]);
  assert.equal((await collect(adapter, { ...request, mode: 'chat', unattended: true }))[0].reason, 'interactive_only');
  assert.equal(fixtureCalls, 1);
});

for (const key of [...keys, 'req.unattended']) {
  test(`Gemini blocks ${key} before any spawn`, async t => {
    foreground(t);
    if (keys.includes(key)) process.env[key] = '1';
    let spawns = 0;
    const adapter = gemini({
      binary: process.execPath, args: mock(() => {}), spawnImpl(...args) { spawns++; return spawn(...args); },
    });
    assert.deepEqual(await collect(adapter, { ...request, unattended: key === 'req.unattended' }), [
      { ...fallback('interactive_only'), detail: 'Gemini/agy 仅限用户前台交互，禁止进入无人值守任务' },
    ]);
    assert.equal(spawns, 0);
  });
}

test('Gemini degrades when the configured binary is missing or its handshake fails', async t => {
  foreground(t);
  const missing = gemini({ binary: join(process.cwd(), 'missing-acp-fixture', 'agy.exe') });
  assert.deepEqual(await collect(missing), [fallback('sandbox_unavailable')]);
  const args = mock((msg, step, send, reply) => reply(msg.id, { protocolVersion: 2 }));
  const incompatible = gemini({ binary: process.execPath, args });
  assert.deepEqual(await collect(incompatible), [fallback('handshake_failed')]);
});

for (const [stopReason, errorCode] of [
  ['cancelled', 'CANCELLED'], ['interrupted', 'ADAPTER_ERROR'], [undefined, 'ADAPTER_ERROR'],
  ['end_turn', null], ['max_tokens', null], ['unknown', null],
]) {
  test(`Gemini handles text followed by ${stopReason ?? 'a closed stream'}`, async t => {
    foreground(t);
    const args = mock((msg, step, send, reply) => {
      if (step === 1) reply(msg.id, { protocolVersion: 1 });
      else if (step === 2) reply(msg.id, { sessionId: 'stop-session' });
      else {
        send({ method: 'session/update', params: { sessionId: 'stop-session',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Collected text' } } } });
        const reason = process.argv[1];
        if (!reason) process.stdin.destroy();
        else {
          reply(msg.id, { stopReason: reason });
          send({ id: 91, method: 'session/request_permission', params: { sessionId: 'stop-session', toolCall: {} } });
        }
      }
    }, ...(stopReason ? [stopReason] : []));
    let closed;
    let permissions = 0;
    const adapter = gemini({
      binary: process.execPath, args, handshakeTimeoutMs: 1,
      spawnImpl(...args) {
        const child = spawn(...args);
        closed = new Promise(resolve => child.once('close', resolve));
        return child;
      },
    });
    const events = await collect(adapter, { ...request, handshakeTimeoutMs: 1500,
      onPermissionRequest: () => { permissions++; } });
    await closed;
    assert.equal(permissions, 0);
    assert.deepEqual(events[0], { type: 'message', text: 'Collected text', format: 'markdown', partial: Boolean(errorCode) });
    assert.deepEqual(events.slice(1).map(event => event.code), errorCode ? [errorCode] : []);
  });
}

test('Gemini aborts a pending permission and ignores queued callbacks after the ACP stream closes', { timeout: 2000 }, async t => {
  foreground(t);
  const child = Object.assign(new PassThrough(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  const send = message => child.stdout.write(JSON.stringify(message) + '\n');
  const permission = id => ({ id, method: 'session/request_permission', params: { sessionId: 'session', toolCall: {} } });
  child.stdin.on('data', data => {
    const msg = JSON.parse(data);
    if (msg.method === 'initialize') send({ id: msg.id, result: { protocolVersion: 1 } });
    if (msg.method === 'session/new') send({ id: msg.id, result: { sessionId: 'session' } });
    if (msg.method === 'session/prompt') send(permission(91));
  });
  const signals = [];
  const adapter = gemini({ binary: process.execPath, spawnImpl: () => child });
  const events = await collect(adapter, { ...request, onPermissionRequest: (_request, signal) => {
    signals.push(signal);
    send(permission(92));
    child.stdout.end();
    return new Promise(() => {});
  } });
  assert.equal(signals.length, 1);
  assert.ok(signals[0].aborted);
  assert.ok(child.stdin.destroyed);
  assert.deepEqual(events.map(event => event.code), ['ADAPTER_ERROR']);
});

for (const stopReason of ['end_turn', undefined]) {
  test(`Gemini empty reply diagnoses stopReason ${stopReason}`, async t => {
    foreground(t);
    const args = mock((msg, step, send, reply) => {
      if (step === 1) reply(msg.id, { protocolVersion: 1 });
      else if (step === 2) reply(msg.id, { sessionId: 'empty-session' });
      else reply(msg.id, process.argv.includes('--reason') ? { stopReason: 'end_turn' } : {});
    }, ...(stopReason ? ['--reason'] : []));
    const events = await collect(gemini({ binary: process.execPath, args }), { ...request, mode: 'chat' });
    assert.equal(events.length, 1);
    assert.equal(events[0].code, 'EMPTY_REPLY');
    if (stopReason) assert.match(events[0].message, /stopReason: end_turn/);
    else assert.ok(!events[0].message.includes('stopReason'));
  });
}

for (const mode of ['active', 'foreign', 'silent']) {
  test(`Codex idle deadline only follows progress in the current turn: ${mode}`, async () => {
    const args = mock((msg, step, send, reply) => {
      if (msg.method === 'initialize') reply(msg.id, {});
      if (msg.method === 'thread/start') reply(msg.id, { thread: { id: 'thread' } });
      if (msg.method !== 'turn/start') return;
      reply(msg.id, { turn: { id: 'turn' } });
      const emit = delta => send({ method: 'item/agentMessage/delta', params: { threadId: 'thread', turnId: 'turn', delta } });
      emit('A');
      if (process.argv[1] === 'silent') return;
      const turnId = process.argv[1] === 'foreign' ? 'other' : 'turn';
      for (let i = 1; i <= 5; i++) setTimeout(() => send({ method: 'item/started',
        params: { threadId: 'thread', turnId, item: { type: 'commandExecution', id: String(i) } } }), i * 120);
      setTimeout(() => {
        emit('B');
        send({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn', status: 'completed' } } });
      }, 720);
    }, mode);
    const events = await collect(createCodexAppAdapter({ command: process.execPath, args, timeoutMs: 500 }));
    assert.equal(events[0].text, mode === 'active' ? 'AB' : 'A');
    assert.equal(events[0].partial, mode !== 'active');
    assert.equal(events[1]?.code, mode === 'active' ? undefined : 'TIMEOUT');
  });
}
