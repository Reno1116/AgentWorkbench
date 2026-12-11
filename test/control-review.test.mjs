import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createRoomService } from '../lib/control/rooms.mjs';
import { parseReview } from '../lib/control/review.mjs';
import { createControlStore } from '../lib/control/store.mjs';
import { temporaryData } from '../tools/control-smoke.mjs';

const author = 'codex-me';
const pass = '{"verdict":"pass","blockers":[]}';
const block = '{"verdict":"block","blockers":[{"file":"edit.txt","line":1,"message":"修正结果"}]}';
const exec = promisify(execFile);
const workerRoom = {
  chair: 'claude-gala', onlyChairReads: true, approvalTier: 'full', roster: { [author]: { tier: 2 } },
};

async function setup(t, { respond = () => pass, reviewerAvailable = true, dailyBudget = 60,
  roster = [author, 'claude-gala', 'claude-me', 'deepseek'], reviewTimeoutMs, largeDiff = false,
  beforeWrite, roomFields, relayDelayMs } = {}) {
  const temp = await temporaryData();
  t.after(temp.remove);
  const root = join(temp.directory, 'repo');
  await mkdir(root);
  const git = async (...args) => (await exec('git', args, { cwd: root, windowsHide: true })).stdout.trim();
  await writeFile(join(root, 'edit.txt'), 'original\n');
  await git('init', '-b', 'main');
  await git('add', '.');
  const tree = await git('write-tree');
  const initial = await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit-tree', tree, '-m', 'Review fixture');
  await git('update-ref', 'HEAD', initial);

  const calls = [];
  const members = new Map(roster.map(id => [id, {
    supportedEfforts: ['high'], supportedModels: [],
    publicMember: { id, label: id, vendor: id === author ? 'codex' : id.startsWith('claude') ? 'claude' : id,
      available: id === author || reviewerAvailable, capabilities: ['review'], writeCapable: [author, 'claude-gala'].includes(id) },
    adapter: {
      async *dispatch(ctx) {
        const index = calls.push(ctx);
        if (ctx.mode === 'write') {
          assert.equal(ctx.project, ctx.worktreePath);
          await beforeWrite?.(index);
          await writeFile(join(ctx.project, 'edit.txt'), largeDiff ? 'line\n'.repeat(20_000) : `edit ${index}\n`);
          yield { type: 'message', text: '修改已完成' };
        } else if (ctx.prompt.startsWith('只读审核以下 unified diff')) {
          assert.equal(ctx.project, root);
          assert.equal(ctx.worktreePath, undefined);
          assert.equal(ctx.permissionMode, 'read_only');
          assert.match(ctx.prompt, /diff --git a\/edit\.txt b\/edit\.txt/);
          yield { type: 'message', text: await respond(ctx, index) };
        } else {
          yield { type: 'message', text: '已读取报告' };
        }
      },
    },
  }]));
  const store = createControlStore(temp.directory, Date.now);
  const service = createRoomService({ store, registry: { catalog: () => members, members: async () => members },
    getGates: () => ({}), repositoryRoot: root, now: Date.now, reviewTimeoutMs, relayDelayMs,
    worktreeRoot: join(temp.directory, 'worktrees') });
  const room = service.create({ title: 'S1', project: 'agent-dialogue', memberIds: roster, chair: author,
    allowMemberWrite: true, autoReview: true, autoMerge: false, dailyBudget, ...roomFields }, members);
  const send = () => service.send(room.id, { text: `@${author} 修改`, mode: 'write' }, members);
  const detail = () => service.detail(room.id, members);
  const decide = (changeId, decision) => service.decideChange(room.id, changeId, decision);
  const latest = () => store.roomChanges(room.id)[0];
  async function waitForChange(predicate) {
    for (let i = 0; i < 500; i++) {
      const change = latest();
      if (change && predicate(change)) return change;
      await delay(10);
    }
    assert.fail(`未等到预期状态：${JSON.stringify(latest())}`);
  }
  const settled = () => waitForChange(change => ['awaiting', 'needs_human'].includes(change.status));
  return { root, git, calls, room, members, service, store, detail, send, decide, latest, waitForChange, settled, data: temp.directory };
}

test('异厂商按优先级只读首审，通过后待人工应用', async t => {
  const ws = await setup(t, { respond: () => '结果\n```json\n' + pass + '\n```' });
  await ws.send();
  const change = await ws.settled();
  assert.equal(change.status, 'awaiting');
  assert.equal(change.review.verdict, 'pass');
  assert.equal(change.review.round, 0);
  assert.deepEqual(ws.calls.map(call => [call.memberId, call.mode]), [[author, 'write'], ['deepseek', 'chat']]);
  assert.equal(ws.calls[0].worktreePath, change.worktreePath);
  assert.ok(ws.calls.every(call => call.session === undefined));
  assert.equal(await readFile(join(ws.root, 'edit.txt'), 'utf8'), 'original\n');
  assert.equal(ws.store.dailyDispatches(ws.room.id), 2);
});

