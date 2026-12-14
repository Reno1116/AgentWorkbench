import assert from 'node:assert/strict';
import test from 'node:test';
import { createReviewRunner } from '../lib/control/review-runner.mjs';
import { repairLimit, reviewDiffLimit } from '../lib/control/review.mjs';

function fixture({ reply = '{"verdict":"pass","blockers":[]}', round = 0 } = {}) {
  const room = { id: 'A', allowMemberWrite: true, autoReview: true, memberIds: ['codex-me', 'deepseek'] };
  const rooms = new Map([[room.id, room]]);
  const records = new Map();
  const task = { room, kind: 'review', memberId: 'deepseek', authorVendor: 'codex', round,
    changeId: 'change', patchSha256: 'patch', controller: new AbortController(), originalPrompt: '任务' };
  records.set(task.changeId, { roomId: room.id, memberId: 'codex-me', status: 'reviewing',
    changeId: task.changeId, patchSha256: task.patchSha256, review: { round } });
  const adapter = { async *dispatch() { yield { type: 'message', text: reply }; } };
  const members = new Map([
    ['codex-me', { publicMember: { id: 'codex-me', available: true, writeCapable: true } }],
    ['deepseek', { publicMember: { id: 'deepseek', label: '审核员', available: true, capabilities: ['review'] }, adapter }],
  ]);
  const calls = { publish: [], apply: [], audit: [], clear: [], queue: [], relay: [], cancel: [], gates: [] };
  const store = { room: id => rooms.get(id), change: id => records.get(id), at: () => 'now',
    sessionId: () => 'session', dailyDispatches: () => 1, log() {} };
  const changes = {
    reviewPatch: () => Buffer.from('diff'),
    publish(record, reason) {
      records.set(record.changeId, record);
      calls.publish.push([record, reason]);
    },
    autoApply: async request => { calls.apply.push(request); },
  };
  const registry = { catalog: () => ({}), members: async gates => { calls.gates.push(gates); return members; } };
  const state = { store, changes, registry, locks: {}, tasks: new Map(), reviewTasks: new Map(), waves: new Map() };
  const config = { reviewTimeoutMs: 1000, getGates: () => 'initial' };
  const helpers = {
    memberTask: () => undefined, roomTasks: (map, id) => [...map.values()].filter(item => item.room.id === id),
    status: (memberId, value) => ({ memberId, value }), enqueue: item => calls.queue.push(item),
    recordDegraded() {}, clearedDegradation: (...args) => { calls.clear.push(args); },
    dispatchOverrides: () => ({}), registeredProject: project => project, permissionHandler: () => () => {},
    audit: (item, kind, result) => calls.audit.push([item, kind, result]),
    recordRelay: (...args) => calls.relay.push(args),
    cancelTask(item) { calls.cancel.push(item); item.controller.abort(); state.reviewTasks.delete(item.room.id); },
  };
  const runner = createReviewRunner({ state, config, helpers });
  return { runner, calls, task, room, rooms, members, adapter, state, config };
}

function assertHandoff(calls, status, reason) {
  assert.equal(calls.publish.length, 1);
  const [[record, detail]] = calls.publish;
  assert.equal(record.status, status);
  assert.equal(record.review.reason, reason);
  assert.equal(detail, reason);
  assert.deepEqual(calls.queue, []);
}

test('审核通过按最新房间设置决定是否自动合入', async () => {
  for (const autoMerge of [false, true]) {
    const { runner, task, calls, config, rooms, room, state } = fixture();
    config.getGates = () => 'updated';
    const running = runner.runReviewTask(task);
    assert.ok(running instanceof Promise);
    rooms.set(room.id, { ...room, autoMerge });
    await running;
    assert.deepEqual(calls.gates, ['updated']);
    assert.equal(calls.publish.length, 1);
    const [[record]] = calls.publish;
    assert.equal(record.review.verdict, 'pass');
    assert.equal(record.status, autoMerge ? 'reviewing' : 'awaiting');
    assert.deepEqual(calls.apply, autoMerge ? [{ roomId: 'A', changeId: 'change', locks: state.locks,
      summary: '任务', signal: task.controller.signal }] : []);
    assert.deepEqual(calls.audit, [[task, 'review', 'started'], [task, 'review', 'completed']]);
    assert.deepEqual(calls.clear, [['A', 'deepseek']]);
  }
});

