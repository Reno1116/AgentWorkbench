import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { claudeGala } from '../lib/control/adapters/claude-gala.mjs';
import { claudeMe } from '../lib/control/adapters/claude-me.mjs';
import { createClaudeStreamAdapter } from '../lib/control/adapters/claude-stream.mjs';

const base = { prompt: '本地测试', project: process.cwd(), mode: 'chat' };
const preamble = `
  const assert = require('node:assert/strict');
  const readline = require('node:readline');
  const send = msg => console.log(JSON.stringify(msg));
  const init = () => send({ type: 'system', subtype: 'init', session_id: 'mock-session' });
  const ask = (id, tool, input) => send({
    type: 'control_request', request_id: id,
    request: { subtype: 'can_use_tool', tool_name: tool, input, description: 'approval' }
  });
  const result = (text = 'done') => send({ type: 'result', result: text, session_id: 'mock-session' });
  const rows = readline.createInterface({ input: process.stdin })[Symbol.asyncIterator]();
  const receive = async () => JSON.parse((await rows.next()).value);
  async function user() {
    const message = await receive();
    assert.equal(message.type, 'user');
    assert.equal(message.message.role, 'user');
    assert.ok(message.message.content.includes('本地测试'));
  }
`;

const mock = (script, args = []) => ({
  command: process.execPath,
  args: ['-e', preamble + '\n(async () => {\n' + script + '\n})().catch(() => process.exit(73));', '--', ...args],
});
const adapter = (script, options) => createClaudeStreamAdapter({ ...mock(script), handshakeTimeoutMs: 3000, ...options });
async function collect(target, req = {}) {
  const events = [];
  for await (const event of target.dispatch({ ...base, ...req })) events.push(event);
  return events;
}
const done = { type: 'message', text: 'done', format: 'markdown', partial: false };

test('stream approval matches each request id and forwards updated input', async () => {
  const seen = [];
  const events = await collect(adapter(`
    await user();
    init();
    ask('allow-1', 'Write', { file_path: 'old.md' });
    ask('deny-2', 'Bash', { command: 'echo test' });
    assert.deepEqual(await receive(), { type: 'control_response', response: {
      subtype: 'success', request_id: 'allow-1', response: { behavior: 'allow', updatedInput: { file_path: 'new.md' } }
    } });
    assert.deepEqual(await receive(), { type: 'control_response', response: {
      subtype: 'success', request_id: 'deny-2', response: { behavior: 'deny', message: 'review denied' }
    } });
    send({ type: 'assistant', message: { content: [{ type: 'text', text: 'partial draft' }] } });
    result();
  `), {
    mode: 'write',
    async onPermissionRequest(details) {
      seen.push(details);
      return details.requestId === 'allow-1'
        ? { behavior: 'allow', updatedInput: { file_path: 'new.md' } }
        : { behavior: 'deny', message: 'review denied' };
    },
  });
  assert.deepEqual(seen, [
    { requestId: 'allow-1', toolName: 'Write', input: { file_path: 'old.md' }, description: 'approval' },
    { requestId: 'deny-2', toolName: 'Bash', input: { command: 'echo test' }, description: 'approval' },
  ]);
  assert.deepEqual(events, [done]);
});

test('chat denies mutating and unknown tools before invoking approval', async () => {
  const approved = [];
  const events = await collect(adapter(`
    await user();
    init();
    for (const tool of ['Write', 'Bash', 'PowerShell', 'mcp__custom__unknown', 'Read']) {
      ask(tool, tool, { path: 'file.md' });
      const reply = await receive();
      assert.equal(reply.response.request_id, tool);
      assert.equal(reply.response.response.behavior, tool === 'Read' ? 'allow' : 'deny');
    }
    send({ type: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } });
    result('');
  `), {
    onPermissionRequest({ toolName }) { approved.push(toolName); return { behavior: 'allow' }; },
  });
  assert.deepEqual(approved, ['Read']);
  assert.deepEqual(events, [done, { type: 'session', nativeSessionId: 'mock-session' }]);
});

test('without a callback read tools default to allow and writes default to deny', async () => {
  const events = await collect(adapter(`
    await user();
    init();
    ask('read', 'Read', { file_path: 'file.md' });
    assert.deepEqual((await receive()).response.response, { behavior: 'allow', updatedInput: { file_path: 'file.md' } });
    ask('write', 'Write', {});
    assert.deepEqual((await receive()).response.response, { behavior: 'deny', message: 'Denied by policy' });
    result();
  `), { mode: 'write' });
  assert.deepEqual(events, [done]);
});

