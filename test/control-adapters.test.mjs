import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { claudeGala } from '../lib/control/adapters/claude-gala.mjs';
import { claudeMe } from '../lib/control/adapters/claude-me.mjs';
import { codexMe } from '../lib/control/adapters/codex-me.mjs';
import { parseWrapperOutput } from '../lib/control/adapters/local-readonly.mjs';
import { parseWinhandsError } from '../lib/control/adapters/claude-me.mjs';
import { createRegistry } from '../lib/control/adapters/index.mjs';
import { createControlStore } from '../lib/control/store.mjs';
import { defaultFixtures, readStream, startFixture, temporaryData } from '../tools/control-smoke.mjs';

const program = String.raw`
const { readFileSync, writeFileSync } = require('node:fs');
const [name, mode, ready, ...args] = process.argv.slice(1);
const prompt = readFileSync(args[args.indexOf('-f') + 1], 'utf8');
if (!prompt.includes('fixture') || (name === 'claude-gala' && !args.includes('-ReadOnly'))) process.exit(2);
if (name === 'claude-me') {
  const project = args[args.indexOf('-Dir') + 1];
  const header = prompt.split('\n\n')[0];
  if (args.includes('-ReadOnly') || ![project, 'winhands', '严禁读取凭据', '越出项目目录'].every(value => header.includes(value))) process.exit(3);
}
if (mode === 'hold') {
  process.stdout.write('保留的 fixture 文本\n', () => writeFileSync(ready, 'ready'));
  setInterval(() => {}, 1000);
} else if (mode === 'offline' || mode === 'failed') {
  process.stdout.write('[claude-me 会话 ID: invalid-replacement]\n');
  process.exitCode = mode === 'offline' ? 255 : 1;
} else {
  const resume = args.includes('-Resume') ? args[args.indexOf('-Resume') + 1] : '首轮';
  process.stdout.write(resume + '\n[' + name + ' 会话 ID: thread-' + name + ' ｜ 继续追问用 -Resume thread-' + name + ']\n');
}
`;

async function collect(adapter, context) {
  const events = [];
  for await (const event of adapter.dispatch(context)) events.push(event);
  return events;
}

const end = (stream, memberId) => stream.until(frame => frame.event === 'status' && frame.data.memberId === memberId && frame.data.status === 'idle');

test('schema 1 catalog migrates to disk and Gala uses the API and the saved model override', async t => {
  const tmp = await temporaryData();
  t.after(() => tmp.remove());
  const store = createControlStore(tmp.directory, Date.now);
  store.saveConfig('adapters.json', { schema: 1, members: [{ id: 'codex-gala', enabled: false }] });
  const state = { configured: false, keySource: 'local-claude', model: '', models: ['gala-fixture'] };
  const registry = createRegistry(store, new Map(), {
    providers: {
      publicState: async id => id === 'gala' ? state : { configured: false, models: [] },
      async load(id) {
        assert.equal(id, 'gala');
        return { baseUrl: 'https://fixture.invalid/v1', model: '', apiKey: 'synthetic-fixture-key' };
      },
    },
    async fetchImpl(url, { body }) {
      assert.equal(String(url), 'https://fixture.invalid/v1/chat/completions');
      assert.equal(JSON.parse(body).model, 'gala-fixture');
      return Response.json({ choices: [{ message: { content: 'fixture reply' } }] });
    },
  });
  const gates = { status: 'ok', channels: {} };
  let members = await registry.members(gates);
  assert.equal(members.get('codex-gala').publicMember.enabled, true);
  const disk = JSON.parse(await readFile(join(tmp.directory, 'control', 'adapters.json'), 'utf8'));
  assert.equal(disk.schema, 2);
  for (const id of ['codex-gala', 'glm', 'gala']) assert.equal(disk.members.find(entry => entry.id === id).enabled, true);
  const gala = members.get('gala').publicMember;
  const { accessType, vendor, accountKind, writeTransport, supportedEfforts } = gala;
  assert.deepEqual({ accessType, vendor, accountKind, writeTransport, supportedEfforts }, {
    accessType: 'api', vendor: 'gateway', accountKind: 'company', writeTransport: 'codex-app', supportedEfforts: ['low', 'medium', 'high'],
  });
  assert.deepEqual(gala.supportedModels, ['gala-fixture']);
  assert.equal(gala.status, 'missing');
  assert.match(gala.detail, /模型/u);
  store.saveConfig('settings.json', { schema: 1, memberOverrides: { gala: { model: 'gala-fixture' } } });
  members = await registry.members(gates);
  assert.equal(members.get('gala').publicMember.available, true);
  const events = await collect(members.get('gala').adapter, { mode: 'chat', prompt: 'fixture', model: 'gala-fixture' });
  assert.equal(events[0].text, 'fixture reply');
});