test('打回后由原作者在同一工作树覆盖补丁，复审通过且没有新接力波次', async t => {
  const ws = await setup(t, { respond: (_, index) => index === 2 ? block : pass });
  await ws.send();
  const change = await ws.settled();
  assert.equal(change.status, 'awaiting');
  assert.deepEqual([change.review.round, change.review.verdict], [1, 'pass']);
  assert.deepEqual(ws.calls.map(call => call.mode), ['write', 'chat', 'write', 'chat']);
  assert.ok(ws.calls.filter(call => call.mode === 'write').every(call => call.worktreePath === change.worktreePath));
  const { changes, actions, relay } = await ws.detail();
  assert.deepEqual(changes.map(item => item.changeId), [change.changeId]);
  assert.equal(actions.length, 0);
  assert.equal(relay.round, 1);
  assert.match(ws.service.readDiff(ws.room.id, change.changeId).diff, /\+edit 3/);
  assert.equal(ws.store.dailyDispatches(ws.room.id), 4);
});

for (const decision of ['apply', 'discard']) {
  test(`两轮返修仍阻断则停止派单并允许人工 ${decision}`, async t => {
    const ws = await setup(t, { respond: () => block });
    await ws.send();
    const change = await ws.settled();
    assert.equal(change.status, 'needs_human');
    assert.deepEqual([change.review.round, change.review.verdict], [2, 'block']);
    assert.equal(ws.calls.length, 6);
    assert.equal(ws.store.dailyDispatches(ws.room.id), 6);
    assert.equal((await ws.decide(change.changeId, decision)).status, decision === 'apply' ? 'applied' : 'discarded');
    assert.equal(await readFile(join(ws.root, 'edit.txt'), 'utf8'), decision === 'apply' ? 'edit 5\n' : 'original\n');
  });
}

for (const [name, options, reason] of [
  ['无异厂商', { roster: [author, 'codex-gala'] }, /没有可用的异厂商/],
  ['审核员不可用', { reviewerAvailable: false }, /没有可用的异厂商/],
  ['Diff 超过上限', { largeDiff: true }, /96 KiB/],
]) {
  test(`${name}时直接等待人工并发系统提示`, async t => {
    const ws = await setup(t, options);
    await ws.send();
    const change = await ws.settled();
    assert.equal(change.status, 'awaiting');
    assert.match(change.review.reason, reason);
    assert.ok((await ws.detail()).messages.some(message => message.role === 'system' && reason.test(message.text)));
    assert.equal(ws.calls.length, 1);
  });
}

for (const [name, respond, reason] of [
  ['无效 JSON', () => '{bad', /JSON 无效/],
  ['block 缺少有效阻断项', () => '{"verdict":"block","blockers":[]}', /JSON 无效/],
  ['超时', ctx => delay(60_000, pass, { signal: ctx.signal }), /超时/],
]) {
  test(`审核${name}转人工且不重试`, async t => {
    const ws = await setup(t, { respond, reviewTimeoutMs: name === '超时' ? 30 : undefined });
    await ws.send();
    const change = await ws.settled();
    assert.equal(change.status, 'needs_human');
    assert.match(change.review.reason, reason);
    assert.equal(ws.calls.length, 2);
    assert.equal(ws.store.dailyDispatches(ws.room.id), 2);
  });
}

test('在途审核禁止人工应用，冷启动保留审核信息并恢复为 awaiting', async t => {
  const reply = Promise.withResolvers();
  const ws = await setup(t, { respond: () => reply.promise });
  await ws.send();
  let change;
  try {
    change = await ws.waitForChange(item => item.status === 'reviewing' && ws.calls.length === 2);
    await assert.rejects(ws.decide(change.changeId, 'apply'), { statusCode: 409 });
  } finally { reply.resolve(pass); }
  await ws.settled();
  // Recreate the on-disk snapshot left by an interrupted review.
  ws.store.saveChange(change);
  const restarted = createControlStore(ws.data, Date.now);
  const state = restarted.state(ws.room.id);
  const recovered = state.changes.get(change.changeId);
  assert.equal(recovered.status, 'awaiting');
  assert.equal(recovered.review.reviewerId, change.review.reviewerId);
  assert.match(recovered.review.reason, /服务重启/);
  assert.equal(state.events.at(-1).status, 'awaiting');
});

