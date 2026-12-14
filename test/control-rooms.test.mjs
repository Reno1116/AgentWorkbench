import assert from 'node:assert/strict';
import { access, appendFile, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createGateStore } from '../lib/gates.mjs';
import { fixtureAdapter } from '../lib/control/adapters/fixture.mjs';
import { defaultFixtures, readStream, startFixture, temporaryData } from '../tools/control-smoke.mjs';

const api = '/api/control';

async function setup(t, options = {}) {
  const temp = await temporaryData();
  let wire = await startFixture(temp.directory, options);
  const streams = new Set();
  async function close() {
    for (const stream of streams) stream.close();
    streams.clear();
    await wire.close();
  }
  t.after(async () => { await close(); await temp.remove(); });
  return {
    directory: temp.directory,
    get wire() { return wire; },
    async restart() { await close(); wire = await startFixture(temp.directory, options); return wire; },
    async stream(room, after = 0, options) {
      const stream = await readStream(wire.base, `${api}/rooms/${room.id}/events?after=${after}`, options);
      streams.add(stream);
      return stream;
    },
  };
}

const done = (stream, id) => stream.until(frame => frame.event === 'status' && frame.data.memberId === id && frame.data.status === 'idle');

test('bootstrap includes all model quotas without blocking on Galax', async t => {
  const { wire } = await setup(t);
  const { quotas } = await wire.bootstrap();
  assert.deepEqual(quotas.accounts.map(account => account.id).sort(), ['claude-gala', 'claude-me', 'codex', 'codex-gala', 'deepseek']);
});

test('room state, sessions and SSE replay survive restarting the control plane', async t => {
  const workspace = await setup(t);
  const { wire, directory } = workspace;
  const { token } = await wire.bootstrap();
  const room = await wire.create(token, { allowMemberWrite: false });
  const events = await workspace.stream(room);
  assert.equal((await events.next()).event, 'hello');
  const result = await wire.write(`/rooms/${room.id}/messages`, token, { text: '@codex-me 敏感审计正文样例' });
  assert.equal(result.status, 202);
  const { seq } = await result.json();
  const user = await events.until(frame => frame.event === 'message' && frame.data.message.role === 'user');
  const reply = await events.until(frame => frame.event === 'message' && frame.data.message.role === 'member');
  const completed = await done(events, 'codex-me');
  assert.equal(user.id, seq);
  assert.equal(reply.data.message.replyTo, user.data.message.id);
  assert.equal(reply.data.message.text, 'Codex fixture 已回复');
  const stored = join(directory, 'control');
  const audit = await readFile(join(stored, 'audit.jsonl'), 'utf8');
  assert.doesNotMatch(audit, /敏感审计正文样例|X-Control-Token/);
  const session = JSON.parse(await readFile(join(stored, 'sessions', `${reply.data.message.sessionId}.json`), 'utf8'));
  assert.equal(session.nativeSessionId, 'fixture-codex-me');
  assert.equal(session.project, room.project);
  await appendFile(join(stored, 'rooms', room.id, 'events.jsonl'), '{"seq":');

  const restarted = await workspace.restart();
  const { rooms, token: refreshed } = await restarted.bootstrap();
  assert.deepEqual(rooms, [room]);
  assert.ok(refreshed !== token);
  assert.equal((await restarted.write('/rooms', token, {})).status, 403);
  const detail = await (await restarted.request(`${api}/rooms/${room.id}`)).json();
  assert.equal(detail.cursor, completed.id);
  assert.deepEqual(detail.messages.map(message => message.role), ['user', 'system', 'member']);
  const replay = await workspace.stream(room, 0, { headers: { 'Last-Event-ID': String(reply.id) } });
  assert.equal((await replay.next()).event, 'hello');
  assert.deepEqual(await replay.next(), completed);
  const requested = await workspace.stream(room, reply.id);
  assert.equal((await requested.next()).event, 'hello');
  assert.deepEqual(await requested.next(), completed);
  for (const cursor of ['-1', 'a', '9007199254740992', `${completed.id + 1}`]) {
    const response = await restarted.request(`${api}/rooms/${room.id}/events?after=${cursor}`);
    assert.equal(response.status, 400);
  }
});