test('request API configuration is child-only and secrets are redacted from output and callbacks', async () => {
  const fake = 'mock-only-credential';
  const events = await collect(adapter(`
    await user();
    init();
    const key = process.env.ANTHROPIC_AUTH_TOKEN;
    assert.equal(key, ['mock', 'only', 'credential'].join('-'));
    assert.equal(process.env.ANTHROPIC_API_KEY, undefined);
    assert.equal(process.env.ANTHROPIC_BASE_URL, 'https://mock.invalid');
    assert.deepEqual(process.argv.slice(1), [
      '--print', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json',
      '--permission-prompt-tool', 'stdio', '--permission-mode', 'manual', '--model', 'test-model'
    ]);
    ask('read', 'Read', { file_path: key });
    assert.equal((await receive()).response.response.updatedInput.file_path, key);
    console.error(key);
    result('echo ' + key);
  `, {
    model: 'default-model', apiBaseUrl: 'https://default.invalid', apiKey: 'mock-default-credential',
    env: { ANTHROPIC_API_KEY: 'mock-legacy-credential' },
  }), {
    apiBaseUrl: 'https://mock.invalid', apiKey: fake, model: 'test-model',
    onPermissionRequest(details) {
      assert.equal(details.input.file_path, '[已隐藏]');
      return { behavior: 'allow' };
    },
  });
  assert.deepEqual(events[0], { ...done, text: 'echo [已隐藏]' });
  assert.ok(!JSON.stringify(events).includes(fake));
});

test('gala write starts streaming without the legacy read-only flag', async () => {
  let starts = 0;
  const gala = claudeGala({
    command: 'mock-claude',
    fixture() { assert.fail('streaming must not use the legacy wrapper'); },
    streamFixture(args) {
      starts++;
      return mock(`
        assert.ok(process.argv.includes('--permission-prompt-tool'));
        assert.ok(!process.argv.includes('-ReadOnly'));
        assert.equal(process.argv[process.argv.indexOf('--effort') + 1], 'xhigh');
        await user(); init(); result();
      `, args);
    },
  });
  assert.deepEqual(await collect(gala, { mode: 'write', effort: 'xhigh' }), [done]);
  assert.equal(starts, 1);
  assert.deepEqual(gala.auditArgsFor({ mode: 'write', model: 'test-model' }), [
    'mock-claude', '--print', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--permission-prompt-tool', 'stdio', '--permission-mode', 'manual', '--model', 'test-model', '--strict-mcp-config',
  ]);
});

test('me retains SSH and shows winhands paths relative to the project without changing approved payload', async () => {
  const me = claudeMe({
    sshHost: 'test@mock.invalid',
    sshCommand: 'mock-ssh',
    sshIdentityFile: 'fixture-identity-path',
    remoteProjectRoot: '/workspace/test',
    streamFixture(args) {
      for (const flag of ['BatchMode=yes', 'ConnectTimeout=8', 'ServerAliveInterval=15', 'ServerAliveCountMax=3']) {
        assert.ok(args.includes(flag));
      }
      assert.ok(args.includes('test@mock.invalid'));
      assert.ok(args.at(-1).includes("'claude-me' '--cwd'"));
      assert.ok(args.at(-1).includes("'--permission-prompt-tool' 'stdio'"));
      return mock(`
        await user();
        init();
        const input = { file_path: '/workspace/test/docs/demo.md', paths: ['/workspace/test-sibling/out.md'] };
        ask('remote-1', 'mcp__winhands__write_file', input);
        assert.deepEqual((await receive()).response.response, { behavior: 'allow', updatedInput: input });
        result();
      `);
    },
  });
  const events = await collect(me, {
    mode: 'write',
    onPermissionRequest(details) {
      assert.deepEqual(details.input, { file_path: 'docs/demo.md', paths: ['/workspace/test-sibling/out.md'] });
      return { behavior: 'allow' };
    },
  });
  assert.deepEqual(events, [done]);
  const [command, ...args] = me.auditArgsFor({ mode: 'write', model: 'remote-model' });
  assert.equal(command, 'mock-ssh');
  assert.ok(args.includes('ConnectTimeout=8'));
  assert.ok(args.at(-1).includes("'--cwd' '<project>'"));
  assert.ok(args.at(-1).includes("'--model' 'remote-model'"));
});

test('a hung SSH stream times out during review and invokes optional remote cleanup', { timeout: 8000 }, async () => {
  let cleaned = false;
  const me = claudeMe({
    timeoutMs: 900,
    remoteCleanupCommand: 'cleanup-round',
    streamFixture(args) {
      if (args.at(-1).startsWith("'cleanup-round' ")) {
        cleaned = true;
        return mock('');
      }
      return mock("await user(); init(); ask('wait', 'Read', {}); setInterval(() => {}, 1000);");
    },
  });
  const events = await collect(me, { mode: 'write', onPermissionRequest: () => new Promise(() => {}) });
  assert.deepEqual(events.map(event => [event.type, event.code]), [['error', 'TIMEOUT']]);
  assert.equal(cleaned, true);
});

