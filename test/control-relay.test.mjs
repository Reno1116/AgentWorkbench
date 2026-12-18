import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, appendFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { gemini } from '../lib/control/adapters/gemini.mjs';
import { contextualPrompt, decideNext, extractDispatchTarget, isConverged } from '../lib/control/relay.mjs';
import { createControlStore } from '../lib/control/store.mjs';
import { defaultFixtures, startFixture, temporaryData } from '../tools/control-smoke.mjs';

const core = ['gemini', 'claude-me', 'glm'];
const crew = [...core, 'codex-me', 'deepseek'];
const task = '@codex-me 请执行';
const exec = promisify(execFile);
const waitFor = async read => {
  for (let n = 0; n < 250; n++) {
    const result = await read();
    if (result) return result;
    await delay(10);
  }
  assert.fail('fixture did not settle');
};

async function setup(t, respond) {
  const temp = await temporaryData();
  let wire;
  t.after(async () => { await wire?.close(); await temp.remove(); });
  const root = join(temp.directory, 'repo');
  const control = join(temp.directory, 'control');
  const worktreeRoot = join(temp.directory, 'worktrees');
  await mkdir(root);
  await mkdir(control);
  await writeFile(join(control, 'projects.json'), JSON.stringify({
    schema: 1, projects: [{ id: 'agent-dialogue', label: 'Relay fixture', root }],
  }));
  await exec('git', ['init', '-b', 'main'], { cwd: root });
  await exec('git', [
    '-c', 'user.name=Relay Fixture', '-c', 'user.email=relay@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=.git/no-hooks',
    'commit', '--allow-empty', '-m', 'Initial fixture',
  ], { cwd: root });
  const calls = [];
  const fixtures = defaultFixtures();
  let timestamp = Date.parse('2026-12-09T00:00:00Z');
  for (const id of crew) fixtures.set(id, {
    probe: async () => ({ status: 'ready' }),
    async *dispatch(ctx) {
      const nth = calls.filter(call => call.memberId === id).length + 1;
      calls.push(ctx);
      const result = await respond(id, nth, ctx);
      yield { type: 'session', nativeSessionId: `session-${id}` };
      const events = typeof result === 'string' ? [{ type: 'message', text: result }] : result;
      yield* events;
    },
  });
  const now = () => timestamp;
  const start = () => startFixture(temp.directory, { fixtures, options: { relayDelayMs: 0, worktreeRoot }, now });
  wire = await start();
  let boot = await wire.bootstrap();
  const write = (path, body, method) => wire.write(path, boot.token, body, { method });
  const get = async path => {
    const response = await wire.request(`/api/control${path}`);
    assert.equal(response.status, 200);
    return response.json();
  };
  async function create(options = {}) {
    const response = await write('/rooms', {
      title: '接力验收', project: 'agent-dialogue', templateId: 'teamily-v1', ...options,
    });
    const { room, error } = await response.json();
    assert.equal(response.status, 201, error);
    const path = `/rooms/${room.id}`;
    const detail = () => get(path);
    return {
      room, detail,
      async send(text, replyTo) {
        timestamp += 2000;
        const sent = await write(`${path}/messages`, { text, replyTo });
        assert.equal(sent.status, 202);
        return sent.json();
      },
      relay: action => write(`${path}/relay`, { action }),
      action: (id, decision) => write(`${path}/actions/${id}`, { decision }),
      patch: body => write(path, body, 'PATCH'),
      atStatus: status => waitFor(async () => {
        const value = await detail();
        return value.relay.status === status && value;
      }),
    };
  }
  return {
    create, get, write, calls, now, directory: temp.directory,
    readSettings: async () => (await write('/settings', undefined, 'GET')).json(),
    nextDay() { timestamp += 86_400_000; },
    async restart() { await wire.close(); wire = await start(); boot = await wire.bootstrap(); },
  };
}

const memberMessages = detail => detail.messages.filter(message => message.role === 'member');
const called = env => env.calls.map(call => call.memberId);