test('single mention, @all, chair routing, and unavailable members stay isolated', async t => {
  let at = Date.now();
  const { wire, stream } = await setup(t, { now: () => at });
  const { token } = await wire.bootstrap();
  const room = await wire.create(token, { memberIds: ['claude-gala', 'codex-me', 'claude-me', 'codex-gala', 'gemini'] });
  assert.equal(room.chair, 'claude-gala');
  const roomPath = `/rooms/${room.id}`;
  const send = body => wire.write(`${roomPath}/messages`, token, body);
  const unknown = await send({ text: '@deepseek 未入房' });
  assert.equal(unknown.status, 400);
  assert.equal((await unknown.json()).code, 'UNKNOWN_MEMBER');
  assert.equal((await send({ text: '@all @不存在 测试' })).status, 400);
  assert.equal((await (await wire.request(api + roomPath)).json()).cursor, 0);
  const events = await stream(room);
  assert.deepEqual((await (await send({ text: '请 @codex-me 单点' })).json()).routed, ['codex-me']);
  await done(events, 'codex-me');
  assert.equal((await send({ text: '两秒内的普通消息' })).status, 429);
  at += 2001;
  assert.deepEqual((await (await send({ text: '普通消息，邮箱 a@example.com' })).json()).routed, ['claude-gala']);
  await done(events, 'claude-gala');
  at += 2001;
  const everyone = await (await send({ text: '@all 一起回应' })).json();
  assert.deepEqual(everyone.routed, ['claude-gala', 'codex-me']);
  assert.deepEqual(everyone.skipped, [
    { memberId: 'claude-me', status: 'offline' }, { memberId: 'codex-gala', status: 'offline' },
    { memberId: 'gemini', status: 'missing' },
  ]);
  const terminal = new Set();
  while (terminal.size < 2) terminal.add((await events.until(frame => frame.event === 'status' && frame.data.status === 'idle')).data.memberId);
  at += 2001;
  const offline = await (await send({ text: '@claude-me 离线' })).json();
  assert.deepEqual(offline.routed, []);
  const detail = await (await wire.request(api + roomPath)).json();
  assert.deepEqual(detail.messages.filter(message => message.role === 'member').map(message => message.memberId).sort(),
    ['claude-gala', 'claude-gala', 'codex-me', 'codex-me']);
});

test('model gate closure returns CHANNEL_CLOSED and does not prevent another mentioned account', async t => {
  const { wire, directory, stream } = await setup(t);
  const { token } = await wire.bootstrap();
  const room = await wire.create(token);
  const gates = createGateStore({ dataRoot: directory });
  gates.setChannel('claude-gala', { enabled: false, expectedRevision: gates.getState().revision });
  const path = `/rooms/${room.id}/messages`;
  const denied = await wire.write(path, token, { text: '@claude-gala 请求' });
  assert.equal(denied.status, 409);
  assert.equal((await denied.json()).code, 'CHANNEL_CLOSED');
  const events = await stream(room);
  const response = await wire.write(path, token, { text: '@all 继续' });
  assert.deepEqual((await response.json()).routed, ['codex-me']);
  await done(events, 'codex-me');
});

test('global concurrency queues the fifth turn, busy members are isolated, and stop cancels queued work', async t => {
  let started = 0;
  let running = 0;
  let peak = 0;
  const fixtures = defaultFixtures();
  const members = ['claude-gala', 'claude-me', 'codex-me', 'glm', 'deepseek', 'gemini'];
  for (const id of members) {
    fixtures.set(id, fixtureAdapter(id, { delayMs: 0, respond: async ({ signal }) => {
      started++;
      running++;
      peak = Math.max(peak, running);
      try { await delay(800, undefined, { signal }); return `fixture ${id}`; }
      finally { running--; }
    } }));
  }
  const { wire, stream } = await setup(t, { fixtures });
  const { token } = await wire.bootstrap();
  const room = await wire.create(token, { memberIds: members });
  const path = `/rooms/${room.id}`;
  const result = await wire.write(`${path}/messages`, token, { text: '@all 并行', mode: 'read_only' });
  assert.equal(result.status, 202);
  assert.equal((await result.json()).routed.length, 6);
  const deletion = await wire.write(path, token, undefined, { method: 'DELETE' });
  assert.equal(deletion.status, 409);
  assert.equal((await deletion.json()).code, 'ROOM_BUSY');
  const repeat = await wire.write(`${path}/messages`, token, { text: '@codex-me 重复请求' });
  assert.equal(repeat.status, 409);
  assert.equal((await repeat.json()).code, 'MEMBER_BUSY');
  const patch = await wire.write(path, token, { memberIds: members.slice(1) }, { method: 'PATCH' });
  assert.equal(patch.status, 409);
  const stop = await wire.write(`${path}/stop`, token, { memberId: members[5] });
  assert.deepEqual(await stop.json(), { stopped: true });
  const events = await stream(room);
  let finished = 0;
  while (finished < 5) {
    const frame = await events.next();
    if (frame.event === 'status' && frame.data.status === 'idle' && !frame.data.code) finished++;
  }
  assert.equal(started, 5);
  assert.equal(peak, 4);
  const archived = await wire.write(path, token, { archived: true }, { method: 'PATCH' });
  assert.equal((await archived.json()).room.archived, true);
  assert.equal((await wire.write(`${path}/messages`, token, { text: '在归档房间发送' })).status, 409);
});

