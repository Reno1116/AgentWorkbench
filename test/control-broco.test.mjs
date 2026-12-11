import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { createBrocoAdapter } from '../lib/control/adapters/broco.mjs';
import { startFixture, temporaryData } from '../tools/control-smoke.mjs';
import { createRegistry } from '../lib/control/adapters/index.mjs';

const json = value => ({ stdout: JSON.stringify(value) });
const option = (args, key) => args[args.indexOf(key) + 1];
const collect = async iterator => Array.fromAsync(iterator);
const project = join(tmpdir(), 'fixture project');
const worktreePath = join(tmpdir(), 'fixture worktree');
const write = { mode: 'write', prompt: '修改示例文件', project, worktreePath };

test('broco 探测区分在线、离线和入口缺失', async () => {
  for (const [status, detail] of [
    ['ready', 'broco 就绪（codex）'], ['offline', 'broco runner 未启动'], ['missing', '未找到 broco 入口'],
  ]) {
    const adapter = createBrocoAdapter({ worker: 'codex', async execImpl(file, args, options) {
      assert.equal(file, process.platform === 'win32' ? 'broco.cmd' : 'broco');
      assert.deepEqual(args, ['status', '--json']);
      assert.equal(options.timeout, 3000);
      assert.equal(options.shell, false);
      assert.equal(options.windowsHide, true);
      if (status === 'missing') throw Object.assign(new Error('fixture missing'), { code: 'ENOENT' });
      return json({ runner: { online: status === 'ready' } });
    } });
    assert.deepEqual(await adapter.probe(), { status, detail });
  }
});

test('health 执行 broco status 并共享探测结果，5 秒后重新检测', async t => {
  const tmp = await temporaryData();
  let clock = Date.now();
  let calls = 0;
  const wire = await startFixture(tmp.directory, { now: () => clock, options: {
    async brocoExecImpl(_file, args) {
      assert.deepEqual(args, ['status', '--json']);
      return calls++ === 0 ? json({ runner: { online: true } }) : { stdout: 'invalid JSON' };
    },
  } });
  t.after(async () => { await wire.close(); await tmp.remove(); });
  const health = async () => {
    const response = await wire.request('/api/control/health');
    assert.equal(response.status, 200);
    const snapshot = await response.json();
    assert.equal(snapshot.ok, true);
    assert.ok(Array.isArray(snapshot.adapters));
    return snapshot.broco;
  };

  assert.deepEqual(await Promise.all([health(), health()]), ['online', 'online']);
  clock += 4999;
  assert.equal(await health(), 'online');
  assert.equal(calls, 1);
  clock += 1;
  assert.equal(await health(), 'offline');
  assert.equal(await health(), 'offline');
  assert.equal(calls, 2);
});

test('broco 写回合使用 2a worktree，包含上下文并收尾清理', async () => {
  const calls = [];
  let promptFile;
  const adapter = createBrocoAdapter({
    worker: 'custom:deepseek', defaultModel: 'deepseek-flash', defaultEffort: 'high', timeoutMs: 1234,
    async execImpl(_file, args, { timeout }) {
      calls.push(args);
      if (args[0] === 'say') {
        assert.match(args[1], /^wb-custom-deepseek-[a-z0-9-]+$/);
        assert.equal(option(args, '--project'), worktreePath);
        assert.equal(option(args, '--cwd'), worktreePath);
        assert.equal(option(args, '--worker'), 'custom:deepseek');
        assert.equal(option(args, '--model'), 'fixture-model');
        assert.equal(option(args, '--effort'), 'high');
        assert.ok(args.includes('--bg') && args.includes('--json') && !args.includes('--worktree'));
        promptFile = option(args, '--file');
        const content = await readFile(promptFile, 'utf8');
        for (const phrase of ['仅修改当前目录内文件', '禁止 git commit/push', '禁止访问目录外', '上一轮', write.prompt, '[[pass]]']) {
          assert.ok(content.includes(phrase), phrase);
        }
      }
      if (args[0] === 'wait') {
        assert.equal(timeout, 1234);
        return json({ status: 'done', reply: '写入完成' });
      }
      return json({});
    },
  });
  const result = await collect(adapter.dispatch({
    ...write, model: 'fixture-model', effort: '', history: [{ role: 'user', content: '上一轮' }], allowSilence: true,
  }));
  assert.deepEqual(result, [{ type: 'message', text: '写入完成' }]);
  assert.deepEqual(calls.map(args => args[0]), ['say', 'wait', 'done']);
  assert.ok(calls.every(args => args[1] === calls[0][1] && option(args, '--project') === worktreePath));
  assert.equal(option(calls.at(-1), '--result'), 'pass');
  assert.equal(option(calls.at(-1), '--why'), 'workbench turn');
  await assert.rejects(stat(dirname(promptFile)), { code: 'ENOENT' });
});

