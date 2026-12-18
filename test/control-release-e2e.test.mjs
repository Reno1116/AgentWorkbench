import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createRoomService } from '../lib/control/rooms.mjs';
import { releaseKey } from '../lib/control/release-snapshot.mjs';
import { createControlStore } from '../lib/control/store.mjs';
import { temporaryData } from '../tools/control-smoke.mjs';

test('房间跨轮发布仅提交已合入的内容，拒绝推送后保留主目录且不重复生成候选', async t => {
  const temp = await temporaryData();
  t.after(temp.remove);
  const project = join(temp.directory, 'repo');
  const worktreeRoot = join(temp.directory, 'worktrees');
  await mkdir(project);
  const git = async (...args) => (await promisify(execFile)('git', args, { cwd: project })).stdout.trim();
  await git('init', '-b', 'main');
  await git('config', 'user.name', 'Release Fixture');
  await git('config', 'user.email', 'fixture@example.invalid');
  await git('config', 'core.autocrlf', 'false');
  await git('config', 'protocol.https.allow', 'never');
  await git('remote', 'add', 'origin', 'https://github.com/example/fixture.git');
  await writeFile(join(project, 'roles.txt'), 'before\n');
  await git('add', 'roles.txt');
  await git('commit', '-m', 'baseline');
  const head = await git('rev-parse', 'HEAD');
  const store = createControlStore(temp.directory, Date.now);
  const id = 'codex-me';
  let calls = 0;
  const members = new Map([[id, {
    supportedEfforts: [], supportedModels: [],
    publicMember: { id, label: id, available: true, writeCapable: true },
    adapter: { async *dispatch(ctx) {
      calls++;
      await writeFile(join(ctx.project, 'roles.txt'), 'approved\n');
      yield { type: 'message', text: '已完成' };
    } },
  }]]);
  members.set('claude-me', { ...members.get(id), publicMember: { id: 'claude-me', label: 'Claude', available: true } });
  let now = Date.now();
  const service = createRoomService({ store, registry: { catalog: () => members, members: async () => members },
    getGates: () => ({}), repositoryRoot: project, worktreeRoot, now: () => now, relayDelayMs: 0 });
  const room = service.create({ title: '成员角色', project: 'agent-dialogue', memberIds: [...members.keys()], chair: 'claude-me',
    roster: { [id]: { tier: 1 }, 'claude-me': { tier: 1, alwaysReply: true } }, onlyChairReads: false, discussion: false,
    approvalTier: 'full', allowMemberWrite: true, autoReview: false, autoMerge: false }, members);
  async function waitFor(predicate) {
    for (let i = 0; i < 750; i++) {
      if (predicate()) return;
      await delay(20);
    }
    assert.fail(JSON.stringify(store.state(room.id).events.slice(-5)));
  }
  await service.send(room.id, { text: '@codex-me 创建 PR 并合并', mode: 'chat' }, members);
  await waitFor(() => !service.isBusy());
  const { messages, events } = store.state(room.id);
  const replies = messages.filter(m => m.role === 'system' && m.kind === 'status' && m.text.includes('发布失败'));
  assert.equal(replies.length, 1);
  assert.match(replies[0].text, /没有已合入.*查看改动/);
  assert.equal(replies[0].replyTo, 'm_' + events.find(e => e.role === 'user').seq);
  assert.ok(events.some(e => e.type === 'error' && e.code === 'RELEASE_CONFLICT'));
  assert.ok(events.some(e => e.type === 'status' && e.status === 'error' && e.code === 'RELEASE_CONFLICT'));
  assert.deepEqual(await readdir(join(worktreeRoot, 'agent-dialogue')), []);
  assert.equal(service.listApprovals(room.id).length, 0);
  assert.equal(calls, 0);
  now += 2500;
  store.update({ ...store.room(room.id), approvalTier: 'auto' });
  await service.send(room.id, { text: '@codex-me 修改角色', mode: 'chat' }, members);
  await waitFor(() => !service.isBusy());
  store.update({ ...store.room(room.id), approvalTier: 'full' });
  const [change] = store.roomChanges(room.id);
  await service.decideChange(room.id, change.changeId, 'apply');
  assert.equal(await git('rev-parse', 'HEAD'), head);
  await writeFile(join(project, 'other.txt'), 'unrelated');
  await git('add', 'other.txt');
  const before = await git('status', '--porcelain');
  now += 2500;
  await service.send(room.id, { text: '@codex-me 没问题了 可以创建pr 推送到main', mode: 'chat' }, members);
  await waitFor(() => service.listApprovals(room.id).length || !service.isBusy());
  const [approval] = service.listApprovals(room.id);
  assert.ok(approval, JSON.stringify(store.state(room.id).events.slice(-5)));
  assert.match(approval.tool.command, /push/i);
  assert.equal(approval.scope, 'once');
  assert.throws(() => service.resolveApproval(room.id, approval.id, { decision: 'allow_session' }));
  service.resolveApproval(room.id, approval.id, { decision: 'deny' });
  await waitFor(() => !service.isBusy());
  assert.equal(calls, 1);
  assert.equal(service.listApprovals(room.id).length, 0);
  assert.equal(await git('status', '--porcelain'), before);
  assert.equal(await git('rev-parse', 'HEAD'), head);
  assert.equal(await git('branch', '--show-current'), 'main');
  assert.equal(await readFile(join(project, 'roles.txt'), 'utf8'), 'approved\n');
  const branch = await git('for-each-ref', '--format=%(refname:short)', 'refs/heads/room/');
  assert.match(branch, /^room\//);
  assert.equal(await git('diff', '--name-only', head, branch), 'roles.txt');
  assert.deepEqual(store.roomChanges(room.id).map(c => c.status), ['applied']);
  assert.deepEqual(await readdir(join(worktreeRoot, 'agent-dialogue')), []);
  const link = 'https://github.com/example/fixture/pull/17';
  const snapshot = { branch, sha: await git('rev-parse', branch), files: ['roles.txt'] };
  store.log(room.id, [{ type: 'room-pr', link, snapshot, key: releaseKey(store, change) }]);
  now += 2500;
  await service.send(room.id, { text: '@codex-me 创建 PR' }, members);
  await waitFor(() => !service.isBusy() || service.listApprovals(room.id).length);
  assert.equal(service.listApprovals(room.id).length, 0);
  assert.ok(store.state(room.id).messages.some(m => m.text?.includes(link) && m.text.includes('未重复推送')));
  assert.equal(await git('for-each-ref', '--format=%(refname:short)', 'refs/heads/room/'), branch);
  assert.equal(calls, 1);
  await rename(worktreeRoot, worktreeRoot + '-saved');
  await writeFile(worktreeRoot, 'block worktree creation');
  now += 2500;
  await service.send(room.id, { text: '@codex-me 创建 PR 并合并' }, members);
  await waitFor(() => !service.isBusy());
  const last = store.state(room.id).messages.at(-1);
  assert.equal(last.role, 'system');
  assert.match(last.text, /发布失败/);
  assert.ok(!last.text.includes(worktreeRoot));
  assert.equal(calls, 1);
});
