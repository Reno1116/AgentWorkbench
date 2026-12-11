import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate as nextTick, setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createBrocoAdapter } from '../lib/control/adapters/broco.mjs';
import { createRoomService } from '../lib/control/rooms.mjs';
import { createControlStore } from '../lib/control/store.mjs';
import { defaultFixtures, startFixture, temporaryData } from '../tools/control-smoke.mjs';

const json = value => ({ stdout: JSON.stringify(value) });
const ready = async () => ({ status: 'ready' });
const option = (args, flag) => args[args.indexOf(flag) + 1];

async function until(read, predicate) {
  for (let i = 0; i < 250; i++) {
    const value = await read();
    if (predicate(value)) return value;
    await delay(10);
  }
  assert.fail('未等到预期房间状态');
}

async function setup(t, adapters, { fields, options, prepare } = {}) {
  const tmp = await temporaryData();
  const fixtures = new Map([...defaultFixtures(), ...Object.entries(adapters)]);
  let wire;
  t.after(async () => { await wire?.close(); await tmp.remove(); });
  await prepare?.(tmp.directory);
  wire = await startFixture(tmp.directory, { fixtures, options });
  let { token } = await wire.bootstrap();
  const room = await wire.create(token, fields);
  const path = `/rooms/${room.id}`;
  const write = (action, body, init) => wire.write(path + action, token, body, init);
  const detail = async () => (await wire.request(`/api/control${path}`)).json();
  const events = async () => (await readFile(join(tmp.directory, 'control', 'rooms', room.id, 'events.jsonl'), 'utf8'))
    .trim().split('\n').filter(Boolean).map(JSON.parse);
  return {
    room, write, detail, events,
    async restart() {
      await wire.close();
      wire = await startFixture(tmp.directory, { fixtures, options });
      ({ token } = await wire.bootstrap());
    },
    send: (text, mode) => write('/messages', { text, mode }),
    interject: (text, memberId) => write('/interject', { text, memberId }),
    unauthenticated: () => wire.write(path + '/interject', undefined, { text: '缺少令牌' }),
  };
}

for (const [outcome, message] of [
  ['injected', /已实时注入到 .* 当前回合/],
  ['queued', /当前通道已排队，本轮结束后自动执行/],
  ['rejected', /投递被拒绝 · fixture denied/],
  ['uncertain', /投递待确认/],
]) {
  test(`broco 插话记录 ${outcome} 回执并按轮次等待`, async t => {
    const waiting = Promise.withResolvers();
    const release = Promise.withResolvers();
    const calls = [];
    let handle;
    let promptFile;
    const adapter = createBrocoAdapter({ worker: 'codex', async execImpl(_file, args) {
      calls.push(args);
      if (args[0] === 'say' && calls.length === 1) {
        assert.equal(handle, undefined);
        return json({ name: args[1], turn: 1, kind: 'prompt' });
      }
      if (args[0] === 'say') {
        promptFile = option(args, '--file');
        assert.equal(await readFile(promptFile, 'utf8'), '请改方向');
        if (process.platform !== 'win32') assert.equal((await stat(promptFile)).mode & 0o777, 0o600);
        assert.equal(option(args, '--worker'), 'codex');
        assert.ok(args.includes('--bg') && args.includes('--json'));
        if (outcome === 'rejected') throw Object.assign(new Error('fixture exit'), { code: 1, ...json({ outcome, reason: 'fixture denied' }) });
        if (outcome === 'queued') {
          // The original wait can finish while the interjection receipt is still in flight.
          release.resolve();
          await nextTick();
        }
        return outcome === 'uncertain' ? { stdout: 'invalid JSON' } : json({ outcome, turn: 2 });
      }
      if (args[0] === 'wait') {
        assert.equal(typeof handle?.steer, 'function');
        if (args.includes('1')) {
          waiting.resolve();
          await release.promise;
          return json({ reply: '首次回复' });
        }
        assert.ok(args.includes('2'));
        return json({ reply: '纠偏回复' });
      }
      return json({});
    } });
    const ws = await setup(t, { 'codex-me': {
      probe: ready,
      dispatch: req => adapter.dispatch({ ...req, onHandle(value) { handle = value; req.onHandle(value); } }),
    } });
    t.after(() => release.resolve());
    assert.equal((await ws.send('@codex-me 开始')).status, 202);
    await waiting.promise;
    const steer = handle.steer;
    try {
      const res = await ws.interject('请改方向', 'codex-me');
      assert.equal(res.status, 202);
      const result = await res.json();
      assert.equal(result.outcome, outcome);
      assert.equal(result.targetMemberId, 'codex-me');
      assert.match(result.message, message);
      assert.ok((await ws.detail()).messages.some(item => item.role === 'system' && item.text === result.message));
      await assert.rejects(stat(promptFile), { code: 'ENOENT' });
    } finally { release.resolve(); }
    const detail = await until(ws.detail, value => value.members.find(item => item.id === 'codex-me')?.status === 'idle'
      && value.messages.some(item => item.role === 'member'));
    assert.deepEqual(detail.messages.filter(item => item.role === 'member').map(item => item.text),
      outcome === 'queued' ? ['首次回复', '纠偏回复'] : ['首次回复']);
    assert.deepEqual(calls.map(args => args[0]), outcome === 'queued' ? ['say', 'wait', 'say', 'wait', 'done'] : ['say', 'wait', 'say', 'done']);
    assert.ok(calls.every(args => args[1] === calls[0][1] && option(args, '--project') === option(calls[0], '--project')));
    assert.equal(handle, undefined);
    assert.equal((await steer('过期句柄')).outcome, 'rejected');
  });
}