test('三波接力等待同波结算，静默留已阅，客串只收到引用和当前消息', async t => {
  const glm = Promise.withResolvers();
  const env = await setup(t, async (id, nth) => {
    if (id === 'gemini') return nth === 1 ? task : '总控确认';
    if (id === 'claude-me') return nth === 1 ? '首轮意见' : '架构收尾';
    if (id === 'glm') { await glm.promise; return ' [[pass]] '; }
    if (id === 'codex-me') return '执行汇报';
    return task;
  });
  const room = await env.create({ autoStart: true, allowMemberWrite: true });
  const sent = await room.send('请一起讨论');
  assert.deepEqual(sent.routed, core);
  await waitFor(async () => memberMessages(await room.detail()).length === 2);
  assert.deepEqual(called(env).sort(), [...core].sort());
  glm.resolve();
  const done = await room.atStatus('idle');
  assert.equal(done.relay.depth, 3);
  assert.equal(done.relay.round, 3);
  assert.equal(env.calls[3].memberId, 'codex-me');
  assert.deepEqual(called(env).slice(4).sort(), [...core].sort());
  assert.deepEqual(done.messages.find(message => message.seq === sent.seq).reads, [
    { memberId: 'gemini', state: 'read' }, { memberId: 'claude-me', state: 'read' }, { memberId: 'glm', state: 'silent' },
  ]);
  assert.ok(memberMessages(done).every(message => message.memberId !== 'glm'));
  assert.equal(env.calls.find(call => call.memberId === 'glm').allowSilence, true);
  const executor = env.calls[3];
  assert.equal(executor.mode, 'write');
  assert.equal(executor.project, executor.worktreePath);
  assert.equal(executor.session, undefined);
  assert.match(executor.prompt, /gemini|Gemini/);
  assert.ok(executor.history.some(entry => entry.content.includes('首轮意见')));
  const final = memberMessages(done).findLast(message => message.memberId === 'claude-me');
  assert.equal(final.text, '架构收尾');

  await room.send('@deepseek 客串', final.id);
  const guestDone = await room.atStatus('idle');
  const guest = env.calls.at(-1);
  assert.equal(env.calls.length, 8);
  assert.equal(guest.guest, true);
  assert.deepEqual(guest.history, []);
  assert.equal(guest.session, undefined);
  assert.equal(guest.prompt, '引用的房间消息（供参考）：\n架构收尾\n\n本轮消息：\n@deepseek 客串');
  assert.deepEqual(guestDone.room.memberIds, [...core, 'codex-me']);
  assert.deepEqual(guestDone.room.guests, ['deepseek']);
  const guestMessage = memberMessages(guestDone).at(-1);
  assert.equal(guestMessage.guest, true);
  assert.equal(guestMessage.sessionId, undefined);
  await assert.rejects(access(join(env.directory, 'control', 'sessions',
    `s_${room.room.id.slice(2)}_deepseek.json`)), { code: 'ENOENT' });
});

