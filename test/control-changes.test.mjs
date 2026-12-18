import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { fixtureAdapter } from '../lib/control/adapters/fixture.mjs';
import { claudeMe } from '../lib/control/adapters/claude-me.mjs';
import { createProjectLocks } from '../lib/control/locks.mjs';
import { pathKey } from '../lib/control/security.mjs';
import { defaultFixtures, readStream, startFixture, temporaryData } from '../tools/control-smoke.mjs';

const exec = promisify(execFile);
const git = async (cwd, ...args) => (await exec('git', args, {
  cwd, windowsHide: true, timeout: 30_000, maxBuffer: 2 * 1024 * 1024, shell: false,
})).stdout;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const members = ['codex-me', 'claude-me'];
const writer = 'claude-me';
const writeRequest = { text: '@claude-me M2 测试', mode: 'write' };
const draftMarker = 'M2-private-patch-body';

async function edit(ctx) {
  assert.equal(ctx.mode, 'write');
  assert.equal(ctx.project, ctx.worktreePath);
  assert.equal(ctx.session, undefined);
  await writeFile(join(ctx.project, 'edit.txt'), 'changed\nsecond\n');
  await writeFile(join(ctx.project, '新增 note.txt'), `${draftMarker}\n`);
  await rm(join(ctx.project, 'delete.txt'));
}

async function setup(t, { respond = edit, nonGit = false, chairReply, interruptCode } = {}) {
  const temp = await temporaryData();
  let wire;
  t.after(async () => { await wire?.close(); await temp.remove(); });
  const root = join(temp.directory, 'repo');
  const worktreeRoot = join(temp.directory, 'worktrees');
  const control = join(temp.directory, 'control');
  await mkdir(root);
  await mkdir(control);
  await writeFile(join(control, 'projects.json'), JSON.stringify({
    schema: 1, projects: [{ id: 'agent-dialogue', label: 'M2 test', root }],
  }));
  await writeFile(join(root, 'edit.txt'), 'original\n');
  await writeFile(join(root, 'delete.txt'), 'removed\n');
  if (!nonGit) {
    await git(root, 'init', '-b', 'main');
    await git(root, 'config', 'core.autocrlf', 'false');
    await git(root, 'config', 'user.name', 'M2 Fixture');
    await git(root, 'config', 'user.email', 'm2@example.invalid');
    await git(root, 'add', '.');
    await git(root, '-c', 'commit.gpgsign=false', 'commit', '-m', 'Initial fixture');
  }
  const fixtures = defaultFixtures();
  const fake = id => fixtureAdapter(id, { respond: async ctx => {
    if (ctx.mode === 'write') await respond(ctx);
    return '本轮已完成';
  } });
  fixtures.set(writer, interruptCode ? { ...fake(writer), async *dispatch(ctx) {
    await respond(ctx);
    yield { type: 'error', code: interruptCode, message: '模拟中断' };
  } } : fake(writer));
  fixtures.set('glm', fake('glm'));
  if (chairReply) fixtures.set('codex-me', fixtureAdapter('codex-me', { respond: chairReply }));
  let token;
  let now = Date.now();
  async function start() {
    wire = await startFixture(temp.directory, { fixtures, now: () => now, options: { worktreeRoot, relayDelayMs: 10 } });
    ({ token } = await wire.bootstrap());
  }
  await start();
  const roomPath = room => `/rooms/${room.id}`;
  const changePath = (room, changeId) => `${roomPath(room)}/changes/${changeId}`;
  const request = path => wire.request('/api/control' + path);
  const send = (room, body = writeRequest) => {
    now += 2001;
    return wire.write(`${roomPath(room)}/messages`, token, body);
  };
  const detail = async room => (await request(roomPath(room))).json();
  const events = (room, seq) => readStream(wire.base, `/api/control${roomPath(room)}/events?after=${seq}`, { timeoutMs: 15_000 });
  async function waitFor(room, seq, memberId = writer, expected = 'idle') {
    const stream = await events(room, seq);
    try {
      const frame = await stream.until(({ event, data }) => event === 'status' && data.memberId === memberId && ['idle', 'error'].includes(data.status));
      assert.equal(frame.data.status, expected, JSON.stringify(frame.data));
      return frame.data;
    } finally { stream.close(); }
  }
  return {
    root, worktreeRoot, control, detail, send, events, waitFor,
    room: body => wire.create(token, { memberIds: members, allowMemberWrite: true, autoReview: false, ...body }),
    diff: (room, id) => request(`${changePath(room, id)}/diff`),
    decide: (room, id, decision) => wire.write(`${changePath(room, id)}/decide`, token, { decision }),
    revert: (room, id) => wire.write(`${changePath(room, id)}/revert`, token, {}),
    remove: room => wire.write(roomPath(room), token, undefined, { method: 'DELETE' }),
    record: async id => JSON.parse(await readFile(join(control, 'changes', `${id}.json`), 'utf8')),
    async restart() { await wire.close(); await start(); },
    async draft(room, body) {
      const response = await send(room, body);
      assert.equal(response.status, 202);
      await waitFor(room, (await response.json()).seq);
      const { changes } = await detail(room);
      return changes.at(-1);
    },
  };
}