test('compatible providers select the native write protocol with the configured model', async t => {
  const tmp = await temporaryData();
  t.after(() => tmp.remove());
  const store = createControlStore(tmp.directory, Date.now);
  const envName = 'T5_TEST_PROVIDER_KEY';
  const previous = process.env[envName];
  process.env[envName] = 'fixture-key';
  t.after(() => {
    if (previous === undefined) delete process.env[envName];
    else process.env[envName] = previous;
  });
  store.saveConfig('adapters.json', { schema: 2, members: ['anthropic', 'openai'].map(protocol => ({
    id: `fixture-${protocol}`, enabled: true, protocol,
    baseUrl: 'https://fixture.invalid/api', model: 'synthetic-model', apiKeyEnv: envName,
  })) });
  const seen = [];
  let verifyPermissions = false;
  const registry = createRegistry(store, new Map(), {
    providers: {
      publicState: async () => ({ configured: true, model: 'synthetic-model' }),
      load: async () => ({ baseUrl: 'https://fixture.invalid/api', model: 'synthetic-model', apiKey: 'fixture-key' }),
    },
    nativeOptions: {
      claude: { fixture(args) {
        seen.push({ protocol: 'anthropic', args });
        if (verifyPermissions) return { command: process.execPath, args: ['-e', `
          const assert = require('node:assert/strict');
          const rows = require('node:readline').createInterface({ input: process.stdin })[Symbol.asyncIterator]();
          const send = message => console.log(JSON.stringify(message));
          (async () => {
            await rows.next();
            send({ type: 'system', subtype: 'init' });
            send({ type: 'control_request', request_id: 'glm-tool',
              request: { subtype: 'can_use_tool', tool_name: 'Read', input: { file_path: 'rooms/other' } } });
            const reply = JSON.parse((await rows.next()).value);
            assert.equal(reply.response.request_id, 'glm-tool');
            assert.equal(reply.response.response.behavior, 'deny');
            send({ type: 'result', result: 'tool denied' });
          })().catch(() => process.exit(1));
        `] };
        return { command: process.execPath, args: ['-e', 'process.exit(0)'] };
      } },
      codex: { spawnImpl(_command, args) {
        seen.push({ protocol: 'openai', args });
        throw new Error('Synthetic process ends before handshake');
      } },
    },
  });
  const members = await registry.members({ status: 'ok', channels: { deepseek: true } });
  for (const id of ['deepseek', 'glm', 'gala', 'fixture-anthropic', 'fixture-openai']) {
    const { adapter, publicMember } = members.get(id);
    assert.ok(publicMember.available && publicMember.writeCapable, `${id}: ${publicMember.status}`);
    const [event] = await collect(adapter, { project: tmp.directory, mode: 'write', prompt: 'fixture', effort: id === 'deepseek' ? 'max' : '' });
    assert.equal(event.type, 'degraded');
  }
  assert.equal(seen[0].args[seen[0].args.indexOf('--effort') + 1], 'max');
  assert.deepEqual(seen.map(entry => entry.protocol), ['anthropic', 'anthropic', 'openai', 'anthropic', 'openai']);
  for (const { protocol, args } of seen) {
    if (protocol === 'anthropic') assert.ok(args.includes('synthetic-model') && args.includes('--permission-prompt-tool'));
    else assert.ok(args.includes('app-server') && args.some(arg => arg.endsWith('.wire_api="responses"')));
  }
  verifyPermissions = true;
  const permissions = [];
  const [glmReply] = await collect(members.get('glm').adapter, {
    project: tmp.directory, worktreePath: tmp.directory, mode: 'write', permissionMode: 'write',
    approvalTier: 'full', prompt: 'fixture',
    onPermissionRequest(details) {
      permissions.push(details);
      return { behavior: 'deny', rule: 'R7' };
    },
  });
  assert.equal(glmReply.text, 'tool denied');
  assert.deepEqual(permissions.map(({ requestId, toolName, input }) => [requestId, toolName, input]),
    [['glm-tool', 'Read', { file_path: 'rooms/other' }]]);

  const savedPath = process.env.PATH;
  t.after(() => { process.env.PATH = savedPath; });
  process.env.PATH = tmp.directory;
  if (process.platform === 'win32') await writeFile(join(tmp.directory, 'claude.cmd'), '@exit /b 1');
  const fallback = createRegistry(store, new Map(), {
    fetchImpl: async (url, options) => {
      assert.equal(String(url), 'https://fixture.invalid/api/v1/messages');
      assert.equal(JSON.parse(options.body).model, 'synthetic-model');
      return Response.json({ content: [{ type: 'text', text: 'Read-only API fallback' }] });
    },
  });
  const readOnly = (await fallback.members({ status: 'ok', channels: {} })).get('fixture-anthropic').adapter;
  const [readReply] = await collect(readOnly, { project: tmp.directory, mode: 'chat', prompt: 'fixture' });
  assert.equal(readReply.text, 'Read-only API fallback');
  const [writeReply] = await collect(readOnly, { project: tmp.directory, mode: 'write', prompt: 'fixture' });
  assert.equal(writeReply.type, 'degraded');
});