test('同厂商、超大补丁或预算耗尽时不派单', () => {
  for (const [setup, status, reason] of [
    [({ task }) => { task.authorVendor = 'deepseek'; }, 'awaiting', '房间内没有可用的异厂商审核员，等待人工审核'],
    [({ state }) => { state.changes.reviewPatch = () => Buffer.alloc(reviewDiffLimit + 1); }, 'awaiting', 'Diff 超过 96 KiB，等待人工审核'],
    [({ room }) => { room.dailyBudget = 1; }, 'needs_human', '已达房间今日调用预算，转人工处理'],
  ]) {
    const sample = fixture();
    setup(sample);
    const { runner, task, calls, members } = sample;
    task.kind = undefined;
    task.nextReview = { kind: 'review', members };
    assert.equal(runner.settleReview(task, false), undefined);
    assertHandoff(calls, status, reason);
  }
});

test('无响应的审核超时中止，重复停止安全', async () => {
  const { runner, task, adapter, config, calls, state } = fixture();
  config.reviewTimeoutMs = 25;
  adapter.dispatch = async function* () { await new Promise(() => {}); };
  state.reviewTasks.set('A', task);
  await runner.runReviewTask(task);
  assert.equal(task.controller.signal.reason.code, 'REVIEW_TIMEOUT');
  assert.equal(calls.audit.at(-1)[2], 'REVIEW_TIMEOUT');
  assert.deepEqual(runner.stopReviews('A'), [task]);
  assert.deepEqual(runner.stopReviews('A'), []);
  assertHandoff(calls, 'needs_human', '审核超时，转人工处理');
});

test('普通任务插话优先，审核任务同步排队并传递原始结算对象', () => {
  const first = fixture();
  first.task.kind = undefined;
  first.task.nextReview = { kind: 'review', members: first.members };
  assert.equal(first.runner.settleReview(first.task, true), undefined);
  assertHandoff(first.calls, 'awaiting', '排队插话优先执行，旧改动等待人工确认');

  const { runner, task, calls, members } = fixture();
  const deferred = { context: {} };
  task.deferredSettle = deferred;
  task.nextReview = { kind: 'repair', members };
  assert.equal(runner.settleReview(task, true), true);
  assert.equal(calls.queue.length, 1);
  assert.equal(calls.queue[0].kind, 'repair');
  assert.equal(calls.queue[0].deferredSettle, deferred);
  assert.equal(task.deferredSettle, deferred);
});

test('阻断时安排返修，达到上限或回复无效时转人工', async () => {
  const reply = JSON.stringify({ verdict: 'block', blockers: [{ file: 'app.js', line: 1, message: '缺少校验' }] });
  const repair = fixture({ reply, round: repairLimit - 1 });
  await repair.runner.runReviewTask(repair.task);
  assert.deepEqual(repair.task.nextReview, { kind: 'repair', members: repair.members });
  assert.equal(repair.runner.settleReview(repair.task, false), true);
  assert.equal(repair.calls.queue[0].memberId, 'codex-me');
  const limit = fixture({ reply, round: repairLimit });
  await limit.runner.runReviewTask(limit.task);
  assert.equal(limit.task.nextReview, undefined);
  assertHandoff(limit.calls, 'needs_human', '2 轮返修后审核仍有阻断项，转人工处理');
  const invalid = fixture({ reply: '{' });
  await invalid.runner.runReviewTask(invalid.task);
  assert.equal(invalid.calls.audit.at(-1)[2], 'INVALID_REVIEW');
  assertHandoff(invalid.calls, 'needs_human', '审核回复为空或 JSON 无效，转人工处理');
});

test('停止仅影响指定房间的任务、审核和波次', () => {
  const { runner, state, task, calls } = fixture();
  for (const id of ['A', 'B']) {
    const room = { id };
    const context = { progress: { id } };
    const original = { room, context };
    state.tasks.set(id, original);
    state.waves.set(id, context);
    state.reviewTasks.set(id, { ...task, room, controller: new AbortController(), deferredSettle: original });
  }
  const active = state.reviewTasks.get('A');
  const other = state.reviewTasks.get('B');
  const original = state.tasks.get('B');
  assert.deepEqual(runner.stopReviews('A'), [active]);
  assert.equal(state.tasks.get('A').reviewStopped, true);
  assert.equal(active.controller.signal.aborted, true);
  assert.equal(active.deferredSettle, undefined);
  assert.deepEqual(calls.cancel, [active]);
  assert.deepEqual(calls.relay, [[{ id: 'A' }, { id: 'A' }, 'stopped']]);
  assert.equal(state.waves.has('A'), false);
  assertHandoff(calls, 'awaiting', '审核流程已停止，等待人工确认');
  assert.equal(state.tasks.get('B'), original);
  assert.equal(original.reviewStopped, undefined);
  assert.equal(state.reviewTasks.get('B'), other);
  assert.equal(other.deferredSettle, original);
  assert.equal(other.controller.signal.aborted, false);
  assert.equal(state.waves.get('B'), original.context);
  assert.deepEqual(runner.stopReviews('empty'), []);
});