test('房外已接入成员需批准，拒绝零派单，未知 ID 不派单', async t => {
  const env = await setup(t, (id, nth) => id === 'gemini'
    ? (nth <= 2 ? '@deepseek AI 点名' : '@unknown 不存在') : '客串完成');
  const room = await env.create({ onlyChairReads: true, autoStart: true, allowMemberWrite: true });
  await room.send('内部讨论');
  const first = await room.atStatus('awaiting-user');
  assert.equal(first.actions[0].guest, true);
  assert.deepEqual(called(env), ['gemini']);
  assert.equal((await room.action(first.actions[0].actionId, 'reject')).status, 200);
  await room.atStatus('idle');
  assert.deepEqual(called(env), ['gemini']);
  await room.send('重新讨论');
  const second = await room.atStatus('awaiting-user');
  const action = second.actions.find(item => item.status === 'awaiting');
  assert.equal((await room.action(action.actionId, 'accept')).status, 200);
  const done = await room.atStatus('idle');
  assert.deepEqual(called(env), ['gemini', 'gemini', 'deepseek', 'gemini']);
  assert.equal(env.calls[2].guest, true);
  assert.equal(env.calls[2].mode, 'write');
  assert.equal(env.calls[2].project, env.calls[2].worktreePath);
  const { prompt, guest, instruction } = env.calls[2];
  for (const mode of ['write', undefined]) {
    const rendered = contextualPrompt({ prompt, guest, instruction, mode });
    assert.match(rendered, /已在本轮工作目录获得写入授权/);
    assert.doesNotMatch(rendered, /只读回答/);
  }
  assert.equal(done.actions.find(item => item.actionId === action.actionId).status, 'done');
  assert.equal(done.actions.filter(item => item.status === 'awaiting').length, 0);
  await room.send('@deepseek 独立问题');
  await room.atStatus('idle');
  assert.equal(env.calls.at(-1).prompt, '@deepseek 独立问题');
  assert.deepEqual(env.calls.at(-1).history, []);
});

test('派单优先开发、策划、房外成员，跳过自己、未知成员与引用', () => {
  const roster = { chair: { tier: 1 }, planner: { tier: 1 }, worker: { tier: 2 } };
  assert.equal(extractDispatchTarget('@guest @planner @worker', roster, ['guest'], 'chair'), 'worker');
  assert.equal(extractDispatchTarget('@guest @chair @planner', roster, ['guest'], 'chair'), 'planner');
  assert.equal(extractDispatchTarget('@chair @guest', roster, ['chair', 'guest'], 'chair'), 'guest');
  assert.equal(extractDispatchTarget('@chair', roster, ['chair'], 'chair'), undefined);
  assert.equal(extractDispatchTarget('@guest `@planner`\n> @worker\n~~~\n@worker\n~~~', roster, ['guest']), 'guest');
  assert.equal(extractDispatchTarget('@unknown', roster, ['guest']), undefined);
  assert.equal(extractDispatchTarget('@guest', roster), undefined);
  assert.equal(isConverged('> [[converge]]\n~~~-\n[[converge]]\n~~~\n示例 `[[converge]]`'), false);
  assert.equal(isConverged('方案一致，[[converge]]'), true);
  assert.match(contextualPrompt({ guest: true, mode: 'chat', prompt: '评审' }), /只读回答/);
});

test('策划互相提问时误带收敛标记仍继续，下一轮无人提问才收敛', () => {
  const room = { discussion: true, roster: { a: { tier: 1 }, b: { tier: 1 }, 'codex-me': { tier: 2 } } };
  const context = { room, wave: { depth: 1 }, turns: 2, used: 2, availableIds: [], replies: [
    { memberId: 'a', sourceSeq: 10, text: '@b 请检查方案' },
    { memberId: 'b', sourceSeq: 11, text: '@a 请解释边界\n[[converge]]' },
  ] };
  const next = decideNext(context);
  assert.deepEqual(next, { wave: { depth: 2, discussion: true, items: [
    { memberId: 'b', sourceSeq: 10, fromMemberId: 'a' },
    { memberId: 'a', sourceSeq: 11, fromMemberId: 'b' },
  ] } });
  const converged = { ...context, wave: next.wave, turns: 4, used: 4, replies: [
    { memberId: 'a', sourceSeq: 12, text: '已确认边界' },
    { memberId: 'b', sourceSeq: 13, text: '达成一致\n[[converge]]' },
  ] };
  assert.deepEqual(decideNext(converged), {});
  assert.deepEqual(decideNext({ ...converged, replies: [
    { memberId: 'a', sourceSeq: 12, text: '@codex-me 先作为备选' },
    converged.replies[1],
  ] }), {});
  assert.deepEqual(decideNext({ ...context, replies: [
    { ...context.replies[0], text: '@b 请检查方案，@codex-me 请实现' },
    context.replies[1],
  ] }), { actions: [{ memberId: 'codex-me', sourceSeq: 10, fromMemberId: 'a' }] });
  assert.equal(decideNext({ ...context, room: { ...room, discussionMaxRounds: 1 } }).reason, 'discussion_limit');
});