test('Claude me falls back to a local CLI only without a wrapper and outside a worker', async t => {
  const tmp = await temporaryData();
  t.after(() => tmp.remove());
  const windows = process.platform === 'win32';
  const homeVar = windows ? 'USERPROFILE' : 'HOME';
  const env = ['PATH', homeVar, 'AGENT_CROSS_CALL', 'BROCO_IN_WORKER'];
  const saved = env.map(key => process.env[key]);
  t.after(() => env.forEach((key, index) => {
    if (saved[index] === undefined) delete process.env[key];
    else process.env[key] = saved[index];
  }));
  process.env[homeVar] = tmp.directory;
  process.env.PATH = `${tmp.directory}${delimiter}${process.env.PATH}`;
  delete process.env.AGENT_CROSS_CALL;
  delete process.env.BROCO_IN_WORKER;
  const program = `const [flag, prompt, ...rest] = process.argv.slice(2);
    if (flag !== '-p' || !prompt.includes('fixture') || !prompt.includes('只读')
      || JSON.stringify(rest) !== JSON.stringify(['--output-format', 'text', '--tools', '', '--model', 'sonnet', '--effort', 'high'])) process.exit(2);
    console.log('local fixture reply');`;
  if (windows) {
    await writeFile(join(tmp.directory, 'claude.cmd'), 'fixture shim must not be called');
    const npm = join(tmp.directory, 'node_modules', '@anthropic-ai', 'claude-code');
    await mkdir(npm, { recursive: true });
    await writeFile(join(npm, 'cli.js'), program);
  } else {
    await writeFile(join(tmp.directory, 'claude'), `#!${process.execPath}\n${program}`, { mode: 0o700 });
  }
  const adapter = claudeMe();
  const context = { project: tmp.directory, prompt: 'fixture', mode: 'chat', model: 'sonnet', effort: 'high' };
  assert.equal((await adapter.probe()).status, 'ready');
  assert.equal((await collect(adapter, context))[0].text, 'local fixture reply');
  assert.equal((await collect(adapter, { ...context, mode: 'write' }))[0].code, 'ADAPTER_OFFLINE');
  process.env.BROCO_IN_WORKER = '1';
  assert.equal((await adapter.probe()).status, 'offline');
  assert.equal((await collect(adapter, context))[0].code, 'ADAPTER_OFFLINE');
  delete process.env.BROCO_IN_WORKER;
  const wrapperDir = join(tmp.directory, '.local', 'bin');
  await mkdir(wrapperDir, { recursive: true });
  await writeFile(join(wrapperDir, 'claude-me.ps1'), "if ($args -contains '-Effort') { exit 2 }; Write-Output 'wrapper fixture reply'");
  if (windows) assert.equal((await collect(adapter, context))[0].text, 'wrapper fixture reply');
  else assert.equal((await adapter.probe()).status, 'missing');
});