async function expectCode(response, status, code) {
  assert.equal(response.status, status);
  assert.equal((await response.json()).code, code);
}

test('允许写入时，先梳理需求不创建工作树，随后要求修复才创建', async t => {
  const ws = await setup(t);
  const room = await ws.room({ discussion: false });
  const metadata = join(ws.root, '.git', 'worktrees');
  await writeFile(metadata, 'block checkout');
  const read = await ws.send(room, { mode: 'read_only', text: '@claude-me 需要实现批量测试并验证修复，请你先帮我梳理清楚需求' });
  assert.equal(read.status, 202);
  await ws.waitFor(room, (await read.json()).seq);
  assert.deepEqual((await ws.detail(room)).changes, []);
  await assert.rejects(stat(ws.worktreeRoot), { code: 'ENOENT' });
  await rm(metadata);
  const change = await ws.draft(room, { text: '@claude-me 请你按照建议方案修复' });
  assert.ok(change);
});

test('工作树内本地提交仍按原始基线生成可验收的补丁', async t => {
  const ws = await setup(t, { respond: async req => {
    await writeFile(join(req.project, 'edit.txt'), 'committed\n');
    await git(req.project, 'add', 'edit.txt');
    await git(req.project, '-c', 'commit.gpgsign=false', 'commit', '-m', 'Fixture local commit');
  } });
  const room = await ws.room({ approvalTier: 'full' });
  const head = await git(ws.root, 'rev-parse', 'HEAD');
  const change = await ws.draft(room);
  assert.equal(change.status, 'awaiting');
  assert.equal(await readFile(join(ws.root, 'edit.txt'), 'utf8'), 'original\n');
  assert.equal((await ws.decide(room, change.changeId, 'apply')).status, 200);
  assert.equal(await readFile(join(ws.root, 'edit.txt'), 'utf8'), 'committed\n');
  assert.equal(await git(ws.root, 'rev-parse', 'HEAD'), head);
});

test('写回合隔离主工作区，新增、修改和删除准确进入补丁，事件仅含摘要', async t => {
  const ws = await setup(t);
  const room = await ws.room();
  const before = digest(await readFile(join(ws.root, 'edit.txt')));
  const change = await ws.draft(room);
  const record = await ws.record(change.changeId);
  assert.equal(change.status, 'awaiting');
  assert.ok((await stat(record.worktreePath)).isDirectory());
  assert.equal(await git(ws.root, 'status', '--porcelain'), '');
  assert.equal(digest(await readFile(join(ws.root, 'edit.txt'))), before);
  assert.equal(await readFile(join(ws.root, 'delete.txt'), 'utf8'), 'removed\n');
  assert.deepEqual(new Map(change.files.map(({ path, added, removed }) => [path, [added, removed]])),
    new Map([['edit.txt', [2, 1]], ['delete.txt', [0, 1]], ['新增 note.txt', [1, 0]]]));
  assert.deepEqual([change.added, change.removed], [3, 2]);
  const response = await ws.diff(room, change.changeId);
  assert.equal(response.status, 200);
  const { diff, truncated } = await response.json();
  assert.equal(truncated, false);
  assert.match(diff, /new file mode/);
  assert.match(diff, /deleted file mode/);
  assert.match(diff, /\+changed/);
  assert.match(diff, new RegExp(draftMarker));
  assert.equal(record.patchSha256, digest(diff));
  const journal = await readFile(join(ws.control, 'rooms', room.id, 'events.jsonl'), 'utf8');
  assert.doesNotMatch(journal, /diff --git|M2-private-patch-body/);
  await assert.rejects(stat(join(ws.control, 'sessions')), { code: 'ENOENT' });
  const other = await ws.room();
  await expectCode(await ws.diff(other, change.changeId), 404, 'CHANGE_NOT_FOUND');
  await expectCode(await ws.decide(other, change.changeId, 'apply'), 404, 'CHANGE_NOT_FOUND');
});

