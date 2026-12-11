import { execFile } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { promisify } from 'node:util';
import { createGateStore, MODEL_CHANNELS } from '../lib/gates.mjs';

const runNode = promisify(execFile);
const startTime = Date.parse('2026-12-03T00:00:00Z');

function fixture(t, now = () => startTime) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'agent-dialogue-gates-'));
  t.after(() => rmSync(dataRoot, { recursive: true, force: true }));
  return { dataRoot, gates: createGateStore({ dataRoot, now }), config: join(dataRoot, 'model-gates.json'), db: join(dataRoot, 'gate-overrides.sqlite') };
}

function readAudit(dbFile) {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try { return db.prepare('SELECT * FROM gate_audit ORDER BY rowid').all().map(row => ({ ...row })); }
  finally { db.close(); }
}

test('a missing file initializes only the five defaults and updates use the current revision', t => {
  const { gates, config, dataRoot } = fixture(t);
  assert.deepEqual(readdirSync(dataRoot), []);
  const initial = gates.getState();
  assert.deepEqual(Object.keys(initial.channels), MODEL_CHANNELS);
  assert.deepEqual(initial.channels, { codex: true, 'codex-gala': true, 'claude-gala': true, 'claude-me': true, deepseek: true });
  assert.equal(initial.status, 'ok');
  assert.deepEqual(readdirSync(dataRoot), ['model-gates.json']);
  assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')), {
    schema: 1, revision: initial.revision, updatedAt: initial.updatedAt, channels: initial.channels
  });
  const next = gates.setChannel('deepseek', { enabled: false, expectedRevision: initial.revision });
  assert.equal(next.revision, initial.revision + 1);
  assert.equal(next.channels.deepseek, false);
  assert.deepEqual(createGateStore({ dataRoot }).getState(), next);
  assert.throws(() => gates.setChannel('deepseek', { enabled: true, expectedRevision: initial.revision }), { statusCode: 409, code: 'revision_conflict' });
  assert.throws(() => gates.setChannel('deepseek', { enabled: true }), { statusCode: 400 });
  assert.throws(() => gates.setChannel('__proto__', { enabled: true, expectedRevision: next.revision }), { statusCode: 404 });
  assert.deepEqual(gates.setChannel('deepseek', { enabled: false, expectedRevision: next.revision }), next);
  assert.equal(readdirSync(dataRoot).some(name => name.endsWith('.tmp')), false);
});

test('malformed or invalid gate config stays on disk and stops starts even with a matching ticket', async t => {
  const { gates, config, db } = fixture(t);
  const closed = gates.setChannel('codex-gala', { enabled: false, expectedRevision: gates.getState().revision });
  const { revision, updatedAt } = closed;
  const saved = readFileSync(config, 'utf8');
  const { ticket } = gates.issueOverride('codex-gala');
  const request = { channel: 'codex-gala', entrypoint: 'fixture-launcher', ticket };
  for (const damaged of ['{bad', JSON.stringify({ schema: 1, revision, updatedAt, channels: { codex: true } })]) {
    writeFileSync(config, damaged);
    const state = gates.getState();
    assert.equal(state.status, 'corrupted');
    assert.equal(state.channels, null);
    assert.throws(() => gates.setChannel('codex', { enabled: true, expectedRevision: revision }), { statusCode: 503, code: 'corrupted' });
    assert.throws(() => gates.issueOverride('codex-gala'), { statusCode: 503, code: 'corrupted' });
    const result = await gates.launch(request, () => assert.fail('A corrupt policy cannot start a call'));
    assert.equal(result.allowed, false);
    assert.equal(result.reason, 'corrupted');
    assert.equal(result.revision, null);
    assert.equal(readFileSync(config, 'utf8'), damaged);
  }
  writeFileSync(config, saved);
  assert.equal(gates.authorizeLaunch(request).reason, 'temporary_allow');
  assert.deepEqual(readAudit(db).map(row => row.reason), ['next', 'corrupted', 'corrupted', 'temporary_allow']);
});