test('wrapper output uses only a valid matching final session footer and preserves reply Markdown', () => {
  for (const id of ['claude-gala', 'claude-me', 'codex-me']) {
    const footer = `[${id} 会话 ID: 2f1499e1-f8a0-4f11-92c6-3fa65ed5463f ｜ 继续追问]`;
    assert.deepEqual(parseWrapperOutput(id, `\uFEFF# 答复\r\n\r\n${footer}\r\n`), {
      text: '# 答复', nativeSessionId: '2f1499e1-f8a0-4f11-92c6-3fa65ed5463f',
    });
    assert.equal(parseWrapperOutput(id, `${footer}\n后续文字`).nativeSessionId, undefined);
    assert.equal(parseWrapperOutput(id, `答复\n[${id} 会话 ID: &invalid]`).nativeSessionId, undefined);
  }
  assert.equal(parseWrapperOutput('claude-gala', '[codex-me 会话 ID: other]').nativeSessionId, undefined);
});

test('local process fixtures use prompt files, return native IDs and resume their own room sessions', async t => {
  const tmp = await temporaryData();
  const invocations = [];
  const make = (name, factory) => factory({ fixture(args) {
    invocations.push({ name, args });
    return { command: process.execPath, args: ['-e', program, '--', name, 'reply', '-', ...args] };
  } });
  const factories = [['claude-gala', claudeGala], ['codex-me', codexMe], ['claude-me', claudeMe]];
  const fixtures = defaultFixtures();
  for (const [id, factory] of factories) {
    const wrapper = make(id, factory);
    fixtures.set(id, { ...wrapper, dispatch: req => wrapper.dispatch({ ...req, onPermissionRequest: undefined }) });
  }
  let time = Date.now();
  const wire = await startFixture(tmp.directory, { now: () => time, fixtures });
  let stream;
  t.after(async () => { stream?.close(); await wire.close(); await tmp.remove(); });
  const { token, members } = await wire.bootstrap();
  const me = members.find(member => member.id === 'claude-me');
  assert.equal(me.available, true);
  assert.equal(me.status, 'idle');
  assert.deepEqual(me.capabilities, ['read', 'write', 'review']);
  const response = await wire.write('/settings', token, { memberOverrides: {
    'claude-me': { model: 'sonnet' }, 'claude-gala': { effort: 'max' },
  } }, { method: 'PATCH' });
  assert.equal(response.status, 200);
  const room = await wire.create(token, { allowMemberWrite: false, memberIds: factories.map(([id]) => id) });
  const path = `/rooms/${room.id}`;
  stream = await readStream(wire.base, `/api/control${path}/events`);
  for (const [id] of factories) {
    assert.equal((await wire.write(`${path}/messages`, token, { text: `@${id} 首次 fixture` })).status, 202);
    await end(stream, id);
    time += 2001;
    assert.equal((await wire.write(`${path}/messages`, token, { text: `@${id} 继续 fixture` })).status, 202);
    await end(stream, id);
    time += 2001;
    const session = JSON.parse(await readFile(join(tmp.directory, 'control', 'sessions', `s_${room.id.slice(2)}_${id}.json`), 'utf8'));
    assert.equal(session.nativeSessionId, `thread-${id}`);
    const [first, second] = invocations.filter(item => item.name === id).map(item => item.args);
    assert.ok(!first.includes('-Resume'));
    assert.deepEqual(second.slice(-2), ['-Resume', `thread-${id}`]);
    for (const args of [first, second]) {
      assert.equal(args[args.indexOf('-Dir') + 1], room.project);
      assert.ok(!args.some(part => part.includes('首次 fixture') || part.includes('继续 fixture')));
      if (id === 'claude-me') {
        assert.deepEqual(args.slice(4, 6), ['-Model', 'sonnet']);
        assert.ok(!args.includes('-ReadOnly'));
      }
      if (id === 'claude-gala') assert.deepEqual(args.slice(4, 7), ['-ReadOnly', '-Effort', 'max']);
      assert.equal(existsSync(args[args.indexOf('-f') + 1]), false);
    }
  }
});