test('两个策划互审并自动收敛，开启写权限也不会创建工作树', async t => {
  const env = await setup(t, (id, nth) => {
    if (id === 'gemini') return nth === 1 ? '@gemini @claude-me 请审方案' : '@codex-me 先作为备选';
    return nth === 1 ? '@gemini 请看建议\n> [[converge]]' : '同意该方案 [[converge]]';
  });
  const room = await env.create({
    discussion: true, maxRelay: 1, onlyChairReads: true, allowMemberWrite: true, approvalTier: 'full', autoStart: true,
    memberIds: ['gemini', 'claude-me', 'codex-me'],
    roster: { 'claude-me': { tier: 1, canDispatch: false } },
  });
  assert.deepEqual((await room.send('请一起审方案')).routed, ['gemini', 'claude-me']);
  const done = await room.atStatus('idle');
  assert.equal(done.relay.depth, 2);
  assert.deepEqual(called(env).sort(), ['claude-me', 'claude-me', 'gemini', 'gemini']);
  assert.deepEqual(done.actions, []);
  assert.match(env.calls.find(call => call.memberId === 'claude-me' && call.text.includes('请审方案')).prompt, /@claude-me 请审方案/);
  for (const call of env.calls) {
    assert.equal(call.worktreePath, undefined);
    assert.equal(call.permissionMode, 'read_only');
    assert.match(call.instruction, /【互相讨论】模式（只读，最多 3 轮）/);
  }
  await assert.rejects(access(join(env.directory, 'worktrees')), { code: 'ENOENT' });
});

for (const maxRounds of [undefined, 1, 6]) {
  test(`策划讨论达到 ${maxRounds ?? 3} 轮后暂停并提示，手动只继续一轮`, async t => {
    const env = await setup(t, id => id === 'gemini' ? '@claude-me 请看' : '@gemini 请再审');
    const room = await env.create({
      templateId: 'light-discuss', discussion: true, maxRelay: 1,
      ...(maxRounds === undefined ? {} : { discussionMaxRounds: maxRounds }),
    });
    const limit = maxRounds ?? 3;
    await room.send('请一起评估');
    const paused = await room.atStatus('awaiting-user');
    assert.equal(paused.relay.depth, limit);
    assert.equal(paused.relay.reason, 'discussion_limit');
    assert.equal(paused.relay.pendingWave.depth, limit + 1);
    assert.equal(env.calls.length, 2 * limit);
    assert.ok(paused.messages.some(item => item.role === 'system'
      && item.text === `策划讨论已达 ${limit} 轮上限，请查看各方观点并拍板决定下一步`));
    assert.equal((await room.relay('continue')).status, 200);
    const continued = await room.atStatus('awaiting-user');
    assert.equal(continued.relay.depth, limit + 1);
    assert.equal(continued.relay.reason, 'continued_one_wave');
    assert.equal(env.calls.length, 2 * (limit + 1));
    await assert.rejects(access(join(env.directory, 'worktrees')), { code: 'ENOENT' });
  });
}

test('策划同时点名开发和客串时只生成去重的确认卡', async t => {
  const env = await setup(t, id => id === 'gemini'
    ? '@gemini @claude-me 请互审，@codex-me 请实现' : '@codex-me 确认需求，@deepseek 请客串');
  const room = await env.create({
    discussion: true, autoStart: true, allowMemberWrite: true, approvalTier: 'full',
    memberIds: ['gemini', 'claude-me', 'codex-me'],
  });
  await room.send('讨论实现方案');
  const paused = await room.atStatus('awaiting-user');
  assert.equal(paused.relay.reason, 'awaiting_action');
  assert.deepEqual(paused.actions.map(action => [action.targetMemberId, Boolean(action.guest), action.status]),
    [['codex-me', false, 'awaiting'], ['deepseek', true, 'awaiting']]);
  assert.deepEqual(called(env).sort(), ['claude-me', 'gemini']);
  assert.ok(env.calls.every(call => call.worktreePath === undefined));
  await assert.rejects(access(join(env.directory, 'worktrees')), { code: 'ENOENT' });
});