function heldAdapter(firstReply = '首轮回复') {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const calls = [];
  return { started, release, calls, adapter: { probe: ready, async *dispatch(req) {
    if (calls.push(req) === 1) {
      started.resolve();
      await release.promise;
      yield { type: 'message', text: firstReply };
    } else yield { type: 'message', text: '纠偏完成' };
  } } };
}

for (const relay of [false, true]) {
  test(`${relay ? '接力房间' : '旧房间'}的本地队列只执行一次`, async t => {
    const hold = heldAdapter('@codex-me 自动后续');
    const unexpected = heldAdapter();
    t.after(() => { hold.release.resolve(); unexpected.release.resolve(); });
    const ws = await setup(t, { 'claude-gala': hold.adapter, 'codex-me': unexpected.adapter }, { fields: relay ? {
      autoStart: true, roster: { 'codex-me': { tier: 2 } },
    } : undefined });
    const idle = await ws.interject('无活跃回合');
    assert.equal(idle.status, 409);
    assert.equal((await idle.json()).code, 'NO_ACTIVE_TASK');
    assert.equal((await ws.interject('   ')).status, 400);
    assert.equal((await ws.unauthenticated()).status, 403);
    assert.equal((await ws.send('@claude-gala 开始')).status, 202);
    await hold.started.promise;
    const wrongTarget = await ws.interject('@codex-me 改方向');
    assert.equal(wrongTarget.status, 409);
    assert.deepEqual(await wrongTarget.json(), {
      code: 'INTERJECT_TARGET_REQUIRED', error: '所 @ 成员未在运行，直接发送即可并行提问',
    });
    assert.ok((await ws.events()).every(event => event.text !== '@codex-me 改方向'));
    const results = await Promise.all([ws.interject('纠偏甲'), ws.interject('纠偏乙')]);
    assert.deepEqual(results.map(res => res.status).sort(), [202, 409]);
    assert.equal((await results.find(res => res.status === 409).json()).code, 'INTERJECT_QUEUE_FULL');
    const accepted = await results.find(res => res.status === 202).json();
    assert.equal(accepted.outcome, 'queued_local');
    assert.match(accepted.message, /本轮结束后自动执行/);
    const queued = (await ws.events()).find(event => event.queued === true);
    assert.equal(queued.queueTarget, 'claude-gala');
    assert.equal(hold.calls.length, 1);
    hold.release.resolve();
    await until(ws.detail, value => value.messages.some(item => item.text === '纠偏完成') && value.relay.status === 'idle');
    assert.equal(hold.calls.length, 2);
    assert.equal(hold.calls[1].prompt, queued.text);
    assert.equal(unexpected.calls.length, 0);
    assert.deepEqual((await ws.events()).filter(event => event.type === 'interject-queue')
      .map(({ refSeq, status }) => ({ refSeq, status })), [{ refSeq: queued.seq, status: 'consumed' }]);
  });
}

test('并行只读成员需要 @ 点名，整波完成后才派发目标成员', async t => {
  const first = heldAdapter();
  const second = heldAdapter();
  t.after(() => { first.release.resolve(); second.release.resolve(); });
  const ws = await setup(t, { 'claude-gala': first.adapter, 'codex-me': second.adapter }, { fields: { autoStart: true } });
  assert.equal((await ws.send('@all 开始')).status, 202);
  await Promise.all([first.started.promise, second.started.promise]);
  const unnamed = await ws.interject('改方向');
  assert.equal(unnamed.status, 409);
  assert.match((await unnamed.json()).error, /@ 点名/);
  assert.equal((await (await ws.interject('@codex-me 改方向')).json()).targetMemberId, 'codex-me');
  second.release.resolve();
  await until(ws.detail, value => value.members.find(item => item.id === 'codex-me')?.status === 'idle');
  assert.equal(second.calls.length, 1);
  first.release.resolve();
  await until(ws.detail, value => value.messages.some(item => item.text === '纠偏完成') && value.relay.status === 'idle');
  assert.deepEqual([first.calls.length, second.calls.length], [1, 2]);
});