test('Claude me keeps its own session across transport errors and never calls a fallback', async t => {
  const tmp = await temporaryData();
  const turns = ['reply', 'offline', 'failed', 'reply'];
  const launches = [];
  let fallbacks = 0;
  const fixtures = defaultFixtures();
  fixtures.set('claude-me', claudeMe({ fixture(args) {
    const mode = turns[launches.length];
    launches.push(args);
    return { command: process.execPath, args: ['-e', program, '--', 'claude-me', mode, '-', ...args] };
  } }));
  for (const id of ['claude-gala', 'codex-me']) fixtures.set(id, {
    probe: async () => ({ status: 'ready' }),
    async *dispatch() { fallbacks++; yield { type: 'message', text: 'fallback fixture' }; },
  });
  let time = Date.now();
  const wire = await startFixture(tmp.directory, { now: () => time, fixtures });
  let stream;
  t.after(async () => { stream?.close(); await wire.close(); await tmp.remove(); });
  const { token } = await wire.bootstrap();
  const room = await wire.create(token, { allowMemberWrite: false, memberIds: ['claude-gala', 'claude-me', 'codex-me'] });
  const path = `/rooms/${room.id}`;
  stream = await readStream(wire.base, `/api/control${path}/events`);
  for (const [status, code] of [['idle', undefined], ['offline', 'ADAPTER_OFFLINE'], ['error', 'ADAPTER_ERROR'], ['idle', undefined]]) {
    const response = await wire.write(`${path}/messages`, token, { text: '@claude-me 远端 fixture' });
    assert.equal(response.status, 202);
    assert.deepEqual((await response.json()).routed, ['claude-me']);
    const frame = await stream.until(event => event.event === 'status' && event.data.memberId === 'claude-me' && event.data.status === status);
    assert.equal(frame.data.code, code);
    const detail = await (await wire.request(`/api/control${path}`)).json();
    assert.equal(detail.members.find(member => member.id === 'claude-me').status, status);
    time += 2001;
  }
  assert.equal(launches.length, 4);
  assert.equal(fallbacks, 0);
  assert.ok(!launches[0].includes('-Resume'));
  for (const args of launches.slice(1)) assert.deepEqual(args.slice(-2), ['-Resume', 'thread-claude-me']);
  const session = JSON.parse(await readFile(join(tmp.directory, 'control', 'sessions', `s_${room.id.slice(2)}_claude-me.json`), 'utf8'));
  assert.equal(session.nativeSessionId, 'thread-claude-me');
});