test('互审先检查日预算，手动继续只忽略讨论轮数与总调用上限', () => {
  const room = { discussion: true, discussionMaxRounds: 2, dailyBudget: 6, roster: { a: { tier: 1 }, b: { tier: 1 } } };
  const context = { room, wave: { depth: 1 }, turns: 5, used: 5, replies: [
    { memberId: 'a', sourceSeq: 10, text: '@b 请检查' },
    { memberId: 'b', sourceSeq: 11, text: '@a 请复核' },
  ] };
  assert.equal(decideNext(context).reason, 'daily_budget');
  assert.equal(decideNext({ ...context, manual: true }).reason, 'daily_budget');
  const next = decideNext({ ...context, used: 4 });
  assert.equal(next.reason, 'discussion_limit');
  assert.equal(next.pendingWave.depth, 2);
  assert.equal(decideNext({ ...context, used: 4, manual: true }).reason, 'continued_one_wave');
});

for (const autoStart of [false, true]) {
  test(`关闭讨论时总控点名策划等待确认（自动开工 ${autoStart}）`, async t => {
    const env = await setup(t, id => id === 'gemini' ? '@gemini @claude-me 请提供意见' : '@claude-me 我的意见');
    const room = await env.create({ discussion: false, autoStart, onlyChairReads: true, allowMemberWrite: true });
    assert.deepEqual((await room.send('请给建议')).routed, ['gemini']);
    const paused = await room.atStatus('awaiting-user');
    assert.equal(paused.relay.reason, 'awaiting_action');
    assert.deepEqual(called(env), ['gemini']);
    const [action] = paused.actions;
    assert.equal(action.targetMemberId, 'claude-me');
    assert.equal(action.core, true);
    assert.match(env.calls[0].instruction, /开发（搬砖席）：@codex-me。策划（核心席）：@claude-me/);
    assert.equal((await room.action(action.actionId, 'accept')).status, 200);
    const done = await room.atStatus('idle');
    assert.deepEqual(called(env), ['gemini', 'claude-me']);
    assert.ok(env.calls[1].worktreePath);
    assert.notEqual(env.calls[0].worktreePath, env.calls[1].worktreePath);
    assert.equal(done.actions.length, 1);
    assert.equal(done.actions[0].status, 'done');
  });
}

test('第三波刹车，继续仅放行一波，在途重复继续返回 409', async t => {
  const executing = Promise.withResolvers();
  const env = await setup(t, async (id, nth) => {
    if (id === 'gemini') return task;
    if (nth === 2) await executing.promise;
    return '执行汇报';
  });
  const room = await env.create({ onlyChairReads: true, autoStart: true, maxRelay: 3 });
  await room.send('开始');
  const paused = await room.atStatus('awaiting-user');
  assert.deepEqual(called(env), ['gemini', 'codex-me', 'gemini']);
  assert.equal(paused.relay.depth, 3);
  assert.equal(paused.relay.reason, 'max_relay');
  assert.equal(paused.relay.pendingWave.depth, 4);
  assert.equal((await room.relay('continue')).status, 200);
  assert.equal((await room.relay('continue')).status, 409);
  executing.resolve();
  const continued = await room.atStatus('awaiting-user');
  assert.equal(continued.relay.depth, 4);
  assert.equal(continued.relay.pendingWave.depth, 5);
  assert.deepEqual(called(env), ['gemini', 'codex-me', 'gemini', 'codex-me']);
  assert.equal((await room.relay('stop')).status, 200);
  const stopped = await room.detail();
  assert.equal(stopped.relay.status, 'stopped');
  assert.equal(stopped.relay.pendingWave, undefined);
  assert.equal((await room.relay('continue')).status, 409);
});