test('接力间隙没有活跃任务时，普通消息可立即接管下一波', async t => {
  const hold = heldAdapter('@claude-gala 自动后续');
  const automatic = heldAdapter();
  t.after(() => { hold.release.resolve(); automatic.release.resolve(); });
  const ws = await setup(t, { 'codex-me': hold.adapter, 'claude-gala': automatic.adapter }, {
    fields: { chair: 'codex-me', autoStart: true, roster: { 'claude-gala': { tier: 2 } } },
    options: { relayDelayMs: 1000 },
  });
  assert.equal((await ws.send('@codex-me 开始')).status, 202);
  await hold.started.promise;
  hold.release.resolve();
  await until(ws.detail, value => value.relay.status === 'running' && value.members.every(member => member.status === 'idle'));
  const interject = await ws.interject('@codex-me 手动纠偏');
  assert.equal(interject.status, 409);
  assert.equal((await interject.json()).code, 'NO_ACTIVE_TASK');
  assert.equal((await ws.send('@codex-me 手动纠偏')).status, 202);
  await until(ws.detail, value => value.relay.status === 'idle' && value.messages.some(item => item.text === '纠偏完成'));
  assert.deepEqual(hold.calls.map(call => call.text), ['@codex-me 开始', '@codex-me 手动纠偏']);
  assert.equal(automatic.calls.length, 0);
});

for (const reason of ['stop', 'relay', 'restart']) {
  test(`${reason} 取消未执行排队并防止重放`, async t => {
    const hold = heldAdapter();
    t.after(() => hold.release.resolve());
    const ws = await setup(t, { 'claude-gala': hold.adapter }, { fields: { autoStart: true } });
    assert.equal((await ws.send('@claude-gala 开始')).status, 202);
    await hold.started.promise;
    assert.equal((await ws.interject('待取消的纠偏')).status, 202);
    if (reason === 'restart') await ws.restart();
    else {
      const res = reason === 'stop' ? await ws.write('/stop', { memberId: 'claude-gala' }) : await ws.write('/relay', { action: 'stop' });
      assert.equal(res.status, 200);
      hold.release.resolve();
      await until(ws.detail, value => value.members.find(item => item.id === 'claude-gala')?.status === 'idle');
      await ws.restart();
    }
    const detail = await ws.detail();
    assert.ok(detail.messages.some(item => item.role === 'system' && item.text.includes('排队插话已取消')));
    assert.deepEqual((await ws.events()).filter(event => event.type === 'interject-queue')
      .map(({ status, reason }) => [status, reason]), [['cancelled', reason === 'restart' ? 'restarted' : 'stopped']]);
    assert.equal((await ws.send('@claude-gala 重启后新消息')).status, 202);
    await until(ws.detail, value => value.messages.some(item => item.text === '纠偏完成'));
    assert.deepEqual(hold.calls.map(call => call.text), ['@claude-gala 开始', '@claude-gala 重启后新消息']);
    assert.ok(hold.calls[1].history.every(entry => !entry.content.includes('待取消的纠偏')));
  });
}