test('运行中关闭自动审核允许当前只读回合收尾，并阻止返修和新审核', async t => {
  const reply = Promise.withResolvers();
  const ws = await setup(t, { respond: () => reply.promise });
  await ws.send();
  try {
    await ws.waitForChange(item => item.status === 'reviewing' && ws.calls.length === 2);
    ws.service.update(ws.room.id, { autoReview: false }, ws.members);
  } finally { reply.resolve(block); }
  const change = await ws.settled();
  assert.equal(change.status, 'awaiting');
  assert.equal(change.review.verdict, 'block');
  assert.match(change.review.reason, /已关闭/);
  assert.equal(ws.calls.length, 2);
});

test('停止接力会取消审核并清除挂起的核心席汇报', async t => {
  const reply = Promise.withResolvers();
  const ws = await setup(t, { respond: () => reply.promise, relayDelayMs: 20,
    roster: [author, 'claude-gala'], roomFields: workerRoom });
  await ws.send();
  try {
    await ws.waitForChange(item => item.status === 'reviewing' && ws.calls.length === 2);
    await ws.service.controlRelay(ws.room.id, 'stop', ws.members);
    const change = await ws.settled();
    assert.equal(change.status, 'awaiting');
    assert.equal(change.review.verdict, null);
    assert.match(change.review.reason, /停止/);
    assert.equal(ws.calls[1].signal.aborted, true);
  } finally { reply.resolve(block); }
  await delay(80);
  assert.equal(ws.latest().review.verdict, null);
  assert.equal(ws.calls.length, 2);
  assert.equal(ws.store.state(ws.room.id).relay.status, 'stopped');
});

test('核心席审核和返修全部结束后自动发起只读汇报', async t => {
  const firstReview = Promise.withResolvers();
  const repair = Promise.withResolvers();
  const secondReview = Promise.withResolvers();
  const ws = await setup(t, { respond: (_, index) => index === 2 ? firstReview.promise : secondReview.promise,
    beforeWrite: index => index === 3 ? repair.promise : undefined, relayDelayMs: 20,
    roster: [author, 'claude-gala'], roomFields: workerRoom });
  const assertReportHeld = async count => {
    await ws.waitForChange(change => change.status === 'reviewing' && ws.calls.length === count);
    await delay(80);
    assert.equal(ws.calls.length, count);
    assert.equal(ws.latest().status, 'reviewing');
    const { relay } = ws.store.state(ws.room.id);
    assert.equal(relay.status, 'running');
    assert.equal(relay.round, 1);
  };
  try {
    await ws.service.send(ws.room.id, { text: `@${author} 修改`, mode: 'chat' }, ws.members);
    await assertReportHeld(2);
    firstReview.resolve(block);
    await assertReportHeld(3);
    repair.resolve();
    await assertReportHeld(4);
  } finally {
    firstReview.resolve(block);
    repair.resolve();
    secondReview.resolve(pass);
  }
  const change = await ws.waitForChange(() => ws.store.state(ws.room.id).relay.status === 'idle');
  assert.deepEqual([change.status, change.review.round, change.review.verdict], ['awaiting', 1, 'pass']);
  assert.deepEqual(ws.calls.map(call => [call.memberId, call.mode, call.worktreePath]), [
    [author, 'write', change.worktreePath], ['claude-gala', 'chat', undefined],
    [author, 'write', change.worktreePath], ['claude-gala', 'chat', undefined], ['claude-gala', 'chat', undefined],
  ]);
  assert.equal(ws.calls[4].permissionMode, 'read_only');
  assert.equal(ws.calls[4].project, ws.root);
  assert.equal((await ws.git('worktree', 'list', '--porcelain')).match(/^worktree /gm).length, 2);
  const { events, messages, relay } = ws.store.state(ws.room.id);
  assert.equal(relay.round, 2);
  const approved = events.find(event => event.type === 'change' && event.status === 'awaiting');
  const report = events.find(event => event.type === 'relay' && event.status === 'running' && event.round === 2);
  assert.ok(approved.seq < report.seq);
  assert.ok(events.every(event => event.code !== 'MEMBER_BUSY' && event.reason !== 'dispatch_error'));
  assert.ok(messages.every(message => !/MEMBER_BUSY|本次写入未产生文件改动/.test(message.text)));
});

test('审核未入队时自动继续核心席汇报', async t => {
  const ws = await setup(t, { relayDelayMs: 20, roster: [author, 'codex-gala'],
    roomFields: { ...workerRoom, chair: 'codex-gala' } });
  await ws.send();
  const change = await ws.waitForChange(() => ws.store.state(ws.room.id).relay.status === 'idle');
  assert.equal(change.status, 'awaiting');
  assert.match(change.review.reason, /没有可用的异厂商/);
  assert.deepEqual(ws.calls.map(call => [call.memberId, call.mode, call.worktreePath]), [
    [author, 'write', change.worktreePath], ['codex-gala', 'chat', undefined],
  ]);
});