test('关闭自动开干，批准只派单一次，拒绝零派单', async t => {
  const hold = Promise.withResolvers();
  const env = await setup(t, async (id, nth) => {
    if (id === 'gemini') return nth === 2 ? '确认汇报' : task;
    await hold.promise;
    return '执行汇报';
  });
  const room = await env.create({ onlyChairReads: true });
  await room.send('请讨论');
  const first = await room.atStatus('awaiting-user');
  assert.equal(first.relay.reason, 'awaiting_action');
  assert.equal(first.actions[0].status, 'awaiting');
  assert.equal(first.actions[0].targetMemberId, 'codex-me');
  assert.deepEqual(called(env), ['gemini']);
  assert.equal((await room.action(first.actions[0].actionId, 'accept')).status, 200);
  assert.equal((await room.action(first.actions[0].actionId, 'accept')).status, 409);
  hold.resolve();
  assert.equal((await room.atStatus('idle')).actions[0].status, 'done');
  assert.deepEqual(called(env), ['gemini', 'codex-me', 'gemini']);

  await room.send('再次讨论');
  const second = await room.atStatus('awaiting-user');
  assert.equal((await room.action(second.actions[1].actionId, 'reject')).status, 200);
  assert.equal((await room.atStatus('idle')).actions[1].status, 'rejected');
  assert.equal((await room.action(second.actions[1].actionId, 'accept')).status, 409);
  assert.deepEqual(called(env), ['gemini', 'codex-me', 'gemini', 'gemini']);
});

test('仅总控读，显式点名二级席仍能直派并回总控', async t => {
  const env = await setup(t, () => '已完成');
  const room = await env.create({ onlyChairReads: true });
  assert.deepEqual((await room.send('普通消息')).routed, ['gemini']);
  await room.atStatus('idle');
  assert.deepEqual(called(env), ['gemini']);
  assert.deepEqual((await room.send('@codex-me 单点')).routed, ['codex-me']);
  await room.atStatus('idle');
  assert.deepEqual(called(env), ['gemini', 'codex-me', 'gemini']);
});

test('日预算为硬闸，计数重启后保留，次日可继续一波', async t => {
  const env = await setup(t, id => id === 'gemini' ? task : '执行汇报');
  const room = await env.create({ onlyChairReads: true, autoStart: true, dailyBudget: 2 });
  await room.send('预算测试');
  const paused = await room.atStatus('awaiting-user');
  assert.equal(paused.relay.reason, 'daily_budget');
  assert.deepEqual(called(env), ['gemini', 'codex-me']);
  await env.restart();
  assert.equal((await room.relay('continue')).status, 409);
  assert.deepEqual(called(env), ['gemini', 'codex-me']);
  env.nextDay();
  assert.equal((await room.relay('continue')).status, 200);
  await room.atStatus('awaiting-user');
  assert.deepEqual(called(env), ['gemini', 'codex-me', 'gemini']);
});

test('代码、引用、失败、partial 和无派活权回复都不会触发接力', async t => {
  const env = await setup(t, (id, nth) => {
    if (id === 'glm') return task;
    if (id !== 'gemini') return '普通回复';
    if (nth === 1) return '行内 `@codex-me`\n> @codex-me\n```js\n@codex-me\n```';
    if (nth === 2) return [{ type: 'message', text: task, partial: true }];
    return [{ type: 'message', text: task }, { type: 'error', code: 'TIMEOUT', message: '失败' }];
  });
  const room = await env.create({ autoStart: true, allowMemberWrite: true });
  for (let n = 0; n < 3; n++) {
    await room.send('防误触验收');
    const done = await room.atStatus('idle');
    assert.equal(done.relay.depth, 1);
    assert.deepEqual(done.actions, []);
  }
  assert.deepEqual(called(env).sort(), [...core, ...core, ...core].sort());
  assert.equal(extractDispatchTarget('@first @second', { first: { tier: 2 }, second: { tier: 2 } }), 'first');
});

