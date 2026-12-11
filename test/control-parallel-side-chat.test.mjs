import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createGateStore } from '../lib/gates.mjs';
import { createControlStore } from '../lib/control/store.mjs';
import { defaultFixtures, startFixture, temporaryData } from '../tools/control-smoke.mjs';

function held(reply, { steerable = true } = {}) {
  const { promise, resolve } = Promise.withResolvers();
  const requests = [];
  const corrections = [];
  return {
    requests, corrections, release: resolve,
    adapter: {
      probe: async () => ({ status: 'ready' }),
      async *dispatch(request) {
        if (steerable) request.onHandle({ steer: async text => {
          corrections.push(text);
          return { outcome: 'injected' };
        } });
        const turn = requests.push(request);
        await promise;
        yield { type: 'message', text: typeof reply === 'function' ? reply(turn) : reply };
      },
    },
  };
}

async function until(read, predicate) {
  for (let i = 0; i < 250; i++) {
    const value = await read();
    if (predicate(value)) return value;
    await delay(10);
  }
  assert.fail('未等到预期房间状态');
}

async function setup(t, { chair = 'codex-gala', dailyBudget = 60, steerable = true, autoStart = false, writerReply = '写回合完成' } = {}) {
  const tmp = await temporaryData();
  const writer = held(writerReply, { steerable });
  const chairTurn = held('@gemini 这条侧栏回复不触发派单');
  const gemini = held('Gemini 侧栏回复', { steerable: false });
  const fixtures = defaultFixtures();
  fixtures.set('codex-me', writer.adapter);
  fixtures.set('codex-gala', chairTurn.adapter);
  fixtures.set('gemini', gemini.adapter);
  let wire;
  t.after(async () => {
    writer.release();
    chairTurn.release();
    gemini.release();
    if (wire) await wire.close();
    await tmp.remove();
  });

  const repo = join(tmp.directory, 'repo');
  await mkdir(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, windowsHide: true }).toString().trim();
  git('init', '-b', 'main');
  await writeFile(join(repo, 'fixture.txt'), 'original\n');
  git('add', 'fixture.txt');
  const initial = git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit-tree', git('write-tree'), '-m', 'Fixture');
  git('update-ref', 'HEAD', initial);
  createControlStore(tmp.directory, Date.now).config('projects.json', { schema: 1,
    projects: [{ id: 'agent-dialogue', label: 'Fixture', root: repo }] });
  wire = await startFixture(tmp.directory, { options: { worktreeRoot: join(tmp.directory, 'worktrees'), relayDelayMs: 10 }, fixtures });
  const { token, members } = await wire.bootstrap();
  assert.equal(members.find(member => member.id === 'codex-gala').writeCapable, true);
  const room = await wire.create(token, {
    memberIds: ['codex-me', 'codex-gala', 'gemini', 'claude-me', 'claude-gala'], chair, dailyBudget, autoStart,
    allowMemberWrite: true, autoReview: false,
    roster: { [chair]: { tier: 1, alwaysReply: true, canDispatch: true }, gemini: { tier: 2 } },
  });
  const path = `/rooms/${room.id}`;
  const send = (text, mode) => wire.write(path + '/messages', token, { text, mode });
  const detail = async () => (await wire.request('/api/control' + path)).json();
  const events = async () => (await readFile(join(tmp.directory, 'control', 'rooms', room.id, 'events.jsonl'), 'utf8'))
    .trim().split('\n').map(JSON.parse);
  const gates = createGateStore({ dataRoot: tmp.directory });
  const start = async () => {
    const response = await send('@codex-me 后台写入', 'write');
    assert.equal(response.status, 202);
    assert.equal((await response.json()).route, 'wave');
    await until(() => writer.requests[0], Boolean);
    assert.equal(writer.requests[0].mode, 'write');
    assert.ok(writer.requests[0].worktreePath);
  };
  return { writer, chairTurn, gemini, send, events, detail, start, gates, git,
    patch: body => wire.write(path, token, body, { method: 'PATCH' }) };
}

async function receipt(response) {
  assert.equal(response.status, 202);
  return response.json();
}

async function errorCode(response, code) {
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, code);
}

