import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, parse } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createCodexAppAdapter } from '../lib/control/adapters/codex-app.mjs';
import { defaultFixtures, readStream, startFixture, temporaryData } from '../tools/control-smoke.mjs';

const api = '/api/control';
const writeTool = { toolName: 'Write', input: { file_path: 'note.txt', content: 'approved' } };
const readTool = { toolName: 'Read', input: { file_path: 'note.txt' } };
const exec = promisify(execFile);
const git = async (cwd, ...args) => (await exec('git', args, { cwd, windowsHide: true, timeout: 10_000 })).stdout.trim();

async function setup(t, respond, { timeout, now, roomOptions, nestedDataRoot = false, dataAtProjectRoot = false, gitRepo = false } = {}) {
  const tmp = await temporaryData();
  const project = join(tmp.directory, 'project');
  const dataRoot = dataAtProjectRoot ? project : nestedDataRoot ? join(project, 'data') : tmp.directory;
  const control = join(dataRoot, 'control');
  await mkdir(control, { recursive: true });
  await mkdir(project, { recursive: true });
  await writeFile(join(project, 'note.txt'), 'original');
  if (gitRepo) {
    await git(project, 'init', '-b', 'main');
    await git(project, 'add', 'note.txt');
    await git(project, '-c', 'user.name=Concurrent Fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'commit.gpgsign=false', 'commit', '-m', 'Initial fixture');
  }
  await writeFile(join(control, 'projects.json'), JSON.stringify({
    schema: 1, projects: [{ id: 'agent-dialogue', root: project, label: 'Write fixture' }],
  }));
  const fixtures = defaultFixtures();
  for (const id of ['claude-gala', 'codex-me', 'gemini', 'glm']) {
    fixtures.set(id, { probe: async () => ({ status: 'ready' }), dispatch: respond });
  }
  const wire = await startFixture(dataRoot, {
    fixtures, ...(now ? { now } : {}), options: { worktreeRoot: join(tmp.directory, '.worktrees'), approvalTimeoutMs: timeout },
  });
  const streams = [];
  t.after(async () => {
    for (const stream of streams) stream.close();
    await wire.close();
    await tmp.remove();
  });
  const { token, members } = await wire.bootstrap();
  const room = await wire.create(token, roomOptions);
  const path = `/rooms/${room.id}`;
  const stream = await readStream(wire.base, api + path + '/events');
  streams.push(stream);
  const get = (suffix, authorized = true) => wire.request(api + path + suffix,
    { headers: authorized ? { 'X-Control-Token': token } : {} });
  const post = (suffix, body) => wire.write(path + suffix, token, body);
  const patch = body => wire.write(path, token, body, { method: 'PATCH' });
  const terminal = id => stream.until(frame => frame.event === 'status'
    && frame.data.memberId === id && ['idle', 'error', 'offline'].includes(frame.data.status));
  const approval = decision => stream.until(frame => frame.event === 'approval' && frame.data.approval.decision === decision);
  return { wire, token, room, members, get, post, patch, stream, terminal, approval, project, control };
}

test('catalog, legacy defaults and full permission for multiple mentions', async t => {
  let now = Date.now();
  const calls = [];
  const ctx = await setup(t, async function* (req) {
    calls.push({
      memberId: req.memberId, mode: req.permissionMode, worktreePath: req.worktreePath, read: await req.onPermissionRequest(readTool),
      write: await req.onPermissionRequest(writeTool),
    });
    yield { type: 'message', text: 'Fixture' };
  }, { now: () => now });
  const expected = ['claude-gala', 'claude-me', 'codex-me', 'codex-gala', 'gemini', 'deepseek', 'glm', 'gala'];
  for (const id of expected) {
    const member = ctx.members.find(item => item.id === id);
    assert.ok(member.writeCapable && member.capabilities.includes('write'));
    assert.equal(member.degraded, null);
  }
  assert.equal(ctx.members.find(item => item.id === 'codex-gala').enabled, true);
  assert.equal(ctx.room.allowMemberWrite, true);
  assert.equal(ctx.room.approvalTier, 'auto');
  assert.equal((await ctx.patch({ allowMemberWrite: false })).status, 200);
  assert.equal((await ctx.post('/messages', { text: '@codex-me', mode: 'write' })).status, 202);
  assert.equal((await ctx.terminal('codex-me')).data.status, 'idle');
  assert.equal((await ctx.patch({ allowMemberWrite: 'true' })).status, 400);
  assert.equal((await ctx.patch({ approvalTier: 'manual' })).status, 400);
  assert.equal((await ctx.patch({ allowMemberWrite: true, approvalTier: 'full' })).status, 200);
  assert.equal((await (await ctx.get('')).json()).room.allowMemberWrite, true);
  now += 2001;
  assert.equal((await ctx.post('/messages', { text: '@codex-me @claude-gala' })).status, 202);
  while (calls.length < 3) await ctx.stream.next();
  assert.equal(calls.length, 3);
  for (const [index, { mode, worktreePath, read, write }] of calls.entries()) {
    assert.equal(mode, index === 0 ? 'read_only' : 'write');
    assert.equal(worktreePath, index ? ctx.project : undefined);
    assert.equal(read.decision, 'allow');
    assert.equal(write.decision, index === 0 ? 'deny' : 'allow');
  }
  assert.deepEqual(await (await ctx.get('/approvals')).json(), { approvals: [] });
});

for (const tier of ['auto', 'full']) {
  test(`${tier} room derives the path policy from room state and protects runtime data`, async t => {
    const replies = [];
    const ctx = await setup(t, async function* (req) {
      const data = ctx.control;
      const target = join(data, 'projects.json').replaceAll('\\', '/');
      const spoofedTier = tier === 'auto' ? 'full' : 'auto';
      for (const request of [
        { ...readTool, cwd: data },
        { ...readTool, input: { file_path: target } },
        { ...writeTool, input: { ...writeTool.input, file_path: target } },
        { toolName: 'Bash', input: { command: `cat "${target}"` } },
        { ...readTool, cwd: req.project },
        { ...readTool, cwd: parse(req.project).root, input: { file_path: join(req.project, 'note.txt') } },
        ...(tier === 'full' ? [writeTool] : []),
      ]) {
        const result = await req.onPermissionRequest({ ...request, tier: spoofedTier, approvalTier: spoofedTier });
        replies.push(result.rule ?? result.decision);
      }
      yield { type: 'message', text: 'Fixture' };
    }, { nestedDataRoot: true, roomOptions: { allowMemberWrite: true, approvalTier: tier, autoReview: false } });
    assert.equal((await ctx.post('/messages', { text: '@codex-me' })).status, 202);
    assert.equal((await ctx.terminal('codex-me')).data.status, 'idle');
    assert.deepEqual(replies, tier === 'full'
      ? ['R1', 'R1', 'R1', 'R1', 'allow', 'R1', 'allow']
      : ['R1', 'R1', 'R1', 'R1', 'allow', 'R1']);
  });
}

test('full read-only dispatch can read project files when runtime data is rooted in the project', async t => {
  const replies = [];
  const ctx = await setup(t, async function* (req) {
    assert.equal(req.project, ctx.project);
    for (const request of [
      readTool,
      { ...readTool, input: { file_path: join(ctx.control, 'projects.json') } },
    ]) {
      const result = await req.onPermissionRequest(request);
      replies.push(result.rule ?? result.decision);
    }
    yield { type: 'message', text: 'Fixture' };
  }, { dataAtProjectRoot: true, roomOptions: { allowMemberWrite: false, approvalTier: 'full' } });
  assert.equal((await ctx.post('/messages', { text: '@codex-me' })).status, 202);
  assert.equal((await ctx.terminal('codex-me')).data.status, 'idle');
  assert.deepEqual(replies, ['allow', 'R1']);
});

for (const tier of ['auto', 'full']) {
  test(`${tier} gates main workspace patch and verification when another room shares the project`, async t => {
    const results = {};
    const ctx = await setup(t, async function* (req) {
      assert.equal(req.project === ctx.project, tier === 'full');
      const change = path => ({ method: 'item/fileChange/requestApproval', targets: [path] });
      const patch = join(req.project, 'roles.patch');
      await writeFile(join(req.project, 'note.txt'), 'merged');
      await writeFile(patch, await git(req.project, 'diff', '--', 'note.txt') + '\n');
      await writeFile(join(req.project, 'note.txt'), 'original');
      const diff = await readFile(patch, 'utf8');
      for (const [file, expected] of [['data/control/projects.json', 'R1'], ['.env', 'R2']]) {
        await writeFile(patch, diff.replaceAll('note.txt', file));
        const denied = await req.onPermissionRequest({ method: 'item/commandExecution/requestApproval',
          cwd: ctx.project, command: 'git apply "' + patch.replaceAll('\\', '/') + '"' });
        assert.equal(denied.rule, tier === 'auto' ? 'R1' : expected);
      }
      await writeFile(patch, diff);
      const operand = '"' + patch.replaceAll('\\', '/') + '"';
      const command = command => ({ method: 'item/commandExecution/requestApproval', cwd: ctx.project, command });
      for (const [key, request] of Object.entries({
        edit: change(join(ctx.project, 'note.txt')),
        preflight: command('git apply --check ' + operand),
        apply: command('git apply ' + operand),
        verify: command('npm run check'),
        git: change(join(ctx.project, '.git', 'config')),
        secret: change(join(ctx.project, '.env')),
        runtime: change(join(ctx.control, 'projects.json')),
      })) {
        const result = await req.onPermissionRequest(request);
        results[key] = result.rule ?? result.decision;
        if (result.decision === 'allow' && key === 'preflight') await git(ctx.project, 'apply', '--check', patch);
        if (result.decision === 'allow' && key === 'apply') await git(ctx.project, 'apply', patch);
      }
      yield { type: 'message', text: 'Fixture' };
    }, { gitRepo: true, nestedDataRoot: true, roomOptions: {
      allowMemberWrite: true, approvalTier: tier, autoReview: false,
    } });
    await ctx.wire.create(ctx.token, { title: 'Same project, different room' });
    assert.equal((await ctx.post('/messages', { text: '@codex-me', mode: 'write' })).status, 202);
    assert.equal((await ctx.terminal('codex-me')).data.status, 'idle');
    assert.equal(await readFile(join(ctx.project, 'note.txt'), 'utf8'), tier === 'full' ? 'merged' : 'original');
    const main = tier === 'full' ? 'allow' : 'R1';
    assert.deepEqual(results, {
      edit: main, preflight: main, apply: main, verify: main, git: 'R1', secret: 'R2', runtime: 'R1',
    });
    assert.deepEqual(await (await ctx.get('/approvals')).json(), { approvals: [] });
    const { messages } = await (await ctx.get('')).json();
    assert.doesNotMatch(JSON.stringify(messages), /\.env|\.git[\\/]config/);
  });
}

test('full explicit writes share the project and keep cross-room R7 isolation', { timeout: 10_000 }, async t => {
  let now = Date.now();
  let previous;
  const paths = new Map();
  const arrived = new Set();
  const writersReady = Promise.withResolvers();
  const foreignReady = Promise.withResolvers();
  const foreignWritten = Promise.withResolvers();
  const members = ['claude-gala', 'codex-me', 'gemini', 'glm'];
  const ctx = await setup(t, async function* (req) {
    const { memberId, project, worktreePath, signal, onPermissionRequest: permit } = req;
    assert.equal(req.mode, 'write');
    assert.equal(req.permissionMode, 'write');
    if (req.approvalTier === 'auto') {
      assert.notEqual(project, ctx.project);
      await writeFile(join(project, 'note.txt'), 'isolated');
      if (req.roomId === ctx.room.id) previous = project;
      else {
        foreignReady.resolve({ roomId: req.roomId, project });
        await foreignWritten.promise;
      }
      yield { type: 'message', text: 'Fixture' };
      return;
    }
    assert.equal(req.approvalTier, 'full');
    assert.equal(project, worktreePath);
    assert.equal(project, ctx.project);
    assert.equal((await permit({ toolName: 'Bash', input: { command: 'echo ready' } })).decision, 'allow');
    assert.equal((await permit({ toolName: 'Bash', input: { command: 'git commit -m test' } })).decision, 'allow');
    assert.equal((await permit(writeTool)).decision, 'allow');
    assert.equal((await permit({ ...readTool, input: { file_path: '.env.example' } })).decision, 'allow');
    paths.set(memberId, project);
    if (memberId !== 'gemini') {
      arrived.add(memberId);
      if (arrived.size === 3) writersReady.resolve();
      await Promise.race([writersReady.promise, new Promise(resolve => {
        signal.addEventListener('abort', resolve, { once: true });
      })]);
      signal.throwIfAborted();
    }
    for (const [other, path] of paths) {
      if (other === memberId) continue;
      const file_path = join(path, 'note.txt');
      assert.equal((await permit({ ...readTool, input: { file_path } })).decision, 'allow');
      assert.equal((await permit({ ...writeTool, input: { file_path } })).decision, 'allow');
    }
    if (memberId === 'gemini') {
      const foreign = await foreignReady.promise;
      const readCommand = file => ({ toolName: 'Bash', input: { command: `cat "${file.replaceAll('\\', '/')}"` } });
      assert.equal((await permit(readCommand(join(paths.get('codex-me'), 'note.txt')))).decision, 'allow');
      assert.equal((await permit({ ...writeTool, input: { file_path: join(previous, 'note.txt') } })).rule, 'R7');
      const oldFile = join(previous, 'note.txt').replaceAll('\\', '/');
      const mixed = await permit({
        method: 'item/commandExecution/requestApproval', cwd: project,
        command: `cat "${oldFile}"; git add note.txt`,
      });
      assert.equal(mixed.rule, 'R7');
      assert.equal((await permit({ method: 'item/commandExecution/requestApproval',
        cwd: previous, command: 'git apply roles.patch' })).rule, 'R7');
      assert.equal((await permit(readCommand(join(foreign.project, 'note.txt')))).rule, 'R7');
      assert.equal((await permit({ ...writeTool, input: { file_path: join(foreign.project, 'note.txt') } })).rule, 'R7');
      for (const file_path of [join(foreign.project, 'note.txt'), join(ctx.control, 'rooms', foreign.roomId)]) {
        assert.equal((await permit({ ...readTool, input: { file_path } })).rule, 'R7');
      }
    }
    await writeFile(join(project, memberId + '.txt'), memberId);
    yield { type: 'message', text: 'Fixture' };
  }, { now: () => now, roomOptions: { memberIds: members, chair: 'gemini', allowMemberWrite: true,
    approvalTier: 'full', autoReview: false } });
  t.after(() => foreignWritten.resolve());

  await ctx.patch({ approvalTier: 'auto' });
  await ctx.post('/messages', { text: '@codex-me', mode: 'write' });
  assert.equal((await ctx.terminal('codex-me')).data.status, 'idle');
  now += 2001;
  await ctx.patch({ approvalTier: 'full' });
  const foreign = await ctx.wire.create(ctx.token, { allowMemberWrite: true, approvalTier: 'auto', autoReview: false });
  const foreignResponse = await ctx.wire.write(`/rooms/${foreign.id}/messages`, ctx.token, { text: '@codex-me' });
  assert.equal(foreignResponse.status, 202);
  await foreignReady.promise;
  try {
    assert.equal((await ctx.post('/messages', { text: '@claude-gala @codex-me @glm', mode: 'write' })).status, 202);
    const remaining = new Set(['claude-gala', 'codex-me', 'glm']);
    while (remaining.size) {
      const frame = await ctx.stream.until(frame => frame.event === 'status'
        && remaining.has(frame.data.memberId) && ['idle', 'error', 'offline'].includes(frame.data.status));
      assert.equal(frame.data.status, 'idle', JSON.stringify(frame.data));
      remaining.delete(frame.data.memberId);
    }
    now += 2001;
    const response = await ctx.post('/messages', { text: '请继续处理这项需求', mode: 'write' });
    assert.equal(response.status, 202);
    assert.deepEqual((await response.json()).routed, ['gemini']);
    const chair = await ctx.terminal('gemini');
    assert.equal(chair.data.status, 'idle', JSON.stringify(chair.data));
    assert.equal(new Set(paths.values()).size, 1);
    const { messages } = await (await ctx.get('')).json();
    const denials = messages.filter(m => m.kind === 'status' && m.text.includes('R7')).map(m => m.text);
    assert.ok(denials.some(text => /同房|同一房间|本房间/.test(text) && text.includes('note.txt')
      && /不可审批|无法.*审批|不能.*审批|不支持.*审批|不可.*授权/.test(text)), JSON.stringify(denials));
    assert.ok(denials.some(text => text.includes('其他房间')));
    assert.ok(denials.some(text => text.includes('commandExecution') && /拆分|分开|分两/.test(text)
      && /读/.test(text) && /写/.test(text)), JSON.stringify(denials));
    for (const [memberId, path] of paths) assert.equal(await readFile(join(path, memberId + '.txt'), 'utf8'), memberId);
    assert.equal(await readFile(join(ctx.project, 'note.txt'), 'utf8'), 'original');
    assert.deepEqual(await (await ctx.get('/approvals')).json(), { approvals: [] });
  } finally {
    foreignWritten.resolve();
  }
});

test('schema 2 discussion keeps ordinary and explicitly mentioned core chat read-only', async t => {
  let now = Date.now();
  const calls = [];
  const ctx = await setup(t, async function* (req) {
    calls.push(req);
    assert.equal((await req.onPermissionRequest(writeTool)).decision, 'deny');
    yield { type: 'message', text: 'Fixture' };
  }, { gitRepo: true, now: () => now, roomOptions: { allowMemberWrite: true, approvalTier: 'full',
    discussion: true, onlyChairReads: true, roster: { 'codex-me': { tier: 1 } } } });
  assert.equal(ctx.room.schema, 2);
  const worktrees = await git(ctx.project, 'worktree', 'list', '--porcelain');
  for (const [body, memberId] of [
    [{ text: '讨论这项需求' }, 'claude-gala'],
    [{ text: '@codex-me 讨论具体规则', mode: 'chat' }, 'codex-me'],
  ]) {
    const response = await ctx.post('/messages', body);
    assert.equal(response.status, 202);
    assert.deepEqual((await response.json()).routed, body.text.startsWith('@') ? [memberId] : ['claude-gala', 'codex-me']);
    const terminal = (await ctx.terminal(memberId)).data;
    assert.equal(terminal.status, 'idle', JSON.stringify(terminal));
    await ctx.stream.until(frame => frame.event === 'relay' && frame.data.status === 'idle');
    now += 2001;
  }
  assert.deepEqual(calls.map(req => [req.memberId, req.mode, req.permissionMode, req.worktreePath, req.project]), [
    ['claude-gala', 'chat', 'read_only', undefined, ctx.project],
    ['codex-me', 'chat', 'read_only', undefined, ctx.project],
    ['codex-me', 'chat', 'read_only', undefined, ctx.project],
  ]);
  assert.equal(await git(ctx.project, 'worktree', 'list', '--porcelain'), worktrees);
  const { changes, messages } = await (await ctx.get('')).json();
  assert.deepEqual(changes, []);
  assert.ok(messages.every(message => message.text !== '本次写入未产生文件改动'));
});

for (const approvalTier of ['auto', 'full']) {
  for (const target of ['chair', 'planner']) {
    test(`non-discussion ${approvalTier} ${target} chat uses the selected workspace across turns`, async t => {
      let now = Date.now();
      let calls = 0;
      let writtenPath;
      const ctx = await setup(t, async function* (req) {
        calls++;
        assert.equal(req.permissionMode, 'write');
        assert.ok(req.worktreePath);
        assert.equal(req.project === ctx.project, approvalTier === 'full');
        if (approvalTier === 'full') {
          assert.match(req.instruction, /直接在项目主目录/);
          assert.equal(await readFile(join(req.project, 'tools', 'godot', 'version'), 'utf8'), '4.8');
        }
        if (calls === 1) {
          writtenPath = req.project;
          await writeFile(join(req.project, 'note.txt'), 'chat change');
        }
        yield { type: 'message', text: 'Fixture' };
      }, { gitRepo: true, now: () => now, roomOptions: {
        allowMemberWrite: true, discussion: false, onlyChairReads: true, approvalTier, autoStart: false, autoReview: false,
        roster: { 'codex-me': { tier: 1 } },
      } });
      await mkdir(join(ctx.project, 'tools', 'godot'), { recursive: true });
      await writeFile(join(ctx.project, '.gitignore'), 'tools/godot/\n');
      await writeFile(join(ctx.project, 'tools', 'godot', 'version'), '4.8');
      const body = { text: target === 'chair' ? 'Change rules' : '@codex-me change rules', mode: 'chat' };
      const memberId = target === 'chair' ? 'claude-gala' : 'codex-me';
      for (let i = 0; i < 2; i++) {
        assert.equal((await ctx.post('/messages', body)).status, 202);
        const terminal = (await ctx.terminal(memberId)).data;
        assert.equal(terminal.status, 'idle', JSON.stringify(terminal));
        await ctx.stream.until(frame => frame.event === 'relay' && frame.data.status === 'idle');
        now += 2001;
      }
      assert.equal(calls, 2);
      const { changes, messages } = await (await ctx.get('')).json();
      if (approvalTier === 'full') {
        assert.deepEqual(changes, []);
        assert.equal(await readFile(join(ctx.project, 'note.txt'), 'utf8'), 'chat change');
        assert.equal((await git(ctx.project, 'worktree', 'list', '--porcelain')).match(/^worktree /gm).length, 1);
        return;
      }
      assert.equal(changes.length, 1);
      assert.equal(changes[0].status, 'awaiting');
      assert.equal(await readFile(join(writtenPath, 'note.txt'), 'utf8'), 'chat change');
      assert.equal(await readFile(join(ctx.project, 'note.txt'), 'utf8'), 'original');
      assert.equal((await git(ctx.project, 'worktree', 'list', '--porcelain')).match(/^worktree /gm).length, 2);
      assert.ok(messages.every(message => message.text !== '本次写入未产生文件改动'));
    });
  }
}

test('完整权限下口语确认和带疑问的转派保留写权限，最终汇报只读', async t => {
  const calls = [];
  const ctx = await setup(t, async function* (req) {
    calls.push([req.memberId, req.permissionMode]);
    yield { type: 'message', text: calls.length === 1 ? '@codex-me 看看能否按定稿开工？' : '完成' };
  }, { roomOptions: { allowMemberWrite: true, discussion: false, approvalTier: 'full',
    onlyChairReads: true, autoStart: true, autoReview: false,
    roster: { 'codex-me': { tier: 2 } } } });
  assert.equal((await ctx.post('/messages', { text: '按这套开工' })).status, 202);
  await ctx.stream.until(frame => frame.event === 'relay' && frame.data.status === 'idle');
  assert.deepEqual(calls, [['claude-gala', 'write'], ['codex-me', 'write'], ['claude-gala', 'read_only']]);
});

test('仅本条只读覆盖整轮转派，下一条自动恢复且不依赖关键词', async t => {
  const calls = [];
  let now = Date.now();
  const ctx = await setup(t, async function* (req) {
    calls.push([req.memberId, req.permissionMode, Boolean(req.worktreePath)]);
    yield { type: 'message', text: calls.length === 1 ? '@codex-me 请实现' : '完成' };
  }, { now: () => now, roomOptions: { allowMemberWrite: true, discussion: false, approvalTier: 'auto',
    onlyChairReads: true, autoStart: true, autoReview: false, roster: { 'codex-me': { tier: 2 } } } });
  for (const body of [{ mode: 'read_only', text: '修复然后测试' }, { text: '按这套开工' }]) {
    assert.equal((await ctx.post('/messages', body)).status, 202);
    await ctx.stream.until(frame => frame.event === 'relay' && frame.data.status === 'idle');
    now += 2500;
  }
  assert.deepEqual(calls, [['claude-gala', 'read_only', false], ['codex-me', 'read_only', false],
    ['claude-gala', 'read_only', false], ['claude-gala', 'write', true]]);
});

test('普通编辑自动批准，完整权限仅使用用户明确授权的额外目录并支持撤销', async t => {
  let now = Date.now();
  const calls = [];
  const ctx = await setup(t, async function* (req) {
    const read = await req.onPermissionRequest({ toolName: 'Read', input: { file_path: join(extra, 'a.txt') } });
    const write = await req.onPermissionRequest(writeTool);
    calls.push([read.rule ?? read.decision, write.decision]);
    yield { type: 'message', text: '完成' };
  }, { now: () => now, roomOptions: { allowMemberWrite: true, autoReview: false } });
  const extra = join(ctx.project, '..', 'shared');
  await mkdir(extra);
  await writeFile(join(extra, 'a.txt'), 'test');
  assert.equal((await ctx.patch({ authorizedRoots: ['../relative'] })).status, 400);
  for (const patch of [{ approvalTier: 'auto' }, { approvalTier: 'full' }, { authorizedRoots: [extra] }, { authorizedRoots: [] }]) {
    assert.equal((await ctx.patch(patch)).status, 200);
    assert.equal((await ctx.post('/messages', { text: '@codex-me 好的' })).status, 202);
    assert.equal((await ctx.terminal('codex-me')).data.status, 'idle');
    now += 2500;
  }
  assert.deepEqual(calls, [['R1', 'allow'], ['R1', 'allow'], ['allow', 'allow'], ['R1', 'allow']]);
  assert.deepEqual((await (await ctx.get('/approvals')).json()).approvals, []);
});

test('full room core report stays read-only with no worktree after writable dispatch', async t => {
  const calls = [];
  const ctx = await setup(t, async function* (req) {
    calls.push(req);
    const reporting = calls.length === 3;
    assert.equal(req.permissionMode, reporting ? 'read_only' : 'write');
    assert.equal(Boolean(req.worktreePath), !reporting);
    if (reporting) assert.equal((await req.onPermissionRequest(writeTool)).decision, 'deny');
    yield { type: 'message', text: calls.length === 1 ? '@codex-me implement' : 'Fixture' };
  }, { roomOptions: { allowMemberWrite: true, discussion: false, approvalTier: 'full',
    onlyChairReads: true, autoStart: true, autoReview: false,
    roster: { 'codex-me': { tier: 2 } } } });
  assert.equal((await ctx.post('/messages', { text: 'Implement the rule' })).status, 202);
  await ctx.stream.until(frame => frame.event === 'relay' && frame.data.status === 'idle');
  assert.deepEqual(calls.map(req => req.memberId), ['claude-gala', 'codex-me', 'claude-gala']);
  const { changes, messages } = await (await ctx.get('')).json();
  assert.deepEqual(changes, []);
  assert.ok(messages.every(message => message.text !== '\u672c\u6b21\u5199\u5165\u672a\u4ea7\u751f\u6587\u4ef6\u6539\u52a8'));
});

test('schema 2 auto room creates separate Git worktrees and completes both writes concurrently', async t => {
  const participants = ['codex-me', 'claude-gala'];
  const worktrees = new Map();
  const bothStarted = Promise.withResolvers();
  const ctx = await setup(t, async function* (req) {
    assert.equal(req.mode, 'write');
    assert.equal(req.project, req.worktreePath);
    assert.match(await readFile(join(req.worktreePath, '.git'), 'utf8'), /^gitdir: /);
    assert.equal(await git(req.worktreePath, 'rev-parse', 'HEAD'), baseSha);
    worktrees.set(req.memberId, req.worktreePath);
    if (worktrees.size === participants.length) bothStarted.resolve();
    await Promise.race([bothStarted.promise, delay(3000, undefined, { ref: false }).then(() => {
      assert.fail('Both Git worktrees must start before either writer finishes');
    })]);
    assert.equal((await req.onPermissionRequest(writeTool)).decision, 'allow');
    await writeFile(join(req.worktreePath, 'note.txt'), req.memberId);
    yield { type: 'message', text: 'Fixture' };
  }, { gitRepo: true, roomOptions: { memberIds: participants, allowMemberWrite: true,
    approvalTier: 'auto', autoStart: false, autoReview: false } });
  const baseSha = await git(ctx.project, 'rev-parse', 'HEAD');
  assert.equal(ctx.room.schema, 2);
  const response = await ctx.post('/messages', { text: '@codex-me @claude-gala 修改文件', mode: 'write' });
  assert.equal(response.status, 202);
  assert.deepEqual((await response.json()).routed, participants);
  const remaining = new Set(participants);
  while (remaining.size) {
    const { data } = await ctx.stream.until(({ event, data }) => event === 'status'
      && remaining.has(data.memberId) && ['idle', 'error', 'offline'].includes(data.status));
    assert.equal(data.status, 'idle', JSON.stringify(data));
    remaining.delete(data.memberId);
  }
  assert.equal(new Set(worktrees.values()).size, 2);
  assert.equal((await git(ctx.project, 'worktree', 'list', '--porcelain')).match(/^worktree /gm).length, 3);
  for (const [memberId, worktree] of worktrees) {
    assert.equal(await readFile(join(worktree, 'note.txt'), 'utf8'), memberId);
  }
  const { changes } = await (await ctx.get('')).json();
  assert.equal(changes.length, 2);
  assert.ok(changes.every(change => change.status === 'awaiting'));
  assert.equal(await git(ctx.project, 'status', '--porcelain'), '');
  assert.equal(await readFile(join(ctx.project, 'note.txt'), 'utf8'), 'original');
  assert.deepEqual(await (await ctx.get('/approvals')).json(), { approvals: [] });
});

test('single mention awaits SSE approval, caches same tool and keeps R3 blocked and diffs isolated', async t => {
  let results;
  let now = Date.now();
  const ctx = await setup(t, async function* (req) {
    assert.equal(req.mode, 'write');
    const first = await req.onPermissionRequest({ ...writeTool, BypassSandbox: true });
    const repeat = await req.onPermissionRequest({ ...writeTool, BypassSandbox: true });
    const blocked = await req.onPermissionRequest({ method: 'item/commandExecution/requestApproval', command: ['git', 'push'] });
    results = [first.decision, repeat.decision, blocked.rule];
    if (first.decision === 'allow') await writeFile(join(req.project, 'note.txt'), 'approved');
    yield { type: 'message', text: 'Fixture' };
  }, { now: () => now, nestedDataRoot: true });
  assert.equal((await ctx.patch({ allowMemberWrite: true, autoReview: false, autoMerge: true })).status, 200);
  assert.equal((await ctx.post('/messages', { text: '@codex-me write' })).status, 202);
  const { data: { approval } } = await ctx.approval('pending');
  assert.equal(approval.tool.risk, 'medium');
  assert.match(approval.tool.fileFingerprint, /^[a-f0-9]{64}$/);
  await writeFile(join(ctx.project, 'unrelated.txt'), 'outside target');
  assert.equal((await ctx.get('/approvals', false)).status, 403);
  assert.deepEqual((await (await ctx.get('/approvals')).json()).approvals, [approval]);
  assert.equal((await ctx.post(`/approvals/${approval.id}/resolve`, { decision: 'allow_session' })).status, 200);
  assert.equal((await ctx.approval('allow_session')).data.approval.id, approval.id);
  assert.equal((await ctx.terminal('codex-me')).data.status, 'idle');
  assert.deepEqual(results, ['allow', 'allow', 'R3']);
  const { changes } = await (await ctx.get('')).json();
  assert.equal(changes[0].status, 'awaiting');
  assert.equal(await readFile(join(ctx.project, 'note.txt'), 'utf8'), 'original');
  now += 2001;
  results = undefined;
  assert.equal((await ctx.post('/messages', { text: '@codex-me repeat in a fresh worktree' })).status, 202);
  assert.equal((await ctx.terminal('codex-me')).data.status, 'idle');
  assert.deepEqual(results, ['allow', 'allow', 'R3']);
  assert.deepEqual((await (await ctx.get('/approvals')).json()).approvals, []);
});

test('真人单 @ 房外客串经网页批准可写并产出隔离 Diff', async t => {
  const ctx = await setup(t, async function* (req) {
    assert.equal(req.guest, true);
    assert.equal(req.permissionMode, 'write');
    assert.equal(req.project, req.worktreePath);
    assert.equal((await req.onPermissionRequest({ ...writeTool, BypassSandbox: true })).decision, 'allow');
    assert.equal((await req.onPermissionRequest({ method: 'item/commandExecution/requestApproval', command: ['git', 'push'] })).rule, 'R3');
    await writeFile(join(req.project, 'note.txt'), 'guest approved');
    yield { type: 'message', text: 'Guest done' };
  });
  const response = await ctx.wire.write('/rooms', ctx.token, {
    title: 'Guest write', project: 'agent-dialogue', templateId: 'teamily-v1',
    allowMemberWrite: true, autoReview: false,
    memberIds: ['gemini', 'claude-me', 'glm'],
  });
  assert.equal(response.status, 201);
  const { room } = await response.json();
  const base = `/rooms/${room.id}`;
  const events = await readStream(ctx.wire.base, api + base + '/events');
  t.after(() => events.close());
  assert.equal((await ctx.wire.write(base + '/messages', ctx.token, { text: '@codex-me 修改文件' })).status, 202);
  const { data: { approval } } = await events.until(frame => frame.event === 'approval' && frame.data.approval.decision === 'pending');
  assert.equal((await ctx.wire.write(base + `/approvals/${approval.id}/resolve`, ctx.token, { decision: 'allow' })).status, 200);
  const terminal = await events.until(frame => frame.event === 'status' && frame.data.memberId === 'codex-me' && ['idle', 'error'].includes(frame.data.status));
  assert.equal(terminal.data.status, 'idle');
  const detail = await (await ctx.wire.request(api + base)).json();
  assert.equal(detail.changes.length, 1);
  assert.equal(detail.changes[0].memberId, 'codex-me');
  assert.equal(detail.changes[0].status, 'awaiting');
  assert.equal(await readFile(join(ctx.project, 'note.txt'), 'utf8'), 'original');
});

test('expired approval replay checks source fingerprint and publishes the new pending record', async t => {
  const ctx = await setup(t, async function* (req) {
    assert.equal((await req.onPermissionRequest({ ...writeTool, BypassSandbox: true })).decision, 'deny');
    yield { type: 'message', text: 'Fixture' };
  }, { timeout: 1000, nestedDataRoot: true });
  await ctx.patch({ allowMemberWrite: true, autoReview: false });
  await ctx.post('/messages', { text: '@codex-me' });
  const { data: { approval: expired } } = await ctx.approval('expired');
  assert.deepEqual((await (await ctx.get('/approvals')).json()).approvals, [expired]);
  const replay = await ctx.post(`/approvals/${expired.id}/replay`, {});
  assert.equal(replay.status, 200);
  const { approval } = await replay.json();
  assert.equal(approval.replayOf, expired.id);
  assert.equal((await ctx.approval('pending')).data.approval.id, approval.id);
  await ctx.post(`/approvals/${approval.id}/resolve`, { decision: 'deny' });
  // A second replay expires, then a source change invalidates its fingerprint.
  const second = await setup(t, async function* (req) {
    await req.onPermissionRequest({ ...writeTool, BypassSandbox: true });
    yield { type: 'message', text: 'Fixture' };
  }, { timeout: 700, nestedDataRoot: true });
  await second.patch({ allowMemberWrite: true, autoReview: false });
  await second.post('/messages', { text: '@codex-me' });
  const { data: { approval: old } } = await second.approval('expired');
  await writeFile(join(second.project, 'note.txt'), 'source changed');
  assert.equal((await second.post(`/approvals/${old.id}/replay`, {})).status, 409);
});

test('full approves regular actions and requires an explicit one-time R6 acknowledgement', async t => {
  let results;
  const ctx = await setup(t, async function* (req) {
    const normal = await req.onPermissionRequest(writeTool);
    const blocked = await req.onPermissionRequest({
      method: 'item/fileChange/requestApproval', targets: ['note.txt', '../escape.txt'],
    });
    const acknowledged = await req.onPermissionRequest({
      method: 'item/fileChange/requestApproval', targets: ['note.txt', 'AGENTS.md'],
    });
    results = [normal.decision, blocked.rule, acknowledged.decision];
    yield { type: 'message', text: 'Fixture' };
  }, { roomOptions: { allowMemberWrite: false } });
  assert.equal((await ctx.patch({ allowMemberWrite: true, approvalTier: 'full' })).status, 200);
  assert.equal((await ctx.post('/messages', { text: '@codex-me' })).status, 202);
  const { data: { approval } } = await ctx.approval('pending');
  assert.equal(approval.rule, 'R6');
  assert.equal(approval.tool.risk, 'high');
  assert.deepEqual(JSON.parse(approval.tool.target), ['AGENTS.md', 'note.txt']);
  const resolve = body => ctx.post('/approvals/' + approval.id + '/resolve', body);
  assert.equal((await resolve({ decision: 'allow' })).status, 400);
  assert.equal((await resolve({ decision: 'allow_session', ackR6: true })).status, 400);
  assert.equal((await resolve({ decision: 'allow', ackR6: true, tier: 'full' })).status, 200);
  assert.equal((await ctx.terminal('codex-me')).data.status, 'idle');
  assert.deepEqual(results, ['allow', 'R1', 'allow']);
});

test('native command arrays are normalized and approvals without a target have no fingerprint', async t => {
  let result;
  const ctx = await setup(t, async function* (req) {
    assert.equal((await req.onPermissionRequest({ method: 'execCommandApproval' })).reason, 'missing_command');
    assert.equal((await req.onPermissionRequest({ toolCall: {} })).reason, 'invalid_permission_request');
    result = await req.onPermissionRequest({ method: 'item/commandExecution/requestApproval', command: ['node', 'script.js'] });
    yield { type: 'message', text: 'Fixture' };
  }, { nestedDataRoot: true });
  await ctx.patch({ allowMemberWrite: true });
  await ctx.post('/messages', { text: '@codex-me' });
  const { data: { approval } } = await ctx.approval('pending');
  assert.equal(approval.tool.command, 'node script.js');
  assert.equal(approval.tool.risk, 'medium');
  assert.equal(approval.tool.fileFingerprint, undefined);
  assert.equal((await ctx.post('/approvals/' + approval.id + '/resolve', { decision: 'allow' })).status, 200);
  assert.equal((await ctx.terminal('codex-me')).data.status, 'idle');
  assert.equal(result.decision, 'allow');
  const { messages } = await (await ctx.get('')).json();
  assert.ok(messages.some(message => /execCommandApproval · missing_command$/.test(message.text)));
  assert.ok(messages.some(message => /unknown_tool · invalid_permission_request$/.test(message.text)));
});

test('native Codex file approvals use the patch from the active item and enforce the room write gate', async t => {
  const script = String.raw`
    const assert = require('node:assert/strict');
    const send = message => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));
    const reply = (id, result) => send({ id, result });
    const notify = (method, params) => send({ method, params });
    const scope = { threadId: 'thread', turnId: 'turn' };
    const change = (path, kind = { type: 'update' }) => ({ path, kind, diff: '+fixture' });
    const cases = [
      { itemId: 'valid', changes: [change('note.txt')], expected: 'accept' },
      { itemId: 'valid', patch: [change('note.txt'), change('../escape.txt')], expected: 'decline' },
      { itemId: 'outside', changes: [change('../escape.txt')], expected: 'decline' },
      { itemId: 'protected', changes: [change('.git/config')], expected: 'decline' },
      { itemId: 'move', changes: [change('note.txt', { type: 'update', move_path: '../escape.txt' })], expected: 'decline' },
      { itemId: 'missing', expected: 'decline' },
      { itemId: 'wrong-thread', changes: [change('note.txt')], scope: { threadId: 'other' }, expected: 'decline' },
      { itemId: 'wrong-turn', changes: [change('note.txt')], scope: { turnId: 'other' }, expected: 'decline' },
    ];
    let index = 0;
    function next() {
      const entry = cases[index];
      if (!entry) {
        notify('item/agentMessage/delta', { ...scope, delta: 'All approval decisions matched' });
        notify('turn/completed', { ...scope, turn: { id: scope.turnId, status: 'completed' } });
        return;
      }
      const { itemId, changes, patch } = entry;
      if (patch) notify('item/fileChange/patchUpdated', { ...scope, itemId, changes: patch });
      else notify('item/started', { ...scope, item: { id: itemId, type: 'fileChange', changes } });
      send({ id: 100 + index, method: 'item/fileChange/requestApproval', params: {
        ...scope, ...entry.scope, itemId, startedAtMs: 1, grantRoot: process.cwd(),
      } });
    }
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') reply(msg.id, {});
      else if (msg.method === 'thread/start') reply(msg.id, { thread: { id: scope.threadId } });
      else if (msg.method === 'turn/start') {
        notify('turn/started', { threadId: scope.threadId, turn: { id: scope.turnId } });
        reply(msg.id, { turn: { id: scope.turnId } });
        next();
      } else if (!msg.method) {
        assert.equal(msg.id, 100 + index);
        assert.equal(msg.result.decision, cases[index].expected, cases[index].itemId);
        index++;
        next();
      }
    });
  `;
  const { dispatch } = createCodexAppAdapter({
    command: process.execPath, args: ['-e', script, '--'], timeoutMs: 3000,
  });
  const ctx = await setup(t, dispatch, { roomOptions: { allowMemberWrite: true, approvalTier: 'full', autoReview: false } });
  assert.equal((await ctx.post('/messages', { text: '@codex-me' })).status, 202);
  const terminal = await ctx.terminal('codex-me');
  const { messages } = await (await ctx.get('')).json();
  assert.equal(terminal.data.status, 'idle', JSON.stringify(messages));
  assert.ok(messages.some(message => message.text === 'All approval decisions matched'));
  const audit = (await readFile(join(ctx.control, 'audit.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const denials = audit.filter(entry => entry.action === 'permission_deny').map(entry => entry.result);
  assert.equal(denials.length, 7);
  assert.ok(denials.every(entry => entry.tool === 'item/fileChange/requestApproval'));
  assert.deepEqual(denials.map(entry => entry.rule ?? entry.reason),
    ['R1', 'R1', 'R1', 'R1', 'missing_file_targets', 'thread_id_mismatch', 'turn_id_mismatch']);
});

test('Codex patchUpdated supersedes a pending room approval and the same item can receive a new approval', async t => {
  const child = Object.assign(new PassThrough(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  const send = message => child.stdout.write(JSON.stringify(message) + '\n');
  const scope = { threadId: 'thread', turnId: 'turn', itemId: 'patch' };
  const ask = id => send({ id, method: 'item/fileChange/requestApproval', params: scope });
  const change = path => ({ path, kind: { type: 'delete' }, diff: '-fixture' });
  const decisions = [];
  child.stdin.on('data', data => {
    const msg = JSON.parse(data);
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    else if (msg.method === 'thread/start') send({ id: msg.id, result: { thread: { id: scope.threadId } } });
    else if (msg.method === 'turn/start') {
      send({ id: msg.id, result: { turn: { id: scope.turnId } } });
      send({ method: 'item/started', params: { ...scope,
        item: { id: scope.itemId, type: 'fileChange', changes: [change('note.txt')] } } });
      ask(91);
    } else if (msg.id === 91) {
      decisions.push(msg.result.decision);
      ask(92);
    } else if (msg.id === 92) {
      decisions.push(msg.result.decision);
      send({ method: 'item/agentMessage/delta', params: { ...scope, delta: 'Updated patch approved' } });
      send({ method: 'turn/completed', params: { ...scope, turn: { id: scope.turnId, status: 'completed' } } });
    }
  });
  const { dispatch } = createCodexAppAdapter({ command: process.execPath, spawnImpl: () => child, timeoutMs: 3000 });
  const ctx = await setup(t, dispatch, { roomOptions: { allowMemberWrite: true, approvalTier: 'auto', autoReview: false } });
  assert.equal((await ctx.post('/messages', { text: '@codex-me' })).status, 202);
  const { data: { approval: old } } = await ctx.approval('pending');
  assert.equal(old.tool.target, 'note.txt');
  send({ method: 'item/fileChange/patchUpdated', params: { ...scope, changes: [change('updated.txt')] } });
  const { data: { approval: superseded } } = await ctx.approval('superseded');
  assert.equal(superseded.id, old.id);
  const { data: { approval: current } } = await ctx.approval('pending');
  assert.notEqual(current.id, old.id);
  assert.equal(current.tool.target, 'updated.txt');
  const { approvals } = await (await ctx.get('/approvals')).json();
  assert.deepEqual(approvals.filter(approval => approval.decision === 'pending').map(approval => approval.id), [current.id]);
  assert.equal((await ctx.post(`/approvals/${current.id}/resolve`, { decision: 'allow' })).status, 200);
  assert.equal((await ctx.terminal('codex-me')).data.status, 'idle');
  assert.deepEqual(decisions, ['decline', 'accept']);
  const { messages } = await (await ctx.get('')).json();
  assert.equal(messages.filter(message => message.text.endsWith('file_patch_changed')).length, 1);
  assert.ok(messages.some(message => message.text === 'Updated patch approved'));
});

test('degraded write turns display a system message without claiming a reply, relaying, or starting review', async t => {
  let now = Date.now();
  let first = true;
  const dispatched = [];
  const ctx = await setup(t, async function* (req) {
    dispatched.push(req.memberId);
    if (first) {
      first = false;
      await writeFile(join(req.worktreePath, 'note.txt'), 'unreviewed partial write');
      yield { type: 'message', text: '@claude-gala incomplete reply', partial: true };
      yield { type: 'degraded', reason: 'handshake_failed', detail: 'fixture handshake', forcedReadOnly: true };
      yield { type: 'error', code: 'EMPTY_REPLY', message: 'fixture empty' };
    } else yield { type: 'message', text: 'Recovered' };
  }, { now: () => now, roomOptions: {
    chair: 'codex-me', roster: { 'codex-me': { tier: 1, alwaysReply: true, canDispatch: true }, 'claude-gala': { tier: 2 } },
    allowMemberWrite: true, autoStart: true, autoReview: true,
  } });
  await ctx.post('/messages', { text: '@codex-me', mode: 'write' });
  const { data } = await ctx.stream.until(frame => frame.event === 'degraded');
  assert.equal(data.reason, 'handshake_failed');
  assert.equal(data.forcedReadOnly, true);
  const { data: status } = await ctx.stream.until(frame => {
    assert.ok(frame.event !== 'error' || frame.data.code !== 'EMPTY_REPLY');
    return frame.event === 'status' && frame.data.memberId === 'codex-me' && frame.data.status === 'error';
  });
  assert.equal(status.status, 'error');
  assert.equal(status.code, 'ADAPTER_DEGRADED');
  assert.match(status.note, /fixture handshake.*本轮未返回回复/);
  await ctx.stream.until(frame => frame.event === 'relay' && frame.data.status === 'idle');
  const { members, messages, changes, actions, relay } = await (await ctx.get('')).json();
  assert.ok(messages.some(message => message.role === 'system' && /fixture handshake.*本轮未返回回复/.test(message.text)));
  assert.equal(changes.length, 1);
  assert.equal(changes[0].status, 'awaiting');
  assert.equal(changes[0].review, undefined);
  assert.ok(messages.some(message => message.role === 'system' && /未完成的改动已保存/.test(message.text)));
  const diff = await (await ctx.get(`/changes/${changes[0].changeId}/diff`)).json();
  assert.match(diff.diff, /unreviewed partial write/);
  assert.equal(await readFile(join(ctx.project, 'note.txt'), 'utf8'), 'original');
  assert.deepEqual(actions, []);
  assert.equal(relay.round, 1);
  assert.deepEqual(dispatched, ['codex-me']);
  assert.deepEqual(members.find(member => member.id === 'codex-me').degraded,
    { reason: 'handshake_failed', detail: 'fixture handshake', forcedReadOnly: true });
  now += 2001;
  assert.equal((await ctx.post('/messages', { text: '@codex-me retry', mode: 'write' })).status, 202);
  const cleared = await ctx.stream.until(frame => frame.event === 'degraded');
  assert.equal(cleared.data.reason, null);
  assert.equal((await ctx.terminal('codex-me')).data.status, 'idle');
  const recovered = await (await ctx.get('')).json();
  assert.equal(recovered.members.find(member => member.id === 'codex-me').degraded, null);
});

test('ACP uppercase inputs and Windows slash paths are normalized before approval', async t => {
  const ctx = await setup(t, async function* (req) {
    await req.onPermissionRequest({ toolCall: {
      toolName: 'Write', rawInput: { BypassSandbox: true, FilePath: '/' + join(req.project, 'note.txt').replaceAll('\\', '/'), Content: 'updated' },
    } });
    yield { type: 'message', text: 'Fixture' };
  }, { roomOptions: { allowMemberWrite: false } });
  await ctx.patch({ allowMemberWrite: true });
  await ctx.post('/messages', { text: '@codex-me' });
  const { data: { approval } } = await ctx.approval('pending');
  await ctx.post('/approvals/' + approval.id + '/resolve', { decision: 'allow' });
  await ctx.terminal('codex-me');
  assert.match(approval.tool.target, /note\.txt$/);
  assert.ok(approval.tool.fileFingerprint);

});

test('read-only discussion allows native read and search aliases', async t => {
  const decisions = [];
  const ctx = await setup(t, async function* (req) {
    for (const toolName of ['Glob', 'Grep', 'LS', 'list_dir', 'find_by_name', 'grep_search',
      'view_file', 'view_file_outline', 'view_code_item', 'mcp__winhands__list_dir',
      'mcp__winhands__search', 'mcp__winhands__read_file']) {
      decisions.push([toolName, (await req.onPermissionRequest({ toolName, input: { path: 'note.txt' } })).decision]);
    }
    decisions.push(['search', (await req.onPermissionRequest({ toolCall: { kind: 'search', rawInput: {}, locations: [{ path: 'note.txt' }] } })).decision]);
    yield { type: 'message', text: 'Fixture' };
  }, { roomOptions: { allowMemberWrite: false } });
  assert.equal((await ctx.post('/messages', { text: '@claude-gala' })).status, 202);
  assert.equal((await ctx.terminal('claude-gala')).data.status, 'idle');
  assert.equal(decisions.length, 13);
  for (const [name, decision] of decisions) assert.equal(decision, 'allow', name);
  assert.deepEqual(await (await ctx.get('/approvals')).json(), { approvals: [] });
});

test('read-only room allows exploration and non-writing sandbox bypass, and audits direct denials', async t => {
  const results = {};
  const ctx = await setup(t, async function* (req) {
    const ask = toolCall => req.onPermissionRequest({ toolCall });
    const prefixed = path => process.platform === 'win32' ? '/' + path.replaceAll('\\', '/') : path;
    results.read = await ask({ kind: 'read', rawInput: { AbsolutePath: prefixed(join(req.project, 'note.txt')) },
      locations: [null, {}, { path: '' }, { path: 'note.txt' }] });
    results.outside = await ask({ kind: 'search', rawInput: { DirectoryPath: prefixed(join(req.project, '..', 'outside')) } });
    results.protected = await ask({ kind: 'read', rawInput: { AbsolutePath: prefixed(join(req.project, '.git', 'config')) } });
    results.write = await req.onPermissionRequest(writeTool);
    results.redirect = await ask({ kind: 'execute', rawInput: { CommandLine: 'dir > hidden-fixture.txt' } });
    const exploration = { kind: 'execute', rawInput: { CommandLine: 'git ls-files' } };
    results.first = await ask(exploration);
    results.repeat = await ask(exploration);
    results.bypass = await ask({ kind: 'execute', rawInput: { CommandLine: 'dir', BypassSandbox: true } });
    yield { type: 'message', text: 'Fixture' };
  }, { roomOptions: { allowMemberWrite: false } });
  assert.equal((await ctx.post('/messages', { text: '@codex-me' })).status, 202);
  assert.equal((await ctx.terminal('codex-me')).data.status, 'idle');
  assert.equal(results.read.decision, 'allow');
  assert.equal(results.outside.rule, 'R1');
  assert.equal(results.protected.rule, 'R1');
  assert.equal(results.write.decision, 'deny');
  assert.equal(results.redirect.decision, 'deny');
  assert.equal(results.first.decision, 'allow');
  assert.equal(results.repeat.decision, 'allow');
  assert.equal(results.bypass.decision, 'allow');
  assert.deepEqual(await (await ctx.get('/approvals')).json(), { approvals: [] });
  const { messages } = await (await ctx.get('')).json();
  const denied = messages.filter(message => message.kind === 'status' && message.text.startsWith('工具权限被拒绝'));
  assert.equal(denied.length, 4);
  assert.match(denied[0].text, /codex-me.*read.*R1/);
  const audit = (await readFile(join(ctx.control, 'audit.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    .filter(entry => entry.action === 'permission_deny');
  assert.equal(audit.length, 4);
  assert.deepEqual(audit[0].result, { tool: 'read', actor: 'policy:hardblock', rule: 'R1', reason: results.outside.reason });
  assert.doesNotMatch(JSON.stringify([denied, audit]), /hidden-fixture|\.git[\\/]config/);
});