test('冷启动保留已阅，running 降级并忽略不认识的事件类型', async t => {
  const env = await setup(t, () => '已完成');
  const room = await env.create({ onlyChairReads: true });
  const sent = await room.send('恢复测试');
  await room.atStatus('idle');
  const id = room.room.id;
  const store = createControlStore(env.directory, env.now);
  const [running] = store.log(id, [{
    type: 'relay', status: 'running', epoch: sent.seq, depth: 2, round: 2, turns: 2, maxRelay: 3,
    pendingWave: { depth: 2, items: [{ memberId: 'codex-me', sourceSeq: sent.seq }] },
  }]);
  await appendFile(join(env.directory, 'control', 'rooms', id, 'events.jsonl'),
    JSON.stringify({ type: 'future_type', seq: running.seq + 1 }) + '\n');
  await env.restart();
  const recovered = await room.detail();
  assert.equal(recovered.relay.status, 'awaiting-user');
  assert.equal(recovered.relay.reason, 'restarted');
  assert.deepEqual(recovered.messages.find(message => message.seq === sent.seq).reads, [{ memberId: 'gemini', state: 'read' }]);
  assert.equal((await room.relay('continue')).status, 409);
  assert.deepEqual(called(env), ['gemini']);
});

test('下一波深度合规但总 turn 超限时整波暂缓', async t => {
  const env = await setup(t, id => id === 'gemini' ? task : '已完成');
  const room = await env.create({
    templateId: undefined, autoStart: true, onlyChairReads: false, maxRelay: 3,
    chair: 'gemini', memberIds: crew, roster: { 'codex-me': { tier: 2 } },
  });
  await room.send('总 turn 上限');
  const paused = await room.atStatus('awaiting-user');
  assert.equal(paused.relay.reason, 'turn_limit');
  assert.equal(paused.relay.depth, 2);
  assert.equal(paused.relay.pendingWave.depth, 3);
  assert.equal(env.calls.length, 5);
  assert.equal(paused.relay.pendingWave.items.length, 4);
});

test('模板、全局开关和房间修改接口校验并持久化', async t => {
  const env = await setup(t, () => '已完成');
  const { templates } = await env.get('/templates');
  assert.deepEqual(templates.map(template => template.id), ['teamily-v1', 'light-discuss', 'review-room']);
  assert.ok(templates.every(template => !template.memberIds.includes('claude-gala')));
  assert.deepEqual((await env.get('/bootstrap')).templates, templates);
  assert.equal((await env.write('/settings', { autoStart: true, onlyChairReads: false, dailyBudget: 0 }, 'PATCH')).status, 200);
  assert.equal((await env.get('/bootstrap')).settings.dailyBudget, 0);
  const room = await env.create({ templateId: undefined, memberIds: ['gemini', 'glm'],
    roster: { gemini: { tier: 1, alwaysReply: true }, glm: { tier: 1 } },
  });
  assert.equal(room.room.autoStart, true);
  assert.equal(room.room.onlyChairReads, false);
  assert.equal(room.room.dailyBudget, 0);
  assert.equal((await room.patch({ maxRelay: 11 })).status, 400);
  assert.equal((await room.patch({ roster: { gemini: { tier: 2 } } })).status, 400);
  assert.equal((await room.patch({ maxRelay: 7, onlyChairReads: true })).status, 200);
  await env.restart();
  assert.equal((await room.detail()).room.maxRelay, 7);
  assert.equal((await room.detail()).room.onlyChairReads, true);
});

