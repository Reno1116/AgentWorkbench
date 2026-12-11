import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createApprovalBus } from '../lib/control/approvals.mjs';

const input = {
  roomId: 'room-a', runId: 'run-a', sessionId: 'session-a', memberId: 'member-a',
  kind: 'tool_call', tier: 'auto', scope: 'once',
  tool: { name: 'write', target: 'example.mjs', command: 'write fixture', fileFingerprint: 'before' },
};

function setup(t) {
  const dataRoot = mkdtempSync(join(process.cwd(), '.control-approvals-'));
  t.after(() => rmSync(dataRoot, { force: true, recursive: true }));
  const bus = options => {
    const instance = createApprovalBus({ dataRoot, ...options });
    t.after(() => instance.dispose());
    return instance;
  };
  const directory = join(dataRoot, 'approvals', input.roomId);
  const log = () => join(directory, readdirSync(directory)[0]);
  const lines = () => readFileSync(log(), 'utf8').trimEnd().split('\n');
  return { bus, dataRoot, log, lines };
}

test('pending is durable before notification and times out to a durable deny', async t => {
  const { bus, lines } = setup(t);
  const events = [];
  const approvals = bus({ defaultTimeoutMs: 60, onEvent: record => {
    events.push({ record, durable: JSON.parse(lines().at(-1)).decision });
  } });
  const { record, promise } = approvals.request(input);
  assert.equal(record.deadlineAt - record.ts, 60);
  assert.equal(record.prevHash, null);
  assert.equal(record.decision, 'pending');
  assert.equal(JSON.parse(lines()[0]).id, record.id);
  const result = await promise;
  assert.equal(result.decision, 'deny');
  assert.equal(result.expired, true);
  assert.equal(result.record.actor, 'policy:timeout');
  assert.equal(result.record.decision, 'expired');
  const [first, second] = lines();
  assert.equal(JSON.parse(second).prevHash, createHash('sha256').update(first).digest('hex'));
  assert.deepEqual(events.map(event => event.durable), ['pending', 'expired']);
});

test('recovery reloads pending, rearms timeout and keeps the original deadline', async t => {
  const { bus, lines } = setup(t);
  let now = Date.UTC(2026, 11, 11);
  const initial = bus({ defaultTimeoutMs: 60, now: () => now });
  const { record, promise } = initial.request(input);
  initial.dispose();
  assert.equal((await promise).disposed, true);
  let expired;
  const expiredEvent = new Promise(resolve => { expired = resolve; });
  const recovered = bus({ defaultTimeoutMs: 120_000, now: () => now, onEvent: expired });
  assert.deepEqual(recovered.loadPending().map(row => row.id), [record.id]);
  assert.equal(recovered.get(record.id).deadlineAt, record.deadlineAt);
  now = record.deadlineAt;
  const event = await Promise.race([expiredEvent, delay(1000, null, { ref: false })]);
  assert.equal(event?.decision, 'expired');
  assert.equal(event.actor, 'policy:timeout');
  assert.equal(lines().length, 2);
});

test('recovery expires an offline request immediately and links across UTC days', t => {
  const { bus } = setup(t);
  let current = Date.UTC(2026, 11, 11, 23, 59, 59, 900);
  const initial = bus({ now: () => current });
  const { record } = initial.request(input);
  assert.equal(record.expiresInMs, 120_000);
  initial.dispose();
  current += 120_001;
  const offline = bus({ now: () => current });
  assert.deepEqual(offline.loadPending(), []);
  assert.equal(offline.get(record.id).decision, 'expired');
  offline.dispose();
  const recovered = bus({ now: () => current });
  assert.equal(recovered.get(record.id).tainted, undefined);
  assert.equal(recovered.get(record.id).seq, 2);
});

test('a recovered changeset approval can be resolved once with its diff reference intact', t => {
  const { bus } = setup(t);
  const initial = bus();
  const { record } = initial.request({ ...input, kind: 'changeset_merge', tier: 'full', diffRef: 'change-a' });
  initial.dispose();
  const recovered = bus();
  assert.equal(recovered.get(record.id).decision, 'pending');
  const result = recovered.resolve(record.id, { decision: 'allow' });
  assert.equal(result.diffRef, 'change-a');
  assert.equal(result.kind, 'changeset_merge');
  assert.throws(() => recovered.resolve(record.id, { decision: 'allow' }), { status: 409 });
});