test('missing binary and handshake timeout each degrade safely', { timeout: 8000 }, async () => {
  const missing = createClaudeStreamAdapter({ command: resolve('nonexistent-claude-stream-fixture.exe') });
  const silent = adapter('await user(); setInterval(() => {}, 1000);', { handshakeTimeoutMs: 500 });
  for (const target of [missing, silent]) {
    const [event, ...rest] = await collect(target);
    assert.equal(event.type, 'degraded');
    assert.equal(event.reason, 'handshake_failed');
    assert.equal(event.forcedReadOnly, true);
    assert.ok(event.detail);
    assert.deepEqual(rest, []);
  }
});

test('an unsuccessful exit after init is an adapter error even if a result was emitted', async () => {
  for (const ending of ['', "result('unconfirmed');"]) {
    const events = await collect(adapter(`
      await user();
      init();
      send({ type: 'assistant', message: { content: [{ type: 'text', text: 'partial' }] } });
      ${ending}
      process.exitCode = 9;
      if (!${Boolean(ending)}) process.exit(9);
    `));
    assert.equal(events.at(-1)?.type, 'error');
    assert.equal(events.at(-1)?.code, 'ADAPTER_ERROR');
    assert.ok(events.some(event => event.type === 'message' && event.partial));
    assert.ok(events.every(event => !['session', 'degraded'].includes(event.type)));
  }
});

test('abort cleans up the mock CLI and its child even while approval is pending', { timeout: 10000 }, async t => {
  const controller = new AbortController();
  const pids = [];
  t.after(() => {
    controller.abort();
    for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch {} }
  });
  const target = adapter(`
    await user();
    init();
    const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'],
      { stdio: 'ignore', windowsHide: true });
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    ask('cancel', 'Read', { parent: process.pid, child: child.pid });
    setInterval(() => {}, 1000);
  `);
  const events = await collect(target, {
    signal: controller.signal,
    timeoutMs: 4000,
    onPermissionRequest({ input }) {
      pids.push(input.parent, input.child);
      controller.abort();
      return new Promise(() => {});
    },
  });
  assert.deepEqual(events.map(event => [event.type, event.code]), [['error', 'CANCELLED']]);
  assert.equal(pids.length, 2);
  const alive = pid => {
    try { process.kill(pid, 0); return true; }
    catch (error) { if (error.code === 'ESRCH') return false; throw error; }
  };
  const deadline = Date.now() + 3000;
  while (pids.some(alive) && Date.now() < deadline) await delay(40);
  assert.deepEqual(pids.filter(alive), []);
  pids.length = 0;
});

for (const [name, factory] of [['gala', claudeGala], ['me', claudeMe]]) {
  test(`${name} chat with permission callback uses original wrapper`, async () => {
    let calls = 0;
    const target = factory({
      fixture(args) {
        calls++;
        if (name === 'gala') assert.ok(args.includes('-ReadOnly'));
        assert.ok(!args.includes('stream-json'));
        return { command: process.execPath, args: ['-e', 'console.log("wrapper reply")'] };
      },
      streamFixture() { assert.fail('chat must not stream'); },
    });
    const events = await collect(target, { onPermissionRequest() { assert.fail('unused'); } });
    assert.equal(events[0].text, 'wrapper reply');
    assert.equal(calls, 1);
    assert.ok(!target.auditArgsFor(base).includes('stream-json'));
  });
}

test('gala full chat forwards tools to the shared permission callback', async () => {
  const calls = [];
  const target = claudeGala({
    fixture() { assert.fail('full chat must use the stream'); },
    streamFixture(args) {
      assert.ok(args.includes('--permission-prompt-tool'));
      return mock(`
        await user(); init();
        ask('read', 'Read', { file_path: 'note.txt' });
        ask('write', 'Write', { file_path: 'note.txt' });
        assert.equal((await receive()).response.response.behavior, 'allow');
        assert.equal((await receive()).response.response.behavior, 'deny');
        result();
      `);
    },
  });
  const req = { ...base, approvalTier: 'full', onPermissionRequest(details) {
    calls.push(details.toolName);
    return { behavior: details.toolName === 'Read' ? 'allow' : 'deny' };
  } };
  assert.ok(target.auditArgsFor(req).includes('stream-json'));
  assert.deepEqual(await collect(target, req), [done, { type: 'session', nativeSessionId: 'mock-session' }]);
  assert.deepEqual(calls, ['Read', 'Write']);
});

test('stream recognizes actual winhands read tools', async () => {
  const events = await collect(adapter(`
    await user(); init();
    for (const tool of ['mcp__winhands__read_file', 'mcp__winhands__list_dir', 'mcp__winhands__search']) {
      ask(tool, tool, { path: 'file.md' });
      assert.equal((await receive()).response.response.behavior, 'allow');
    }
    result();
  `));
  assert.equal(events[0].text, 'done');
});