test('初始设置显式返回默认值，模板及席位继承全局开关，旧建房保持仅总控读', async t => {
  const env = await setup(t, () => '已完成');
  const { settings } = await env.readSettings();
  assert.deepEqual(
    { autoStart: settings.autoStart, onlyChairReads: settings.onlyChairReads, dailyBudget: settings.dailyBudget },
    { autoStart: false, onlyChairReads: false, dailyBudget: 60 },
  );
  const custom = {
    templateId: undefined, chair: 'gemini',
    roster: { gemini: { tier: 1, alwaysReply: true }, glm: { tier: 1 } },
  };
  assert.equal((await env.create()).room.onlyChairReads, false);
  assert.equal((await env.create(custom)).room.onlyChairReads, false);
  assert.equal((await env.write('/settings', { onlyChairReads: true }, 'PATCH')).status, 200);
  assert.equal((await env.create()).room.onlyChairReads, true);
  assert.equal((await env.create(custom)).room.onlyChairReads, true);
  assert.equal((await env.create({ ...custom, onlyChairReads: false })).room.onlyChairReads, false);
  assert.equal((await env.write('/settings', { onlyChairReads: false }, 'PATCH')).status, 200);
  const legacy = (await env.create({ templateId: undefined, memberIds: ['gemini', 'glm'] })).room;
  assert.equal(legacy.schema, 1);
  assert.equal(legacy.onlyChairReads, true);
});

test('Gemini 历史文本最多 8000 字符，最近的完整发言保持原顺序', async () => {
  let print;
  const adapter = gemini({ fixture(args) {
    print = args.find(arg => arg.startsWith('--print='));
    return { command: process.execPath, args: ['-e', 'console.log("fixture")'] };
  } });
  const old = '更早的发言 ' + '甲'.repeat(5000);
  const recent = '较新的发言 ' + '乙'.repeat(3900);
  const latest = '最新的发言 ' + '丙'.repeat(3900);
  const oversized = '单条超限 ' + '丁'.repeat(9000);
  const history = [
    { role: 'user', content: old }, { role: 'user', content: recent },
    { role: 'assistant', content: latest }, { role: 'user', content: oversized },
  ];
  const prompt = '当前问题';
  for await (const event of adapter.dispatch({ project: process.cwd(), prompt, mode: 'chat', history })) {
    assert.equal(event.type, 'message');
  }
  assert.ok(print);
  const start = print.indexOf('房间已完成对话');
  assert.ok(start >= 0);
  const block = print.slice(start, print.lastIndexOf(`\n\n${prompt}`));
  assert.ok(block.length <= 8000);
  assert.ok(block.endsWith(`${recent}\n\n[你之前的回复]:\n${latest}`));
  assert.ok(!block.includes('更早的发言') && !block.includes('单条超限'));
});

test('总控、执行席和客串席的 [[pass]] 都保留为回复', async t => {
  const env = await setup(t, () => '[[pass]]');
  const room = await env.create({ onlyChairReads: true });
  const sent = await room.send('@gemini @codex-me @deepseek 各自回报');
  const done = await room.atStatus('idle');
  const direct = memberMessages(done).filter(message => message.replyTo === `m_${sent.seq}`);
  assert.deepEqual(direct.map(message => message.memberId).sort(), ['codex-me', 'deepseek', 'gemini']);
  assert.ok(direct.every(message => message.text === '[[pass]]'));
  assert.deepEqual(done.messages.find(message => message.seq === sent.seq).reads, [
    { memberId: 'gemini', state: 'read' }, { memberId: 'codex-me', state: 'read' }, { memberId: 'deepseek', state: 'read' },
  ]);
});

test('空产出可静默的核心席留下已阅，必回复席记 EMPTY_REPLY', async t => {
  const env = await setup(t, () => []);
  const room = await env.create();
  const { seq } = await room.send('空产出');
  const detail = await room.atStatus('idle');
  assert.deepEqual(memberMessages(detail), []);
  assert.deepEqual(detail.messages.find(message => message.seq === seq).reads, [
    { memberId: 'gemini', state: 'read' }, { memberId: 'claude-me', state: 'silent' }, { memberId: 'glm', state: 'silent' },
  ]);
  const events = createControlStore(env.directory, env.now).state(room.room.id).events;
  assert.deepEqual(events.filter(event => event.type === 'error').map(event => [event.memberId, event.code]),
    [['gemini', 'EMPTY_REPLY']]);
});