test('tampered chain taints the room and prevents allow or replay', async t => {
  const { bus, log, lines } = setup(t);
  const initial = bus();
  const first = initial.request(input);
  initial.resolve(first.record.id, { decision: 'allow_session' });
  assert.equal((await first.promise).record.scope, 'session');
  const pending = initial.request(input);
  initial.dispose();
  const [before, after, waiting] = lines();
  const altered = { ...JSON.parse(before), actor: 'changed' };
  writeFileSync(log(), [JSON.stringify(altered), after, waiting, ''].join('\n'));
  const recovered = bus();
  assert.equal(recovered.get(first.record.id).tainted, true);
  assert.equal(recovered.get(pending.record.id).tainted, true);
  assert.throws(() => recovered.resolve(pending.record.id, { decision: 'allow' }),
    { status: 409, code: 'approval_log_tainted' });
  assert.throws(() => recovered.request(input), { status: 409, code: 'approval_log_tainted' });
  assert.throws(() => recovered.replay(first.record.id), { status: 409, code: 'approval_log_tainted' });
  assert.equal(recovered.list({ roomId: input.roomId, decision: 'pending' }).length, 1);
});

test('resolve settles exactly once and rejects a decision after the deadline', async t => {
  const { bus, lines } = setup(t);
  let now = Date.UTC(2026, 11, 11);
  const approvals = bus({ now: () => now });
  const { record, promise } = approvals.request(input);
  const decided = approvals.resolve(record.id, { decision: 'allow', reason: 'reviewed' });
  assert.deepEqual(await promise, { decision: 'allow', record: decided });
  assert.equal(decided.actor, 'web:user');
  assert.equal(decided.seq, 2);
  assert.throws(() => approvals.resolve(record.id, { decision: 'deny' }), { status: 409 });
  const overdue = approvals.request(input);
  now = overdue.record.deadlineAt;
  assert.throws(() => approvals.resolve(overdue.record.id, { decision: 'allow' }), { status: 409 });
  assert.equal((await overdue.promise).expired, true);
  assert.equal(lines().length, 4);
});

test('replay compares the fingerprint and creates a separate pending approval', async t => {
  const { bus, lines } = setup(t);
  const approvals = bus();
  const { record, promise } = approvals.request({ ...input, expiresInMs: 5 });
  await promise;
  assert.throws(() => approvals.replay(record.id, { currentFingerprint: 'after' }),
    { status: 409, code: 'fingerprint_changed' });
  assert.throws(() => approvals.replay(record.id), { status: 409, code: 'fingerprint_changed' });
  assert.equal(lines().length, 2);
  const next = approvals.replay(record.id, { currentFingerprint: 'before' });
  assert.equal(approvals.get(record.id).decision, 'replayed');
  assert.equal(next.record.decision, 'pending');
  assert.notEqual(next.record.id, record.id);
  assert.equal(next.record.replayOf, record.id);
  assert.equal(next.record.prevHash, null);
  assert.throws(() => approvals.replay(record.id, { currentFingerprint: 'before' }), { status: 409 });
  approvals.resolve(next.record.id, { decision: 'deny' });
  assert.equal((await next.promise).decision, 'deny');
  approvals.dispose();
  const recovered = bus();
  assert.equal(recovered.get(record.id).tainted, undefined);
  assert.equal(recovered.get(next.record.id).decision, 'deny');
});

test('partial JSONL tail fails closed and room identifiers cannot escape storage', t => {
  const { bus, log } = setup(t);
  const initial = bus();
  assert.throws(() => initial.request({ ...input, roomId: '../outside' }), { status: 400 });
  const { record } = initial.request(input);
  initial.dispose();
  writeFileSync(log(), '{"partial":', { flag: 'a' });
  const recovered = bus();
  assert.equal(recovered.get(record.id).tainted, true);
  assert.throws(() => recovered.resolve(record.id, { decision: 'allow' }), { status: 409 });
});

test('a regular file in place of the approval directory prevents writes without crashing startup', t => {
  const { bus, dataRoot } = setup(t);
  const approvals = join(dataRoot, 'approvals');
  writeFileSync(approvals, 'fixture');
  const recovered = bus();
  assert.deepEqual(recovered.loadPending(), []);
  assert.throws(() => recovered.request(input), { status: 409, code: 'approval_storage_unavailable' });
  assert.equal(readFileSync(approvals, 'utf8'), 'fixture');

  const invalidRoot = bus({ dataRoot: approvals });
  assert.deepEqual(invalidRoot.loadPending(), []);
  assert.throws(() => invalidRoot.request(input), { status: 409, code: 'approval_storage_unavailable' });
});