test('单成员停止同时中止房内返修，迟到写回合保留旧补丁', async t => {
  const repair = Promise.withResolvers();
  const ws = await setup(t, { respond: () => block, beforeWrite: index => index === 3 ? repair.promise : undefined,
    relayDelayMs: 20, roster: [author, 'claude-gala'], roomFields: workerRoom });
  await ws.send();
  let initialSha;
  try {
    const active = await ws.waitForChange(change => change.status === 'reviewing' && ws.calls.length === 3);
    initialSha = active.patchSha256;
    assert.equal(ws.service.stop(ws.room.id, 'claude-gala').stopped, true);
    const stopped = await ws.settled();
    assert.equal(stopped.status, 'awaiting');
    assert.match(stopped.review.reason, /停止/);
    assert.equal(ws.calls[2].signal.aborted, true);
  } finally { repair.resolve(); }
  await delay(40);
  assert.equal(ws.latest().patchSha256, initialSha);
  assert.equal(ws.latest().review.round, 0);
  assert.equal(ws.calls.length, 3);
  assert.equal(ws.store.state(ws.room.id).relay.status, 'stopped');
});

test('返修超时中止写回合、保留旧补丁并释放跨房项目锁', async t => {
  const repair = Promise.withResolvers();
  const ws = await setup(t, { respond: () => block, reviewTimeoutMs: 80,
    beforeWrite: index => index === 3 ? repair.promise : undefined });
  await ws.send();
  try {
    const change = await ws.settled();
    assert.equal(change.status, 'needs_human');
    assert.match(change.review.reason, /返修超时/);
    assert.equal(ws.calls[2].signal.aborted, true);
    assert.match(ws.service.readDiff(ws.room.id, change.changeId).diff, /\+edit 1/);
    const other = ws.service.create({ title: '跨房写入', project: 'agent-dialogue', allowMemberWrite: true,
      chair: author, memberIds: [author, 'deepseek'], autoReview: false }, ws.members);
    const accepted = await ws.service.send(other.id, { text: `@${author} 修改`, mode: 'write' }, ws.members);
    assert.deepEqual(accepted.routed, [author]);
    await ws.waitForChange(() => ws.store.roomChanges(other.id)[0]?.status === 'awaiting');
  } finally { repair.resolve(); }
  await delay(40);
  assert.equal(ws.latest().status, 'needs_human');
  assert.equal(ws.calls.length, 4);
});

test('删除房间会取消在途审核，迟到回执无法重建房间', async t => {
  const reply = Promise.withResolvers();
  const ws = await setup(t, { respond: () => reply.promise, relayDelayMs: 20,
    roster: [author, 'claude-gala'], roomFields: workerRoom });
  await ws.send();
  try {
    await ws.waitForChange(change => change.status === 'reviewing' && ws.calls.length === 2);
    assert.equal((await ws.service.remove(ws.room.id)).deleted, true);
    assert.equal(ws.calls[1].signal.aborted, true);
  } finally { reply.resolve(block); }
  await delay(25);
  await assert.rejects(ws.detail, { statusCode: 404 });
  assert.equal(ws.calls.length, 2);
});

test('审核解析最多保留 20 条、每条消息最多 400 字符', () => {
  const blockers = Array.from({ length: 22 }, (_, index) => ({
    file: 'edit.txt', line: index + 1, message: '问题'.repeat(250),
  }));
  const parsed = parseReview(JSON.stringify({ verdict: 'block', blockers }));
  assert.equal(parsed.blockers.length, 20);
  assert.ok(parsed.blockers.every(item => item.message.length === 400));
  assert.equal(parsed.blockers.at(-1).line, 20);
});

test('返修途中关闭自动审核，落盘返修补丁后等待人工确认', async t => {
  const repair = Promise.withResolvers();
  const ws = await setup(t, { respond: () => block, beforeWrite: index => index === 3 ? repair.promise : undefined });
  await ws.send();
  try {
    await ws.waitForChange(item => item.status === 'reviewing' && ws.calls.length === 3);
    ws.service.update(ws.room.id, { autoReview: false }, ws.members);
  } finally { repair.resolve(); }
  const change = await ws.settled();
  assert.equal(change.status, 'awaiting');
  assert.match(change.review.reason, /已关闭/);
  assert.equal(change.review.round, 1);
  assert.equal(ws.calls.length, 3);
  assert.match(ws.service.readDiff(ws.room.id, change.changeId).diff, /\+edit 3/);
});

for (const dailyBudget of [1, 2, 3]) {
  test(`预算 ${dailyBudget} 包含写入、审核和返修，耗尽即转人工`, async t => {
    const ws = await setup(t, { dailyBudget, respond: () => block });
    await ws.send();
    const change = await ws.settled();
    assert.equal(change.status, 'needs_human');
    assert.match(change.review.reason, /今日调用预算/);
    assert.equal(ws.calls.length, dailyBudget);
    assert.equal(ws.store.dailyDispatches(ws.room.id), dailyBudget);
  });
}