test('timeout and abort stop fixture processes, retain partial output and do not create a replacement turn', { timeout: 12_000 }, async t => {
  const tmp = await temporaryData();
  t.after(() => tmp.remove());
  let launches = 0;
  const adapter = (factory, name, file, timeoutMs) => factory({ timeoutMs, fixture(args) {
    launches++;
    return { command: process.execPath, args: ['-e', program, '--', name, 'hold', file, ...args] };
  } });
  const context = { project: tmp.directory, prompt: 'fixture', mode: 'chat' };
  const timeout = await collect(adapter(claudeMe, 'claude-me', join(tmp.directory, 'timeout-ready'), 700), context);
  assert.deepEqual(timeout.map(event => [event.type, event.code]), [['message', undefined], ['error', 'TIMEOUT']]);
  assert.equal(timeout[0].text, '保留的 fixture 文本');
  assert.equal(timeout[0].partial, true);
  const ready = join(tmp.directory, 'abort-ready');
  const controller = new AbortController();
  const response = collect(adapter(codexMe, 'codex-me', ready, 8000), { ...context, signal: controller.signal });
  for (let attempt = 0; attempt < 150 && !existsSync(ready); attempt++) await delay(20);
  assert.equal(existsSync(ready), true);
  controller.abort();
  const cancelled = await response;
  assert.deepEqual(cancelled.map(event => [event.type, event.code]), [['message', undefined], ['error', 'CANCELLED']]);
  assert.equal(launches, 2);
  const missing = await collect(claudeGala({
    fixture: () => ({ command: join(tmp.directory, 'does-not-exist-cli.exe'), args: [] }),
  }), context);
  assert.deepEqual(missing.map(event => [event.type, event.code]), [['error', 'ADAPTER_OFFLINE']]);
});

test('winhands parser only maps whitelisted fixed error codes', () => {
  const messages = {
    WINHANDS_NOT_MOUNTED: '未挂载 winhands 工具',
    WINHANDS_UNREACHABLE: '回连 Windows 失败',
    WINHANDS_PERMISSION_DENIED: '权限校验拒绝',
  };
  for (const [code, expected] of Object.entries(messages)) {
    const message = parseWinhandsError(`noise before\n[WINHANDS_ERR:${code}]\nnoise after`);
    assert.ok(message?.includes(expected), `${code} -> ${message}`);
    assert.ok(parseWinhandsError(`WINHANDS_ERR=${code}\n`)?.includes(expected));
  }
  // 非白名单错误码与不含标记的原始 stderr 一律不映射，避免泄露内容。
  assert.equal(parseWinhandsError('[WINHANDS_ERR:SOMETHING_ELSE]'), undefined);
  assert.equal(parseWinhandsError('ssh: connect to host 61.111.253.200 port 22: Connection refused'), undefined);
  assert.equal(parseWinhandsError(''), undefined);
});

test('winhands parser skips unknown markers preceding a whitelisted code', () => {
  const expected = 'claude-me 未挂载 winhands 工具，请检查远端 claude-gate 的 MCP 配置';
  // 未知标记排在合法标记前：全局遍历必须跳过未知标记，不得提前返回遮挡合法码。
  assert.equal(parseWinhandsError('[WINHANDS_ERR:UNKNOWN]\n[WINHANDS_ERR:WINHANDS_NOT_MOUNTED]'), expected);
  assert.equal(parseWinhandsError('WINHANDS_ERR=UNKNOWN\nWINHANDS_ERR=WINHANDS_NOT_MOUNTED\n'), expected);
  // 截断模式下未知标记在前同样如此。
  assert.equal(parseWinhandsError('[WINHANDS_ERR:UNKNOWN]\n[WINHANDS_ERR:WINHANDS_UNREACHABLE]\n', { truncated: true }),
    '远端 winhands 回连 Windows 失败，请检查反向隧道与本机服务状态');
});

test('winhands parser treats truncated stderr tail as incomplete line', () => {
  // 截断后 _EXTRA 落在 16 KiB 之外：残片 WINHANDS_ERR=WINHANDS_UNREACHABLE_EXTRA 缺真实行尾，不得把 EOF 当行尾误报。
  const noise = 'x'.repeat(16 * 1024);
  const tail = `\nWINHANDS_ERR=WINHANDS_UNREACHABLE_EXTRA`;
  assert.equal(parseWinhandsError(noise + tail, { truncated: true }), undefined);
  // 截断模式下残片若正好断在合法码中间（如缺行尾的 WINHANDS_UNREACHABLE），同样不命中。
  assert.equal(parseWinhandsError(`${noise}\nWINHANDS_ERR=WINHANDS_UNREACHABLE`, { truncated: true }), undefined);
  // 完整行（截断点之后仍有 \n 结尾的整行）在截断模式下仍正常命中。
  assert.ok(parseWinhandsError(`[WINHANDS_ERR:WINHANDS_UNREACHABLE]\n${noise}`, { truncated: true })
    ?.includes('回连 Windows 失败'));
  // 未截断时旧行为不变：独立行 WINHANDS_ERR=<CODE> 按行尾（含 EOF）匹配。
  assert.ok(parseWinhandsError('WINHANDS_ERR=WINHANDS_UNREACHABLE\n')?.includes('回连 Windows 失败'));
  assert.ok(parseWinhandsError('WINHANDS_ERR=WINHANDS_UNREACHABLE')?.includes('回连 Windows 失败'));
});