test('broco 等待空回复时从 show 提取文本，客串不附带房间历史', async () => {
  const calls = [];
  const adapter = createBrocoAdapter({ worker: 'codex', async execImpl(_file, args) {
    calls.push(args[0]);
    if (args[0] === 'say') {
      assert.equal(option(args, '--project'), project);
      assert.ok(!args.includes('--cwd'));
      assert.doesNotMatch(await readFile(option(args, '--file'), 'utf8'), /私有房间历史/);
    }
    if (args[0] === 'wait') return { stdout: '' };
    return json({ reply: '补取回复' });
  } });
  assert.deepEqual(await collect(adapter.dispatch({
    ...write, mode: 'chat', guest: true, history: [{ role: 'user', content: '私有房间历史' }],
  })), [{ type: 'message', text: '补取回复' }]);
  assert.deepEqual(calls, ['say', 'wait', 'show', 'done']);
});

test('取消等待时 stop，容忍 stop 错误并以 fail 收尾清理', async () => {
  const controller = new AbortController();
  const waiting = Promise.withResolvers();
  const calls = [];
  let promptFile;
  const adapter = createBrocoAdapter({ worker: 'codex', async execImpl(_file, args, { signal }) {
    calls.push(args);
    if (args[0] === 'say') promptFile = option(args, '--file');
    if (args[0] === 'wait') {
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        waiting.resolve();
      });
    }
    if (args[0] === 'stop') throw new Error('fixture stop error');
    return json({});
  } });
  const execution = collect(adapter.dispatch({ ...write, signal: controller.signal }));
  const cancelled = assert.rejects(execution, { name: 'AbortError' });
  await waiting.promise;
  controller.abort();
  await cancelled;
  assert.deepEqual(calls.map(args => args[0]), ['say', 'wait', 'stop', 'done']);
  assert.ok(calls.every(args => args[1] === calls[0][1]));
  assert.equal(option(calls.at(-1), '--result'), 'fail');
  await assert.rejects(stat(dirname(promptFile)), { code: 'ENOENT' });
});

test('成员写能力由原生协议登记，GLM 保留 API 讨论入口', async t => {
  const savedWorker = process.env.BROCO_IN_WORKER;
  process.env.BROCO_IN_WORKER = '1';
  t.after(() => {
    if (savedWorker === undefined) delete process.env.BROCO_IN_WORKER;
    else process.env.BROCO_IN_WORKER = savedWorker;
  });
  const requests = [];
  const providers = {
    publicState: async () => ({ configured: true, model: 'fixture-chat', models: ['fixture-chat'] }),
    load: async () => ({ baseUrl: 'https://fixture.invalid/v1', apiKey: 'synthetic-fixture-key', model: 'fixture-chat' }),
  };
  const registry = createRegistry({ config: (_name, defaults) => defaults },
    new Map(['claude-gala', 'claude-me', 'gemini'].map(id =>
      [id, { probe: async () => ({ status: 'offline' }) }])), {
      providers,
      fetchImpl: async (url, options) => {
        requests.push({ url: String(url), body: JSON.parse(options.body) });
        return Response.json({ choices: [{ message: { content: 'HTTP 回复' } }] });
      },
    });
  const members = await registry.members({
    status: 'ok', channels: { 'claude-gala': true, 'claude-me': true, codex: true, deepseek: true, gemini: true, glm: true },
  });
  for (const [id, transport] of [
    ['codex-me', 'codex-app'], ['codex-gala', 'codex-app'], ['claude-me', 'winhands'],
    ['glm', 'claude-stream'], ['deepseek', 'claude-stream'], ['gemini', 'agy-acp'], ['gala', 'codex-app'],
  ]) {
    const { publicMember } = members.get(id);
    assert.equal(publicMember.writeCapable, true);
    assert.deepEqual(publicMember.capabilities, ['read', 'write', 'review']);
    assert.equal(publicMember.writeTransport, transport);
  }
  assert.equal(members.get('codex-gala').publicMember.enabled, true);
  assert.equal(members.has('codex'), false);
  const codex = members.get('codex-me').adapter;
  assert.equal((await codex.probe()).detail, '当前由工人进程托管，模型入口停用');
  assert.equal((await collect(codex.dispatch(write)))[0].type, 'degraded');
  const glm = members.get('glm').adapter;
  assert.equal((await glm.probe()).status, 'ready');
  assert.equal((await collect(glm.dispatch({ ...write, mode: 'chat' })))[0].text, 'HTTP 回复');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://fixture.invalid/v1/chat/completions');
  assert.equal(requests[0].body.model, 'fixture-chat');
});