test('room deletion protects queued work even when the room has no running members', async t => {
  const gate = Promise.withResolvers();
  const fixtures = defaultFixtures();
  const ids = ['claude-gala', 'claude-me', 'codex-me', 'gemini'];
  for (const id of ids) fixtures.set(id, fixtureAdapter(id, { delayMs: 0, respond: () => gate.promise }));
  const { wire, stream } = await setup(t, { fixtures });
  try {
    const { token } = await wire.bootstrap();
    const running = await wire.create(token, { memberIds: ids });
    const queued = await wire.create(token);
    assert.equal((await wire.write(`/rooms/${running.id}/messages`, token, { text: '@all 占住四个并发席' })).status, 202);
    const queuedPath = `/rooms/${queued.id}`;
    assert.equal((await wire.write(`${queuedPath}/messages`, token, { text: '@claude-gala 进入队列' })).status, 202);
    const detail = await (await wire.request(api + queuedPath)).json();
    assert.equal(detail.members.find(member => member.id === 'claude-gala').status, 'awaiting');
    const remove = () => wire.write(queuedPath, token, undefined, { method: 'DELETE' });
    const blocked = await remove();
    assert.equal(blocked.status, 409);
    assert.deepEqual(await blocked.json(), { code: 'ROOM_BUSY', error: '当前房间有进行中的回合，请先停止后再删除' });
    assert.deepEqual(await (await wire.write(`${queuedPath}/stop`, token, { memberId: 'claude-gala' })).json(), { stopped: true });
    assert.equal((await remove()).status, 200);
    gate.resolve('fixture 已完成');
    const events = await stream(running);
    const completed = new Set();
    while (completed.size < ids.length) completed.add((await events.until(frame => frame.event === 'status' && frame.data.status === 'idle')).data.memberId);
  } finally { gate.resolve('fixture 已完成'); }
});

test('deleting an idle room purges all its sessions and closes each SSE subscriber', async t => {
  const { wire, directory, stream } = await setup(t);
  const { token } = await wire.bootstrap();
  const room = await wire.create(token, { memberIds: ['claude-gala', 'codex-me', 'deepseek'], allowMemberWrite: false });
  const keep = await wire.create(token, { title: '另一间房', allowMemberWrite: false });
  const path = `/rooms/${room.id}`;
  const events = await stream(room);
  assert.equal((await events.next()).event, 'hello');
  assert.equal((await wire.write(`${path}/messages`, token, { text: '@codex-me 要删除的聊天正文' })).status, 202);
  await done(events, 'codex-me');
  assert.equal((await wire.write(path, token, { memberIds: ['claude-gala', 'deepseek'] }, { method: 'PATCH' })).status, 200);
  const secondaryEvents = await stream(room);
  assert.equal((await secondaryEvents.next()).event, 'hello');
  const otherEvents = await stream(keep);
  assert.equal((await wire.write(`/rooms/${keep.id}/messages`, token, { text: '@codex-me 留下另一间房的记录' })).status, 202);
  await done(otherEvents, 'codex-me');

  const stored = join(directory, 'control');
  const firstSession = `s_${room.id.slice(2)}_codex-me.json`;
  const otherSession = `s_${keep.id.slice(2)}_codex-me.json`;
  assert.deepEqual((await readdir(join(stored, 'sessions'))).sort(), [firstSession, otherSession].sort());
  const removed = await wire.write(path, token, undefined, { method: 'DELETE' });
  assert.equal(removed.status, 200);
  assert.deepEqual(await removed.json(), { deleted: true, id: room.id });
  for (const connection of [events, secondaryEvents]) {
    const terminal = await connection.until(frame => frame.event === 'deleted');
    assert.deepEqual(terminal.data, { id: room.id });
    await assert.rejects(connection.next(), /SSE ended/);
  }
  await assert.rejects(access(join(stored, 'rooms', room.id)), { code: 'ENOENT' });
  assert.deepEqual(await readdir(join(stored, 'sessions')), [otherSession]);
  assert.deepEqual((await wire.bootstrap()).rooms, [keep]);
  assert.equal((await wire.request(api + path)).status, 404);
  assert.equal((await wire.request(`${api}${path}/events`)).status, 404);
  assert.equal((await wire.write(path, token, undefined, { method: 'DELETE' })).status, 404);
  const audit = await readFile(join(stored, 'audit.jsonl'), 'utf8');
  assert.ok(audit.trimEnd().split('\n').map(line => JSON.parse(line)).some(entry => entry.roomId === room.id && entry.action === 'delete' && entry.result === 'deleted'));
  assert.doesNotMatch(audit, /要删除的聊天正文/);
});

test('unreadable quota service and missing or invalid local quota snapshots leave dispatch available', async t => {
  const workspace = await setup(t, { options: { getQuotas: () => { throw new Error('quota fixture'); } } });
  const { wire, directory } = workspace;
  await writeFile(join(directory, 'personal-quota.json'), '{broken');
  const { token, quotas } = await wire.bootstrap();
  assert.deepEqual(quotas.accounts, []);
  const room = await wire.create(token);
  const events = await workspace.stream(room);
  assert.equal((await wire.write(`/rooms/${room.id}/messages`, token, { text: '照常发送' })).status, 202);
  await done(events, 'claude-gala');
});