test('winhands parser keeps a closed bracket marker on the truncated tail line', () => {
  // 闭括号标记即使落在截断尾行（整段 stderr 无换行且 truncated: true）也已完整闭合，必须识别。
  const noise = 'x'.repeat(16 * 1024);
  assert.equal(parseWinhandsError(`${noise}[WINHANDS_ERR:WINHANDS_NOT_MOUNTED]`, { truncated: true }),
    'claude-me 未挂载 winhands 工具，请检查远端 claude-gate 的 MCP 配置');
  // 残片若断在闭括号中间（未闭合），仍不得命中。
  assert.equal(parseWinhandsError(`${noise}[WINHANDS_ERR:WINHANDS_NOT_MOUN`, { truncated: true }), undefined);
});

test('winhands parser never misreports a truncated standalone-line fragment', () => {
  // 独立行 WINHANDS_ERR=WINHANDS_UNREACHABLE_EXTRA 被截断掉 _EXTRA 后只剩合法前缀，缺真实换行不得误报。
  const noise = 'y'.repeat(16 * 1024);
  assert.equal(parseWinhandsError(`${noise}\nWINHANDS_ERR=WINHANDS_UNREACHABLE_EXTRA`, { truncated: true }), undefined);
  // 未知残片在前不遮挡；残片之后有完整闭合的闭括号标记仍能命中。
  assert.ok(parseWinhandsError(`${noise}\nWINHANDS_ERR=WINHANDS_UNREACHABLE_EXTRA\n[WINHANDS_ERR:WINHANDS_PERMISSION_DENIED]`,
    { truncated: true })?.includes('权限校验拒绝'));
});

test('winhands parser requires exact case and exact line match', () => {
  // 大小写不符、带后缀、行内出现均不得命中；闭括号标记必须精确闭合。
  assert.equal(parseWinhandsError('WINHANDS_ERR=winhands_not_mounted\n'), undefined);
  assert.equal(parseWinhandsError('debug: WINHANDS_NOT_MOUNTED_EXTRA'), undefined);
  assert.equal(parseWinhandsError('WINHANDS_ERR=WINHANDS_NOT_MOUNTED_EXTRA\n'), undefined);
  assert.equal(parseWinhandsError('debug: WINHANDS_NOT_MOUNTED'), undefined);
  assert.equal(parseWinhandsError('WINHANDS_ERR=WINHANDS_NOT_MOUNTED trailing text\n'), undefined);
  assert.equal(parseWinhandsError('[WINHANDS_ERR:WINHANDS_NOT_MOUNTED'), undefined);
  // 精确闭括号标记仍命中。
  assert.ok(parseWinhandsError('debug: [WINHANDS_ERR:WINHANDS_NOT_MOUNTED]')?.includes('未挂载 winhands 工具'));
});