test('应用变更写入正确字节、保留未暂存状态、清理工作树并记录事件', async t => {
  const ws = await setup(t);
  const room = await ws.room();
  const { changeId } = await ws.draft(room);
  const { worktreePath, baseSha } = await ws.record(changeId);
  const response = await ws.decide(room, changeId, 'apply');
  assert.equal(response.status, 200);
  assert.equal((await response.json()).change.status, 'applied');
  assert.equal(await readFile(join(ws.root, 'edit.txt'), 'utf8'), 'changed\nsecond\n');
  assert.equal(await readFile(join(ws.root, '新增 note.txt'), 'utf8'), `${draftMarker}\n`);
  await assert.rejects(stat(join(ws.root, 'delete.txt')), { code: 'ENOENT' });
  await assert.rejects(stat(worktreePath), { code: 'ENOENT' });
  assert.equal(await git(ws.root, 'diff', '--cached', '--name-only'), '');
  assert.equal((await git(ws.root, 'rev-parse', 'HEAD')).trim(), baseSha);
  assert.equal((await ws.record(changeId)).status, 'applied');
  const journal = (await readFile(join(ws.control, 'rooms', room.id, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(journal.filter(event => event.type === 'change').map(event => event.status), ['awaiting', 'applied']);
  assert.ok(journal.some(event => event.role === 'system' && event.text === '变更已应用到主工作区'));
  assert.equal((await ws.detail(room)).changes.length, 1);
  await expectCode(await ws.decide(room, changeId, 'apply'), 409, 'CHANGE_NOT_AWAITING');
});

test('应用冲突保留主工作区字节和 awaiting 状态', async t => {
  const ws = await setup(t);
  const room = await ws.room();
  const { changeId } = await ws.draft(room);
  const file = join(ws.root, 'edit.txt');
  const bytes = Buffer.from('local\r\nchanges\r\n');
  await writeFile(file, bytes);
  await expectCode(await ws.decide(room, changeId, 'apply'), 409, 'CHANGE_CONFLICT');
  assert.deepEqual(await readFile(file), bytes);
  assert.equal(await readFile(join(ws.root, 'delete.txt'), 'utf8'), 'removed\n');
  await assert.rejects(stat(join(ws.root, '新增 note.txt')), { code: 'ENOENT' });
  assert.equal((await ws.record(changeId)).status, 'awaiting');
});

test('丢弃删除工作树及补丁，主工作区保持干净', async t => {
  const ws = await setup(t);
  const room = await ws.room();
  const { changeId } = await ws.draft(room);
  const { worktreePath } = await ws.record(changeId);
  const response = await ws.decide(room, changeId, 'discard');
  assert.equal(response.status, 200);
  assert.equal((await response.json()).change.status, 'discarded');
  assert.equal((await ws.record(changeId)).status, 'discarded');
  await assert.rejects(stat(worktreePath), { code: 'ENOENT' });
  await assert.rejects(stat(join(ws.control, 'changes', `${changeId}.patch`)), { code: 'ENOENT' });
  assert.equal(await git(ws.root, 'status', '--porcelain'), '');
});

test('非 Git 项目接受派单，人工确认后合入影子工作区', async t => {
  const ws = await setup(t, { nonGit: true });
  const room = await ws.room();
  const change = await ws.draft(room);
  assert.equal(change.status, 'awaiting');
  assert.equal(change.requiresHumanMerge, true);
  assert.equal(await readFile(join(ws.root, 'edit.txt'), 'utf8'), 'original\n');
  assert.equal((await ws.decide(room, change.changeId, 'apply')).status, 200);
  assert.equal(await readFile(join(ws.root, 'edit.txt'), 'utf8'), 'changed\nsecond\n');
  await assert.rejects(stat(join(ws.root, 'delete.txt')), { code: 'ENOENT' });
});

test('跨房写者可并发，合并与回滚仍受主工作区锁约束', async t => {
  const entered = Promise.withResolvers();
  const unblock = Promise.withResolvers();
  const ws = await setup(t, { respond: async ctx => {
    if (ctx.memberId === writer) {
      entered.resolve(ctx);
      await unblock.promise;
    }
    await edit(ctx);
  } });
  const a = await ws.room({ roster: { [writer]: { tier: 2 } } });
  const b = await ws.room({ memberIds: ['codex-me', 'glm'] });
  const result = await ws.send(a, { text: '@claude-me 执行' });
  assert.equal(result.status, 202);
  const { seq } = await result.json();
  let changeB;
  try {
    const ctx = await Promise.race([entered.promise, delay(5000, undefined, { ref: false }).then(() => {
      throw new Error('Write fixture timed out');
    })]);
    assert.equal(ctx.mode, 'write');
    assert.equal(await git(ws.root, 'status', '--porcelain'), '');
    const response = await ws.send(b, { text: '@glm 并发写入', mode: 'write' });
    assert.equal(response.status, 202);
    await ws.waitFor(b, (await response.json()).seq, 'glm');
    [changeB] = (await ws.detail(b)).changes;
    assert.equal(changeB.status, 'awaiting');
    assert.notEqual((await ws.record(changeB.changeId)).worktreePath, ctx.worktreePath);
    const release = createProjectLocks().acquire(pathKey(ws.root));
    try {
      await expectCode(await ws.decide(b, changeB.changeId, 'apply'), 409, 'PROJECT_LOCKED');
      await expectCode(await ws.revert(b, changeB.changeId), 409, 'PROJECT_LOCKED');
      assert.equal(await readFile(join(ws.root, 'edit.txt'), 'utf8'), 'original\n');
    } finally { release(); }
  } finally { unblock.resolve(); }
  await ws.waitFor(a, seq);
  const change = (await ws.detail(a)).changes[0];
  assert.equal(change.status, 'awaiting');
  assert.equal((await ws.decide(a, change.changeId, 'discard')).status, 200);
  assert.equal((await ws.decide(b, changeB.changeId, 'apply')).status, 200);
  assert.equal(await readFile(join(ws.root, 'edit.txt'), 'utf8'), 'changed\nsecond\n');
});

test('自动批准模式同时点名多人时分别使用隔离工作树', async t => {
  const ws = await setup(t);
  const room = await ws.room({ memberIds: [...members, 'glm'] });
  const response = await ws.send(room, { text: '@claude-me @glm 一起写', mode: 'write' });
  assert.equal(response.status, 202);
  const { seq, routed } = await response.json();
  assert.deepEqual(routed, ['claude-me', 'glm']);
  await ws.waitFor(room, seq, 'claude-me');
  await ws.waitFor(room, seq, 'glm');
  const { changes } = await ws.detail(room);
  assert.equal(changes.length, 2);
  assert.notEqual(changes[0].changeId, changes[1].changeId);
  assert.equal(await readFile(join(ws.root, 'edit.txt'), 'utf8'), 'original\n');
});

test('空改动只写系统消息，清理工作树且无持久化变更', async t => {
  const ws = await setup(t, { respond: async () => {} });
  const room = await ws.room();
  assert.equal(await ws.draft(room), undefined);
  assert.ok((await ws.detail(room)).messages.some(message => message.text === '本次写入未产生文件改动'));
  assert.deepEqual(await readdir(join(ws.control, 'changes')), []);
  assert.deepEqual(await readdir(join(ws.worktreeRoot, 'agent-dialogue')), []);
});

test('预览按 512 KiB 截断，应用仍使用完整文本和二进制补丁', async t => {
  const content = 'text line\n'.repeat(230_000);
  const binary = Buffer.from([0, 255, 65, 128, 10]);
  const ws = await setup(t, { respond: async ctx => {
    await writeFile(join(ctx.project, 'large.txt'), content);
    await writeFile(join(ctx.project, 'data.bin'), binary);
  } });
  const room = await ws.room();
  const change = await ws.draft(room);
  assert.equal(change.status, 'awaiting');
  assert.equal(change.truncated, true);
  const preview = await (await ws.diff(room, change.changeId)).json();
  assert.equal(preview.truncated, true);
  assert.equal(Buffer.byteLength(preview.diff), 512 * 1024);
  const response = await ws.decide(room, change.changeId, 'apply');
  assert.equal(response.status, 200);
  assert.equal(await readFile(join(ws.root, 'large.txt'), 'utf8'), content);
  assert.deepEqual(await readFile(join(ws.root, 'data.bin')), binary);
});

test('Claude 写模式将工作树传给包装器，声明路径边界且不续接聊天会话', async t => {
  const temp = await temporaryData();
  t.after(temp.remove);
  const worktreePath = join(temp.directory, 'isolated tree');
  await mkdir(worktreePath);
  const adapter = claudeMe({ fixture(args) {
    assert.deepEqual(args.slice(0, 3), ['-Dir', worktreePath, '-f']);
    assert.ok(!args.includes('-Resume'));
    const prompt = readFileSync(args[3], 'utf8');
    assert.ok(prompt.includes(`仅允许修改 ${worktreePath} 目录内的文件`));
    assert.match(prompt, /禁止 git commit\/git push，禁止访问 worktree 之外的路径/);
    return { command: process.execPath, args: ['-e', 'console.log("fixture\\n[claude-me 会话 ID: 11223344-5566-7788-99aa-bbccddeeff00]")'] };
  } });
  const events = await Array.fromAsync(adapter.dispatch({
    project: temp.directory, worktreePath, mode: 'write', prompt: '写模式测试',
    session: { nativeSessionId: '00112233-4455-6677-8899-aabbccddeeff' },
  }));
  assert.deepEqual(events.map(event => [event.type, event.text]), [['message', 'fixture']]);
});

test('超过 50 MiB 或 200 个文件保留现场，不允许直接合入', async t => {
  const ws = await setup(t, { respond: async ctx => {
    if (ctx.text.includes('文件数')) {
      await Promise.all(Array.from({ length: 201 }, (_, i) => writeFile(join(ctx.project, `file-${i}.txt`), 'x\n')));
      return;
    }
    const size = ctx.text.includes('缓冲区') ? 65 : 51;
    await writeFile(join(ctx.project, 'large.txt'), 'x'.repeat(size * 1024 * 1024));
  } });
  const room = await ws.room();
  const trees = [];
  for (const [text, reason] of [['补丁大小', /51\.00.*50 MiB/], ['文件数', /201.*200/], ['缓冲区', /64 MiB/]]) {
    const change = await ws.draft(room, { ...writeRequest, text: `@claude-me ${text}` });
    assert.equal(change.status, 'too_large');
    assert.equal(change.truncated, true);
    assert.match(change.limitReason, reason);
    const tree = (await ws.record(change.changeId)).worktreePath;
    trees.push(tree);
    assert.ok((await stat(join(tree, text === '文件数' ? 'file-200.txt' : 'large.txt'))).isFile());
    await expectCode(await ws.decide(room, change.changeId, 'apply'), 409, 'CHANGE_NOT_AWAITING');
    await assert.rejects(stat(join(ws.control, 'changes', `${change.changeId}.patch`)), { code: 'ENOENT' });
  }
  await ws.restart();
  assert.equal((await ws.detail(room)).changes.filter(c => c.status === 'too_large').length, 3);
  for (const tree of trees) assert.ok((await stat(tree)).isDirectory());
  assert.equal((await ws.remove(room)).status, 200);
  for (const tree of trees) await assert.rejects(stat(tree), { code: 'ENOENT' });
  assert.equal(await git(ws.root, 'status', '--porcelain'), '');
});

test('重启加载缺失工作树时降级为 stale，删除房间清理残留文件', async t => {
  const ws = await setup(t);
  const room = await ws.room();
  const { changeId } = await ws.draft(room);
  const live = await ws.draft(room);
  const { worktreePath } = await ws.record(changeId);
  const livePath = (await ws.record(live.changeId)).worktreePath;
  await rm(worktreePath, { recursive: true });
  await ws.restart();
  assert.equal((await ws.detail(room)).changes.find(change => change.changeId === changeId).status, 'stale');
  assert.equal((await ws.record(changeId)).status, 'stale');
  await expectCode(await ws.decide(room, changeId, 'apply'), 409, 'CHANGE_STALE');
  assert.equal((await ws.remove(room)).status, 200);
  assert.deepEqual(await readdir(join(ws.control, 'changes')), []);
  await assert.rejects(stat(livePath), { code: 'ENOENT' });
  assert.equal((await git(ws.root, 'worktree', 'list', '--porcelain')).match(/^worktree /gm).length, 1);
});

test('工作树创建和补丁生成失败均结束成员回合，冷启动找回未保存的改动', async t => {
  const ws = await setup(t, { respond: async ctx => {
    await edit(ctx);
    await rename(join(ws.root, '.git'), join(ws.root, 'git-hidden'));
  } });
  const room = await ws.room();
  const worktreesMetadata = join(ws.root, '.git', 'worktrees');
  await writeFile(worktreesMetadata, 'block git worktree add');
  const rejected = await ws.send(room);
  assert.equal(rejected.status, 202);
  const addFailure = await ws.waitFor(room, (await rejected.json()).seq, writer, 'error');
  assert.equal(addFailure.code, 'WORKTREE_ERROR');
  await rm(worktreesMetadata);

  const accepted = await ws.send(room);
  assert.equal(accepted.status, 202);
  const finalizeFailure = await ws.waitFor(room, (await accepted.json()).seq, writer, 'error');
  assert.equal(finalizeFailure.code, 'ADAPTER_ERROR');
  await rename(join(ws.root, 'git-hidden'), join(ws.root, '.git'));
  const [file] = await readdir(join(ws.control, 'changes'));
  const changeId = file.slice(0, -5);
  const preparing = await ws.record(changeId);
  assert.equal(preparing.status, 'preparing');
  assert.ok((await stat(preparing.worktreePath)).isDirectory());
  await ws.restart();
  assert.equal((await ws.detail(room)).changes.find(item => item.changeId === changeId).status, 'awaiting');
  const recovered = await ws.record(changeId);
  assert.equal(recovered.cleanupPending, undefined);
  assert.match((await (await ws.diff(room, changeId)).json()).diff, /M2-private-patch-body/);
  assert.equal(await git(ws.root, 'status', '--porcelain'), '');
  assert.equal((await ws.decide(room, changeId, 'discard')).status, 200);
  await assert.rejects(stat(preparing.worktreePath), { code: 'ENOENT' });
  assert.equal((await git(ws.root, 'worktree', 'list', '--porcelain')).match(/^worktree /gm).length, 1);
});

test('后续接力在另一房间写回合期间可完成独立变更', async t => {
  const entered = Promise.withResolvers();
  const unblock = Promise.withResolvers();
  let blockingRoom;
  const ws = await setup(t, {
    chairReply: () => '@claude-me 执行这次修改',
    respond: async ctx => {
      if (ctx.roomId === blockingRoom) {
        entered.resolve(ctx.worktreePath);
        await unblock.promise;
      }
      await edit(ctx);
    },
  });
  const a = await ws.room();
  blockingRoom = a.id;
  const b = await ws.room({ autoStart: true, roster: { [writer]: { tier: 2 } } });
  const first = await ws.send(a);
  assert.equal(first.status, 202);
  const { seq: firstSeq } = await first.json();
  try {
    const firstWorktree = await Promise.race([entered.promise, delay(5000, undefined, { ref: false }).then(() => {
      throw new Error('Write fixture timed out');
    })]);
    const relay = await ws.send(b, { text: '请安排修改' });
    assert.equal(relay.status, 202);
    await ws.waitFor(b, (await relay.json()).seq);
    const [change] = (await ws.detail(b)).changes;
    assert.equal(change.status, 'awaiting');
    assert.notEqual((await ws.record(change.changeId)).worktreePath, firstWorktree);
  } finally { unblock.resolve(); }
  await ws.waitFor(a, firstSeq);
  assert.equal((await ws.detail(a)).changes[0].status, 'awaiting');
});

for (const nonGit of [false, true]) {
  test(`中断保留改动并跳过自动审核，重启后仍可人工应用 nonGit=${nonGit}`, async t => {
    const ws = await setup(t, { nonGit, respond: async ctx => { await edit(ctx); throw new Error('interrupted'); } });
    const room = await ws.room({ autoReview: true });
    const result = await ws.waitFor(room, (await (await ws.send(room)).json()).seq, writer, 'error');
    assert.equal(result.code, 'ADAPTER_ERROR');
    const [draft] = (await ws.detail(room)).changes;
    assert.equal(draft.status, 'awaiting');
    assert.equal(draft.review, undefined);
    assert.equal(await readFile(join(ws.root, 'edit.txt'), 'utf8'), 'original\n');
    await ws.restart();
    assert.match((await (await ws.diff(room, draft.changeId)).json()).diff, /M2-private-patch-body/);
    assert.equal((await ws.decide(room, draft.changeId, 'apply')).status, 200);
    assert.equal(await readFile(join(ws.root, '新增 note.txt'), 'utf8'), draftMarker + '\n');
  });
}

test('空写入中断不留下补丁或工作树', async t => {
  const ws = await setup(t, { respond: async () => { throw new Error('interrupted'); } });
  const room = await ws.room();
  await ws.waitFor(room, (await (await ws.send(room)).json()).seq, writer, 'error');
  assert.deepEqual((await ws.detail(room)).changes, []);
  assert.equal((await git(ws.root, 'worktree', 'list', '--porcelain')).match(/^worktree /gm).length, 1);
});

for (const code of ['TIMEOUT', 'CANCELLED']) {
  test(`${code} 保留原回合状态与人工审批补丁`, async t => {
    const ws = await setup(t, { interruptCode: code });
    const room = await ws.room({ autoReview: true });
    const { seq } = await (await ws.send(room)).json();
    const result = await ws.waitFor(room, seq, writer, code === 'CANCELLED' ? 'idle' : 'error');
    assert.equal(result.code, code);
    const [draft] = (await ws.detail(room)).changes;
    assert.equal(draft.status, 'awaiting');
    assert.match((await (await ws.diff(room, draft.changeId)).json()).diff, /M2-private-patch-body/);
    assert.equal(await git(ws.root, 'status', '--porcelain'), '');
    assert.equal((await ws.decide(room, draft.changeId, 'discard')).status, 200);
  });
}

test('仅写入 .gitignore 忽略文件时保留工作树，重启不丢，禁止合入且可丢弃', async t => {
  const ws = await setup(t, { respond: async ctx => {
    await mkdir(join(ctx.project, 'scratch'), { recursive: true });
    if (ctx.text.includes('空目录')) return;
    await writeFile(join(ctx.project, 'scratch', 'clip.mp4'), 'video-bytes');
    if (ctx.text.includes('中断')) throw new Error('interrupted');
  } });
  await writeFile(join(ws.root, '.gitignore'), 'scratch/\n');
  await git(ws.root, 'add', '.gitignore');
  await git(ws.root, 'commit', '-m', 'ignore scratch');
  const room = await ws.room({ autoReview: true });

  // Empty ignored directory is still cleaned up.
  assert.equal(await ws.draft(room, { ...writeRequest, text: '@claude-me 空目录' }), undefined);
  assert.deepEqual(await readdir(join(ws.worktreeRoot, 'agent-dialogue')), []);

  // Non-empty ignored file is preserved as ignored_only without patch or auto-review.
  const change = await ws.draft(room, { ...writeRequest, text: '@claude-me 下载视频' });
  assert.equal(change.status, 'ignored_only');
  assert.deepEqual(change.ignoredPaths, ['scratch/']);
  assert.equal(change.review, undefined);
  const tree = (await ws.record(change.changeId)).worktreePath;
  assert.equal(await readFile(join(tree, 'scratch', 'clip.mp4'), 'utf8'), 'video-bytes');
  await assert.rejects(stat(join(ws.control, 'changes', `${change.changeId}.patch`)), { code: 'ENOENT' });
  await expectCode(await ws.decide(room, change.changeId, 'apply'), 409, 'CHANGE_NOT_AWAITING');

  // Survives restart and can be discarded cleanly.
  await ws.restart();
  assert.equal((await ws.detail(room)).changes.find(c => c.changeId === change.changeId)?.status, 'ignored_only');
  assert.equal(await readFile(join(tree, 'scratch', 'clip.mp4'), 'utf8'), 'video-bytes');
  assert.equal((await ws.decide(room, change.changeId, 'discard')).status, 200);
  await assert.rejects(stat(tree), { code: 'ENOENT' });

  // Interrupted turn with only ignored files is also preserved, and removed with room.
  const { seq } = await (await ws.send(room, { ...writeRequest, text: '@claude-me 中断' })).json();
  await ws.waitFor(room, seq, writer, 'error');
  const kept = (await ws.detail(room)).changes.find(c => c.status === 'ignored_only');
  assert.ok(kept);
  const keptTree = (await ws.record(kept.changeId)).worktreePath;
  assert.equal(await readFile(join(keptTree, 'scratch', 'clip.mp4'), 'utf8'), 'video-bytes');
  assert.equal((await ws.remove(room)).status, 200);
  await assert.rejects(stat(keptTree), { code: 'ENOENT' });
});