test('归档和删除事务取消残留队列并记录原因', async t => {
  const tmp = await temporaryData();
  t.after(tmp.remove);
  const store = createControlStore(tmp.directory, Date.now);
  const service = createRoomService({ store, registry: { catalog: () => new Map() }, now: Date.now });
  const room = store.create({ title: 'fixture', project: tmp.directory, memberIds: ['claude-gala'], chair: 'claude-gala' });
  const seed = () => store.log(room.id, [{ type: 'message', role: 'user', kind: 'chat', text: '残留纠偏',
    mentions: [], queued: true, queueTarget: 'claude-gala' }]);
  seed();
  service.update(room.id, { archived: true }, new Map());
  assert.equal(store.state(room.id).interjectQueue, undefined);
  assert.ok(store.state(room.id).events.some(event => event.type === 'interject-queue' && event.reason === 'archived'));
  await assert.rejects(service.interject(room.id, { text: '新消息' }, new Map()), { code: 'ROOM_ARCHIVED' });
  service.update(room.id, { archived: false }, new Map());
  seed();
  assert.equal((await service.remove(room.id)).deleted, true);
  const audit = (await readFile(join(tmp.directory, 'control', 'audit.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.ok(audit.some(event => event.action === 'interject-cancelled' && event.result === 'deleted'));
  await assert.rejects(service.interject(room.id, { text: '新消息' }, new Map()), { code: 'ROOM_NOT_FOUND' });
});

async function prepareWriteProject(directory, options, verify) {
  const repo = join(directory, 'repo');
  options.worktreeRoot = join(directory, 'worktrees');
  await mkdir(repo);
  const git = async (...args) => (await promisify(execFile)('git', args, { cwd: repo, windowsHide: true })).stdout.trim();
  await git('init', '-b', 'main');
  await writeFile(join(repo, 'fixture.txt'), 'original\n');
  await git('add', 'fixture.txt');
  const tree = await git('write-tree');
  const initial = await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit-tree', tree, '-m', 'Fixture');
  await git('update-ref', 'HEAD', initial);
  createControlStore(directory, Date.now).config('projects.json', { schema: 1,
    projects: [{ id: 'agent-dialogue', label: 'Fixture', root: repo, verify }] });
  return repo;
}

for (const autoMerge of [false, true]) {
  test(`写入后的排队纠偏优先于${autoMerge ? '自动合入' : '自动审核'}`, async t => {
    const entered = [];
    const releaseOld = Promise.withResolvers();
    const releaseCorrection = Promise.withResolvers();
    t.after(() => { releaseOld.resolve(); releaseCorrection.resolve(); });
    const author = { probe: ready, async *dispatch(req) {
      if (entered.push(req) === 1) {
        await releaseOld.promise;
        await writeFile(join(req.worktreePath, 'fixture.txt'), 'old patch\n');
      } else await releaseCorrection.promise;
      yield { type: 'message', text: '写入回合结束' };
    } };
    const reviewer = heldAdapter('{"verdict":"pass","blockers":[]}');
    reviewer.release.resolve();
    const options = {};
    let repo;
    const ws = await setup(t, { 'codex-me': author, 'claude-me': reviewer.adapter }, {
      fields: { memberIds: ['claude-me', 'codex-me'], chair: 'claude-me', allowMemberWrite: true, autoReview: true, autoMerge },
      options,
      async prepare(directory) {
        repo = await prepareWriteProject(directory, options, { command: process.execPath, args: ['-e', ''] });
      },
    });
    assert.equal((await ws.send('@codex-me 开始', 'write')).status, 202);
    await until(() => entered.length, count => count === 1);
    assert.equal((await (await ws.interject('先纠偏')).json()).outcome, 'queued_local');
    releaseOld.resolve();
    await until(() => entered.length, count => count === 2);
    assert.equal(entered[1].prompt, '先纠偏');
    assert.equal(entered[1].mode, 'write');
    assert.equal((await ws.detail()).changes[0].status, 'awaiting');
    assert.equal(await readFile(join(repo, 'fixture.txt'), 'utf8'), 'original\n');
    releaseCorrection.resolve();
    await until(ws.detail, value => value.messages.filter(item => item.text === '写入回合结束').length === 2);
    assert.equal(reviewer.calls.length, 0);
    assert.ok((await ws.events()).every(event => event.status !== 'reviewing' && event.status !== 'verifying' && event.status !== 'applied'));
  });
}

test('审核和返修期间均拒绝插话', async t => {
  const reviewing = Promise.withResolvers();
  const repairing = Promise.withResolvers();
  const releaseReview = Promise.withResolvers();
  const releaseRepair = Promise.withResolvers();
  t.after(() => { releaseReview.resolve(); releaseRepair.resolve(); });
  const author = { probe: ready, async *dispatch(req) {
    if (req.prompt.includes('在现有工作树返修')) {
      repairing.resolve();
      await releaseRepair.promise;
    }
    await writeFile(join(req.worktreePath, 'fixture.txt'), 'updated\n');
    yield { type: 'message', text: '已修改' };
  } };
  const reviewer = { probe: ready, async *dispatch() {
    reviewing.resolve();
    await releaseReview.promise;
    yield { type: 'message', text: '{"verdict":"block","blockers":[{"file":"fixture.txt","line":1,"message":"需返修"}]}' };
  } };
  const options = {};
  const ws = await setup(t, { 'codex-me': author, 'claude-me': reviewer }, {
    fields: { memberIds: ['claude-me', 'codex-me'], chair: 'claude-me', allowMemberWrite: true }, options,
    prepare: directory => prepareWriteProject(directory, options),
  });
  assert.equal((await ws.send('@codex-me 修改', 'write')).status, 202);
  for (const [active, release] of [[reviewing, releaseReview], [repairing, releaseRepair]]) {
    await until(() => Promise.race([active.promise.then(() => true), delay(5, false)]), Boolean);
    const response = await ws.interject('审核期间纠偏');
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { code: 'REVIEW_IN_PROGRESS', error: '审核流程中，请等待或停止' });
    if (active === reviewing) release.resolve();
  }
  assert.equal((await ws.write('/stop', { memberId: 'codex-me' })).status, 200);
  releaseRepair.resolve();
  await until(ws.detail, value => value.members.every(member => member.status === 'idle'));
  assert.ok((await ws.events()).every(event => !event.queued && event.text !== '审核期间纠偏'));
});