test('写回合与两个侧栏回合并行，侧栏完成后不改变接力计数', async t => {
  const ws = await setup(t);
  await ws.start();
  await writeFile(join(ws.writer.requests[0].worktreePath, 'fixture.txt'), 'changed\n');
  const running = (await ws.detail()).relay;
  const worktrees = ws.git('worktree', 'list', '--porcelain');
  assert.equal(running.status, 'running');
  const side = await receipt(await ws.send('@gemini 并行提问'));
  assert.ok(Number.isInteger(side.seq));
  assert.equal(side.route, 'side');
  assert.deepEqual(side.routed, ['gemini']);
  assert.deepEqual(side.skipped, []);
  const defaultSide = await receipt(await ws.send('请总控帮我解释'));
  assert.equal(defaultSide.route, 'side');
  assert.deepEqual(defaultSide.routed, ['codex-gala']);
  await until(() => ws.chairTurn.requests.length + ws.gemini.requests.length, count => count === 2);
  for (const { requests: [request] } of [ws.chairTurn, ws.gemini]) {
    assert.equal(request.mode, 'chat');
    assert.equal(request.permissionMode, 'read_only');
    assert.equal(request.worktreePath, undefined);
    assert.equal(request.instruction, undefined);
  }
  assert.equal(ws.git('worktree', 'list', '--porcelain'), worktrees);
  assert.equal(ws.writer.requests[0].signal.aborted, false);
  assert.deepEqual(ws.writer.corrections, []);
  await errorCode(await ws.send('@codex-me @gemini 重叠', 'chat'), 'MULTI_RUNNING_MENTION');
  await errorCode(await ws.send('@claude-gala 写回合不能插队', 'write'), 'MEMBER_BUSY');
  const noSteer = await receipt(await ws.send('@gemini 中途纠偏'));
  assert.equal(noSteer.route, 'interject');
  assert.equal(noSteer.outcome, 'rejected');
  ws.chairTurn.release();
  ws.gemini.release();
  const detail = await until(ws.detail, value => value.messages.filter(item => item.role === 'member').length === 2);
  assert.deepEqual(detail.relay, running);
  assert.equal(detail.actions.length, 0);
  assert.ok(!(await ws.events()).some(event => event.queued || event.type === 'interject-queue'));
  ws.writer.release();
  const finished = await until(ws.detail, value => value.relay.status === 'idle');
  for (const field of ['round', 'turns', 'epoch']) assert.equal(finished.relay[field], running[field]);
  assert.equal(finished.changes[0].status, 'awaiting');
});

test('一次点名两个空闲成员并行执行，接力后续等目标席释放后继续', async t => {
  const ws = await setup(t, {
    chair: 'codex-me', autoStart: true, writerReply: turn => turn === 1 ? '@gemini 执行接力任务' : '接力结束',
  });
  await ws.start();
  const side = await receipt(await ws.send('@gemini @codex-gala 并行解释'));
  assert.equal(side.route, 'side');
  assert.deepEqual(side.routed, ['gemini', 'codex-gala']);
  await until(() => ws.chairTurn.requests.length + ws.gemini.requests.length, count => count === 2);
  assert.equal(ws.writer.requests[0].signal.aborted, false);
  ws.chairTurn.release();
  ws.writer.release();
  await until(ws.detail, value => value.members.find(item => item.id === 'codex-me').status === 'idle');
  assert.equal(ws.gemini.requests.length, 1);
  ws.gemini.release();
  const next = await until(() => ws.gemini.requests[1], Boolean);
  assert.match(next.prompt, /执行接力任务/);
  const finished = await until(ws.detail, value => value.relay.status === 'idle');
  assert.equal(finished.relay.round, 3);
});

test('单独点名运行成员，或不点名且总控正在运行，均走插话', async t => {
  const ws = await setup(t, { chair: 'codex-me' });
  await ws.start();
  for (const text of ['@codex-me 调整方向', '给总控的纠偏']) {
    const result = await receipt(await ws.send(text));
    assert.equal(result.route, 'interject');
    assert.equal(result.outcome, 'injected');
    assert.equal(result.targetMemberId, 'codex-me');
  }
  assert.deepEqual(ws.writer.corrections, ['@codex-me 调整方向', '给总控的纠偏']);
});

test('混合点名只派空闲成员，保留已有纠偏队列直到写回合结算', async t => {
  const ws = await setup(t, { steerable: false });
  await ws.start();
  const correction = await receipt(await ws.send('@codex-me 先排队纠偏'));
  assert.equal(correction.outcome, 'queued_local');
  const side = await receipt(await ws.send('@codex-me @gemini 并行提问'));
  assert.equal(side.route, 'side');
  assert.deepEqual(side.routed, ['gemini']);
  ws.gemini.release();
  const detail = await until(ws.detail, value => value.messages.some(item => item.memberId === 'gemini' && item.role === 'member'));
  assert.ok(detail.messages.some(item => item.role === 'system' && item.text.includes('正在运行中，如需纠偏请单独')));
  const events = await ws.events();
  assert.equal(events.filter(event => event.queued).length, 1);
  assert.ok(!events.some(event => event.type === 'interject-queue'));
  ws.writer.release();
  await until(ws.events, all => all.some(event => event.type === 'interject-queue' && event.status === 'consumed'));
});

test('侧栏记入日预算，不可用和门禁关闭的成员进入 skipped，归档拒绝发送', async t => {
  const ws = await setup(t, { dailyBudget: 2 });
  await ws.start();
  ws.gates.setChannel('claude-gala', { enabled: false, expectedRevision: ws.gates.getState().revision });
  const skipped = await receipt(await ws.send('@claude-me @claude-gala 两个不可用成员'));
  assert.equal(skipped.route, 'side');
  assert.deepEqual(skipped.routed, []);
  assert.deepEqual(skipped.skipped, [
    { memberId: 'claude-me', status: 'offline' }, { memberId: 'claude-gala', status: 'disabled' },
  ]);
  await errorCode(await ws.send('@gemini @codex-gala 一次超出剩余额度'), 'DAILY_BUDGET');
  assert.deepEqual((await receipt(await ws.send('@gemini 用完额度'))).routed, ['gemini']);
  await errorCode(await ws.send('超过日预算'), 'DAILY_BUDGET');
  ws.gemini.release();
  ws.writer.release();
  await until(ws.detail, value => value.relay.status === 'idle' && value.members.every(member => member.status !== 'working'));
  assert.equal((await ws.patch({ archived: true })).status, 200);
  await errorCode(await ws.send('@gemini 归档后发送'), 'ROOM_ARCHIVED');
});
