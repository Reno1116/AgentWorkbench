import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { appendFile, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { fixtureAdapter } from '../lib/control/adapters/fixture.mjs';
import { createChanges, repoLockKey } from '../lib/control/changes.mjs';
import { createProjectLocks } from '../lib/control/locks.mjs';
import { createControlStore } from '../lib/control/store.mjs';
import { defaultFixtures, readStream, startFixture, temporaryData } from '../tools/control-smoke.mjs';

const exec = promisify(execFile);
const git = async (cwd, ...args) => (await exec('git', args, { cwd, shell: false, windowsHide: true, timeout: 30_000 })).stdout.trimEnd();
const original = Buffer.from('original\n' + 'context\n'.repeat(12));
const changed = 'changed\n' + 'context\n'.repeat(12);
const verifyInWorktree = {
  command: process.execPath,
  args: ['-e', "require('node:fs').writeFileSync('verify-ran', 'unexpected')"],
};

async function setup(t, { beforeReview, edit = root => writeFile(join(root, 'edit.txt'), changed) } = {}) {
  const temp = await temporaryData();
  let wire;
  t.after(async () => { await wire?.close(); await temp.remove(); });
  const root = join(temp.directory, 'repo');
  const control = join(temp.directory, 'control');
  const worktreeRoot = join(temp.directory, 'worktrees');
  await mkdir(root);
  await mkdir(control);
  await writeFile(join(control, 'projects.json'), JSON.stringify({ schema: 1, projects: [
    { id: 'agent-dialogue', label: 'S2 fixture', root, verify: verifyInWorktree },
  ] }));
  await writeFile(join(root, 'edit.txt'), original);
  await writeFile(join(root, 'package.json'), '{}\n');
  await git(root, 'init', '-b', 'main');
  await git(root, 'config', 'core.autocrlf', 'false');
  await git(root, 'config', 'core.filemode', 'false');
  await git(root, 'config', 'user.name', 'S2 Fixture');
  await git(root, 'config', 'user.email', 's2@example.invalid');
  await git(root, 'add', '.');
  const tree = await git(root, 'write-tree');
  const commit = await git(root, '-c', 'commit.gpgsign=false', 'commit-tree', tree, '-m', 'Fixture baseline');
  await git(root, 'update-ref', 'refs/heads/main', commit);
  const fixtures = defaultFixtures();
  fixtures.set('claude-me', fixtureAdapter('claude-me', { respond: async ctx => {
    assert.equal(ctx.project, ctx.worktreePath);
    await edit(ctx.project, root);
    return '本轮写入完成';
  } }));
  fixtures.set('codex-me', fixtureAdapter('codex-me', {
    respond: async () => {
      await beforeReview?.();
      return '{"verdict":"pass","blockers":[]}';
    },
  }));
  let token;
  async function restart() {
    await wire?.close();
    wire = await startFixture(temp.directory, { fixtures, options: { worktreeRoot } });
    ({ token } = await wire.bootstrap());
  }
  await restart();
  const roomPath = room => `/rooms/${room.id}`;
  const detail = async room => (await wire.request('/api/control' + roomPath(room))).json();
  const changePath = (room, change, action) => `${roomPath(room)}/changes/${change.changeId}/${action}`;
  return {
    patchRoom: (room, body) => wire.write(roomPath(room), token, body, { method: 'PATCH' }),
    root, control, detail, restart, worktreeRoot, initial: commit, data: temp.directory,
    room: switches => wire.create(token, { memberIds: ['codex-me', 'claude-me'], allowMemberWrite: true, autoMerge: true, autoReview: false, ...switches }),
    async draft(room, until = ({ event, data }) => event === 'status' && data.memberId === 'claude-me' && ['idle', 'error'].includes(data.status)) {
      const response = await wire.write(`${roomPath(room)}/messages`, token, { text: '@claude-me 验证小改动', mode: 'write' });
      assert.equal(response.status, 202);
      const { seq } = await response.json();
      const stream = await readStream(wire.base, `/api/control${roomPath(room)}/events?after=${seq}`, { timeoutMs: 30_000 });
      try {
        const frame = await stream.until(until);
        assert.notEqual(frame.data.status, 'error', JSON.stringify(frame.data));
      } finally { stream.close(); }
      return (await detail(room)).changes.at(-1);
    },
    revert: (room, change, auth = token) => wire.write(changePath(room, change, 'revert'), auth, {}),
    apply: (room, change) => wire.write(changePath(room, change, 'decide'), token, { decision: 'apply' }),
    recordPath: change => join(control, 'changes', `${change.changeId}.json`),
    patchPath: change => join(control, 'changes', `${change.changeId}.patch`),
  };
}

const addFile = (path, data = 'new\n') => async root => {
  const parts = path.split('/');
  if (parts.length > 1) await mkdir(join(root, ...parts.slice(0, -1)), { recursive: true });
  await writeFile(join(root, path), data);
};

for (const [name, edit] of [
  ['仅改一行', root => writeFile(join(root, 'edit.txt'), changed)],
  ['两个文件', async root => { await addFile('a.txt')(root); await addFile('b.txt')(root); }],
  ['新增中文路径', addFile('notes/中文 note.txt')],
  ['二进制', addFile('data.bin', Buffer.from([0, 255, 42]))],
  ['删除', root => rm(join(root, 'edit.txt'))],
  ['补丁预览截断', addFile('huge.txt', 'x'.repeat(550_000) + '\n')],
]) {
  test(`${name}在自动审核关闭时仍等待人工确认`, async t => {
    const ws = await setup(t, { edit });
    const room = await ws.room();
    const change = await ws.draft(room);
    assert.equal(change.status, 'awaiting');
    assert.equal(change.requiresHumanMerge, true);
    assert.equal(change.auto, undefined);
    assert.equal(change.verify, undefined);
    assert.equal(change.autoMergeReason, undefined);
    if (name === '二进制') assert.equal(change.files[0].binary, true);
    if (name === '补丁预览截断') assert.equal(change.truncated, true);
    assert.deepEqual(await readFile(join(ws.root, 'edit.txt')), original);
    assert.equal(await git(ws.root, 'status', '--porcelain'), '');
    const record = JSON.parse(await readFile(ws.recordPath(change), 'utf8'));
    await assert.rejects(stat(join(record.worktreePath, 'verify-ran')), { code: 'ENOENT' });
    assert.equal((await ws.apply(room, change)).status, 200);
    assert.equal((await ws.detail(room)).changes[0].status, 'applied');
  });
}

const approved = status => ({ event, data }) => event === 'change' && data.status === status && data.review?.verdict === 'pass';

test('审核通过后自动落地，保留无关改动和 HEAD，并可完整回退多文件原字节', async t => {
  const ws = await setup(t, { edit: async root => {
    await writeFile(join(root, 'edit.txt'), changed);
    await rm(join(root, 'package.json'));
    await addFile('notes/中文 note.txt', Buffer.from([0, 255, 42]))(root);
  } });
  const room = await ws.room({ autoReview: true });
  await writeFile(join(ws.root, 'unrelated.txt'), 'keep this');
  await git(ws.root, 'add', '--', 'unrelated.txt');
  const change = await ws.draft(room, approved('applied'));
  assert.equal(change.auto, true);
  assert.equal(change.requiresHumanMerge, false);
  assert.match(change.suggestedCommit, /^feat: 验证小改动（3 个文件）$/);
  assert.ok(change.suggestedCommit.length <= 72);
  assert.equal(change.verify, undefined);
  const record = JSON.parse(await readFile(ws.recordPath(change), 'utf8'));
  await assert.rejects(stat(record.worktreePath), { code: 'ENOENT' });
  assert.equal(await readFile(join(ws.root, 'edit.txt'), 'utf8'), changed);
  await assert.rejects(stat(join(ws.root, 'package.json')), { code: 'ENOENT' });
  assert.deepEqual(await readFile(join(ws.root, 'notes/中文 note.txt')), Buffer.from([0, 255, 42]));
  assert.equal(await git(ws.root, 'rev-parse', 'HEAD'), ws.initial);
  assert.equal(await git(ws.root, 'diff', '--cached', '--name-only'), 'unrelated.txt');
  const { messages } = await ws.detail(room);
  assert.ok(messages.some(({ text }) => text.includes('变更已自动落地到主工作区')
    && text.includes(`建议本地提交信息：${change.suggestedCommit}`) && text.includes('未自动提交或推送')));
  await ws.restart();
  assert.equal((await ws.revert(room, change)).status, 200);
  assert.deepEqual(await readFile(join(ws.root, 'edit.txt')), original);
  assert.equal(await readFile(join(ws.root, 'package.json'), 'utf8'), '{}\n');
  await assert.rejects(stat(join(ws.root, 'notes/中文 note.txt')), { code: 'ENOENT' });
  assert.equal(await readFile(join(ws.root, 'unrelated.txt'), 'utf8'), 'keep this');
  assert.equal(await git(ws.root, 'status', '--porcelain'), 'A  unrelated.txt');
});

for (const { name, path = 'edit.txt', edit, staged, headMoved } of [
  { name: '未暂存修改' },
  { name: '已暂存修改', staged: true },
  { name: '未跟踪同名新文件', path: 'new.txt', edit: addFile('new.txt') },
  { name: '未跟踪的父路径', path: 'notes', edit: addFile('notes/new.txt') },
  { name: 'HEAD 改动导致补丁校验失败', headMoved: true },
]) {
  test(`${name}时自动落地保留主工作区和候选变更`, async t => {
    const keep = Buffer.from('保留本地文件\n');
    const ws = await setup(t, { edit: async (worktree, root) => {
      await (edit ?? (root => writeFile(join(root, 'edit.txt'), changed)))(worktree);
      await writeFile(join(root, path), keep);
      if (staged || headMoved) await git(root, 'add', '--', path);
      if (headMoved) {
        const tree = await git(root, 'write-tree');
        const next = await git(root, 'commit-tree', tree, '-p', await git(root, 'rev-parse', 'HEAD'), '-m', 'Independent fixture');
        await git(root, 'update-ref', 'HEAD', next);
      }
    } });
    const room = await ws.room({ autoReview: true });
    const change = await ws.draft(room, approved('needs_human'));
    assert.equal(change.requiresHumanMerge, true);
    assert.equal(change.auto, undefined);
    assert.equal(change.conflict.code, 'CHANGE_CONFLICT');
    assert.match(change.conflict.reason, headMoved ? /补丁校验/ : /已有本地改动/);
    assert.deepEqual(change.conflict.files, [path]);
    assert.ok(change.conflict.options.length >= 3);
    assert.deepEqual(await readFile(join(ws.root, path)), keep);
    assert.equal(await git(ws.root, 'status', '--porcelain'), headMoved ? ''
      : `${staged ? 'M ' : path === 'edit.txt' ? ' M' : '??'} ${path}`);
    const record = JSON.parse(await readFile(ws.recordPath(change), 'utf8'));
    assert.ok((await stat(record.worktreePath)).isDirectory());
    assert.ok((await stat(ws.patchPath(change))).size > 0);
    const { messages } = await ws.detail(room);
    assert.ok(messages.some(({ text }) => text.includes('冲突文件') && text.includes(path)
      && change.conflict.options.every(option => text.includes(option))));
  });
}

test('审核过程中撤销写权限，审核通过仍保留候选，主目录不变', async t => {
  const ws = await setup(t, { beforeReview: async () => {
    assert.equal((await ws.patchRoom(room, { allowMemberWrite: false })).status, 200);
  } });
  const room = await ws.room({ autoReview: true, autoMerge: true });
  const change = await ws.draft(room, approved('awaiting'));
  assert.equal(change.review.verdict, 'pass');
  assert.equal(change.requiresHumanMerge, true);
  assert.deepEqual(await readFile(join(ws.root, 'edit.txt')), original);
});

test('自动合入关闭时审核通过仍待人工确认', async t => {
  const ws = await setup(t);
  const room = await ws.room({ autoReview: true, autoMerge: false });
  const change = await ws.draft(room, approved('awaiting'));
  assert.equal(change.review.verdict, 'pass');
  assert.equal(change.requiresHumanMerge, true);
  assert.equal(change.verify, undefined);
  assert.deepEqual(await readFile(join(ws.root, 'edit.txt')), original);
});

test('同仓两个房间并发应用时，目录别名共享锁且败方保留候选', async t => {
  const ws = await setup(t);
  const firstRoom = await ws.room();
  const secondRoom = await ws.room();
  const first = await ws.draft(firstRoom);
  const second = await ws.draft(secondRoom);
  const alias = join(ws.data, 'alias');
  await symlink(ws.root, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(repoLockKey(alias), repoLockKey(ws.root));
  const store = createControlStore(ws.data, Date.now);
  const changes = createChanges({ store, worktreeRoot: ws.worktreeRoot });
  const locks = createProjectLocks({ dataRoot: ws.data });
  for (const [room, change, projectRoot] of [[firstRoom, first, ws.root], [secondRoom, second, alias]]) {
    store.state(room.id);
    store.update({ ...store.room(room.id), autoReview: true });
    changes.publish({ ...store.change(change.changeId), projectRoot, status: 'reviewing',
      review: { round: 0, verdict: 'pass', blockers: [] } });
  }
  const autoApply = (room, change) => changes.autoApply({ roomId: room.id, changeId: change.changeId, locks, summary: '测试并发' });
  const [applied, blocked] = await Promise.all([autoApply(firstRoom, first), autoApply(secondRoom, second)]);
  assert.equal(applied.status, 'applied');
  assert.equal(blocked.status, 'needs_human');
  assert.equal(blocked.conflict.code, 'PROJECT_LOCKED');
  assert.deepEqual(blocked.conflict.files, []);
  assert.match(blocked.conflict.options[0], /锁释放.*重试/);
  assert.equal(await readFile(join(ws.root, 'edit.txt'), 'utf8'), changed);
  assert.ok((await stat(store.change(second.changeId).worktreePath)).isDirectory());
  assert.ok((await stat(ws.patchPath(second))).size > 0);
  assert.ok(store.state(secondRoom.id).messages.some(({ text }) => text.includes('同仓锁冲突')));
});

test('新自动合入回退会拒绝第二个文件的后续编辑和暂存', async t => {
  const ws = await setup(t, { edit: async root => {
    await addFile('a.txt')(root);
    await addFile('b.txt')(root);
  } });
  const room = await ws.room({ autoReview: true });
  const change = await ws.draft(room, approved('applied'));
  const second = join(ws.root, 'b.txt');
  await appendFile(second, 'human edit\n');
  assert.equal((await (await ws.revert(room, change)).json()).code, 'REVERT_CONFLICT');
  assert.equal(await readFile(second, 'utf8'), 'new\nhuman edit\n');
  await writeFile(second, 'new\n');
  await git(ws.root, 'add', '--', 'b.txt');
  assert.equal((await (await ws.revert(room, change)).json()).code, 'REVERT_CONFLICT');
  assert.equal(await git(ws.root, 'diff', '--cached', '--name-only'), 'b.txt');
  assert.equal(await readFile(join(ws.root, 'a.txt'), 'utf8'), 'new\n');
});

async function seedLegacyApplied(ws, room) {
  const change = await ws.draft(room);
  assert.equal((await ws.apply(room, change)).status, 200);
  const path = ws.recordPath(change);
  const record = JSON.parse(await readFile(path, 'utf8'));
  const target = join(ws.root, 'edit.txt');
  const fingerprint = `${(await stat(target)).mode}:${createHash('sha256').update(await readFile(target)).digest('hex')}`;
  await writeFile(path, JSON.stringify({ ...record, auto: true, appliedFingerprint: fingerprint }));
  return change;
}

test('遗留自动合入记录仍可人工回退原始字节', async t => {
  const ws = await setup(t);
  const room = await ws.room();
  const change = await seedLegacyApplied(ws, room);
  assert.equal((await ws.revert(room, change, 'invalid')).status, 403);
  await ws.restart();
  assert.equal((await ws.revert(room, change)).status, 200);
  assert.deepEqual(await readFile(join(ws.root, 'edit.txt')), original);
  assert.equal((await ws.detail(room)).changes[0].status, 'reverted');
  assert.equal((await ws.revert(room, change)).status, 409);
});

for (const [name, alter] of [
  ['补丁篡改', async (ws, change) => appendFile(ws.patchPath(change), '\n')],
  ['同文件后续编辑', async ws => appendFile(join(ws.root, 'edit.txt'), 'human edit outside patch\n')],
  ['已暂存目标', async ws => git(ws.root, 'add', '--', 'edit.txt')],
]) {
  test(`遗留自动变更遇到${name}时拒绝回退`, async t => {
    const ws = await setup(t);
    const room = await ws.room();
    const change = await seedLegacyApplied(ws, room);
    await alter(ws, change);
    const target = join(ws.root, 'edit.txt');
    const bytes = await readFile(target);
    const staged = await git(ws.root, 'rev-parse', ':edit.txt');
    const response = await ws.revert(room, change);
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, 'REVERT_CONFLICT');
    assert.deepEqual(await readFile(target), bytes);
    assert.equal(await git(ws.root, 'rev-parse', ':edit.txt'), staged);
  });
}

test('人工合入记录拒绝旧自动变更回退入口', async t => {
  const ws = await setup(t);
  const room = await ws.room();
  const change = await ws.draft(room);
  assert.equal((await ws.apply(room, change)).status, 200);
  const rejected = await ws.revert(room, change);
  assert.equal(rejected.status, 409);
  assert.equal((await rejected.json()).code, 'CHANGE_NOT_REVERTIBLE');
});

test('重启将遗留 verifying 变更恢复为 awaiting', async t => {
  const ws = await setup(t);
  const room = await ws.room({ autoMerge: false });
  const change = await ws.draft(room);
  const path = ws.recordPath(change);
  const record = JSON.parse(await readFile(path, 'utf8'));
  await writeFile(path, JSON.stringify({ ...record, status: 'verifying' }));
  await ws.restart();
  const recovered = (await ws.detail(room)).changes[0];
  assert.equal(recovered.status, 'awaiting');
  assert.match(recovered.autoMergeReason, /重启/);
  assert.equal(JSON.parse(await readFile(path, 'utf8')).status, 'awaiting');
});