test('a task ticket is scoped by channel, project and task and the start decision is audited', async t => {
  const { gates, db } = fixture(t);
  const r0 = gates.getState().revision;
  const r1 = gates.setChannel('codex-gala', { enabled: false, expectedRevision: r0 }).revision;
  const state = gates.setChannel('claude-me', { enabled: false, expectedRevision: r1 });
  assert.throws(() => gates.issueOverride('codex-gala', { project: 'project-1' }), { statusCode: 400 });
  assert.throws(() => gates.issueOverride('codex-gala', { expectedRevision: r0 }), { statusCode: 409 });
  const permit = gates.issueOverride('codex-gala', { project: 'project-1', task: 'task-1' });
  assert.equal(permit.scope, 'task');
  const request = { channel: permit.channel, entrypoint: 'fixture-launcher', project: 'project-1', task: 'task-1', ticket: permit.ticket };
  const noStart = () => assert.fail('The launch should be denied');
  for (const difference of [{ channel: 'claude-me' }, { project: 'project-2' }, { task: 'task-2' }]) {
    assert.equal((await gates.launch({ ...request, ...difference }, noStart)).allowed, false);
  }
  const allowed = await gates.launch({ ...request, requestId: 'start-1' }, () => 'fixture worker started');
  assert.equal(allowed.result, 'fixture worker started');
  assert.equal(allowed.allowed, true);
  assert.equal((await gates.launch(request, noStart)).reason, 'override_unavailable');
  assert.equal(gates.getState().channels['codex-gala'], false);
  assert.equal(gates.authorizeLaunch({ channel: 'codex', entrypoint: 'fixture-launcher' }).reason, 'channel_enabled');
  assert.deepEqual(readAudit(db).find(row => row.requestId === 'start-1'), {
    requestId: 'start-1', channel: 'codex-gala', entrypoint: 'fixture-launcher', revision: state.revision,
    decision: 'allow', reason: 'temporary_allow', at: '2026-12-03T00:00:00.000Z'
  });
});

test('the next-call scope expires and a failed start does not make its ticket reusable', async t => {
  let now = startTime;
  const { gates } = fixture(t, () => now);
  gates.setChannel('codex-gala', { enabled: false, expectedRevision: gates.getState().revision });
  const request = { channel: 'codex-gala', entrypoint: 'fixture-launcher' };
  const permit = gates.issueOverride('codex-gala', { ttlSeconds: 1 });
  assert.equal(permit.scope, 'next');
  assert.equal(permit.expiresAt, '2026-12-03T00:00:01.000Z');
  now += 1000;
  assert.equal(gates.authorizeLaunch(request).allowed, false);
  gates.issueOverride('codex-gala');
  await assert.rejects(gates.launch(request, () => { throw new Error('fixture failed to start'); }), /fixture failed to start/);
  assert.equal(gates.authorizeLaunch(request).allowed, false);
});

test('a failed audit rolls back the ticket claim before the start callback', async t => {
  const { gates, db } = fixture(t);
  gates.setChannel('codex-gala', { enabled: false, expectedRevision: gates.getState().revision });
  gates.issueOverride('codex-gala');
  const database = new DatabaseSync(db);
  try { database.exec("CREATE TRIGGER reject_start BEFORE INSERT ON gate_audit WHEN NEW.decision = 'allow' BEGIN SELECT RAISE(ABORT, 'fixture failure'); END;"); }
  finally { database.close(); }
  const request = { channel: 'codex-gala', entrypoint: 'fixture-launcher' };
  await assert.rejects(gates.launch(request, () => assert.fail('Launch must wait for a committed audit')), { code: 'storage_unavailable' });
  const repair = new DatabaseSync(db);
  try { repair.exec('DROP TRIGGER reject_start'); }
  finally { repair.close(); }
  assert.equal((await gates.launch(request, () => 'fixture start')).reason, 'temporary_allow');
});

test('competing processes cannot consume one ticket twice or write the same revision twice', async t => {
  const { gates, dataRoot, db } = fixture(t, Date.now);
  const { revision } = gates.setChannel('codex-gala', { enabled: false, expectedRevision: gates.getState().revision });
  gates.issueOverride('codex-gala');
  const start = `
    import { createGateStore } from ${JSON.stringify(new URL('../lib/gates.mjs', import.meta.url).href)};
    const [, dataRoot, mode, value, revision] = process.argv;
    const gates = createGateStore({dataRoot});
    if (mode === 'launch') {
      const decision = await gates.launch({channel:'codex-gala', entrypoint:'child', requestId:value}, () => 'started');
      console.log(decision.result ?? decision.reason);
    } else {
      try { gates.setChannel(value, {enabled:false, expectedRevision:Number(revision)}); console.log('updated'); }
      catch (error) { if (error.code !== 'revision_conflict') throw error; console.log(error.code); }
    }
  `;
  const invoke = async (mode, value) => {
    const { stdout } = await runNode(process.execPath, ['--input-type=module', '-e', start, dataRoot, mode, value, String(revision)], { timeout: 10000 });
    return stdout.trim();
  };
  const results = await Promise.all([invoke('launch', 'first'), invoke('launch', 'second'), invoke('launch', 'third')]);
  assert.deepEqual(results.sort(), ['channel_disabled', 'channel_disabled', 'started']);
  assert.equal(readAudit(db).filter(row => row.decision === 'allow').length, 1);
  const writes = await Promise.all([invoke('update', 'codex'), invoke('update', 'deepseek')]);
  assert.deepEqual(writes.sort(), ['revision_conflict', 'updated']);
  assert.equal(gates.getState().revision, revision + 1);
});