test('claude-me surfaces whitelisted error reasons and never leaks raw stderr to the frontend', async t => {
  const tmp = await temporaryData();
  t.after(() => tmp.remove());
  const stderrExit = code => ({ command: process.execPath, args: ['-e', `
      process.stderr.write(process.argv[1] === 'raw' ? 'token sk-secret raw failure text' : \`pre [WINHANDS_ERR:\${process.argv[1]}] post\\n\`);
      process.exit(Number(process.argv[2]));
    `, '--', code.code, String(code.exit ?? 1)] });
  const run = code => collect(claudeMe({ fixture: () => stderrExit(code) }), { project: tmp.directory, prompt: 'fixture', mode: 'chat' });
  const expectations = [
    ['WINHANDS_NOT_MOUNTED', 'claude-me 未挂载 winhands 工具，请检查远端 claude-gate 的 MCP 配置'],
    ['WINHANDS_UNREACHABLE', '远端 winhands 回连 Windows 失败，请检查反向隧道与本机服务状态'],
    ['WINHANDS_PERMISSION_DENIED', 'winhands 权限校验拒绝本次操作，请检查项目目录边界或会话权限'],
  ];
  for (const [code, message] of expectations) {
    const events = await run({ code });
    assert.deepEqual(events.map(event => event.type), ['error']);
    assert.equal(events[0].code, 'ADAPTER_ERROR');
    assert.equal(events[0].message, message);
  }
  // 非白名单 stderr：回退通用错误消息，任何原始内容（含疑似敏感文本）不得出现在前端消息里。
  const raw = await run({ code: 'raw' });
  assert.equal(raw[0].code, 'ADAPTER_ERROR');
  assert.equal(raw[0].message, '适配器运行失败');
  assert.ok(!raw[0].message.includes('sk-secret'));
  // 255 离线退出码仍映射 ADAPTER_OFFLINE，但白名单命中时仍给出具体原因。
  const offline = await run({ code: 'WINHANDS_UNREACHABLE', exit: 255 });
  assert.equal(offline[0].code, 'ADAPTER_OFFLINE');
  assert.equal(offline[0].message, '远端 winhands 回连 Windows 失败，请检查反向隧道与本机服务状态');
  const plainOffline = await run({ code: 'raw', exit: 255 });
  assert.equal(plainOffline[0].code, 'ADAPTER_OFFLINE');
  assert.equal(plainOffline[0].message, '调用入口不可用');
});

test('claude-me wrapper forwards the standardized winhands marker on stderr', async t => {
  const wrapper = join(homedir(), '.local', 'bin', 'claude-me.ps1');
  if (!existsSync(wrapper)) { t.skip('本机不存在 claude-me.ps1'); return; }
  const script = await readFile(wrapper, 'utf8');
  // 包装器以单次精确协议匹配命中并透传：透传语句使用 $hitCode，三个白名单码必须出现在精确匹配正则里。
  assert.ok(script.includes('[WINHANDS_ERR:$hitCode]'), '缺少标准化标记透传语句');
  const codes = ['WINHANDS_NOT_MOUNTED', 'WINHANDS_UNREACHABLE', 'WINHANDS_PERMISSION_DENIED'];
  for (const code of codes) assert.ok(script.includes(code), `缺少 ${code} 白名单`);
  assert.ok(/-cmatch '\^WINHANDS_ERR=\(WINHANDS_NOT_MOUNTED\|WINHANDS_UNREACHABLE\|WINHANDS_PERMISSION_DENIED\)\$'/.test(script),
    '独立行协议必须区分大小写精确匹配整行');
  assert.ok(/\\\[WINHANDS_ERR:\(WINHANDS_NOT_MOUNTED\|WINHANDS_UNREACHABLE\|WINHANDS_PERMISSION_DENIED\)\\\]/.test(script),
    '闭括号标记必须区分大小写精确匹配');
  // 建议项 3：stderr 扫描必须使用定长缓冲循环读取，严禁 ReadLine()（超长单行防 OOM）。
  assert.ok(!script.includes('ReadLine()'), 'stderr 扫描不得使用 ReadLine()');
  assert.ok(script.includes('$reader.Read($buf'), 'stderr 扫描必须使用定长字符数组循环读取');
  assert.ok(script.includes('$reader.Peek()'), '必须用 Peek() 准确判断是否超限');
  // 建议项 3：摘要写回 stderr 必须压平所有行分隔符（含裸 CR 与 U+2028/U+2029），绝不把残片作为独立行再次吐出。
  assert.ok(script.includes("-replace '(\\r\\n|[\\r\\n\\u2028\\u2029])', ' | '"), '错误摘要写回 stderr 必须压平所有行分隔符');
});
