import assert from 'node:assert/strict';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { once } from 'node:events';
import { makeServer } from '../server.mjs';
import { fixtureAdapter } from '../lib/control/adapters/fixture.mjs';

const prefix = 'agent-dialogue-control-';
const api = '/api/control';

export async function temporaryData() {
  const parent = realpathSync(tmpdir());
  const directory = await mkdtemp(join(parent, prefix));
  return {
    directory,
    async remove() {
      const target = realpathSync(directory);
      if (dirname(target) !== parent || !basename(target).startsWith(prefix)) throw new Error('Unexpected fixture directory');
      await rm(target, { recursive: true, force: true, maxRetries: 2 });
    },
  };
}

export function defaultFixtures() {
  return new Map([
    ['claude-gala', fixtureAdapter('claude-gala', { respond: () => 'Claude fixture 已回复' })],
    ['codex-me', fixtureAdapter('codex-me', { respond: () => 'Codex fixture 已回复' })],
    ['claude-me', fixtureAdapter('claude-me', { status: 'offline', detail: '远端 fixture 离线' })],
    ['codex-gala', fixtureAdapter('codex-gala', { status: 'offline' })],
    ['gemini', fixtureAdapter('gemini', { status: 'missing', detail: '未安装' })],
    ['codex', fixtureAdapter('codex', { status: 'offline' })],
    ['deepseek', fixtureAdapter('deepseek', { status: 'offline' })],
  ]);
}

export async function startFixture(dataRoot, { fixtures = defaultFixtures(), options = {}, ...serverOptions } = {}) {
  // A writable fixture must never check out the developer's actual repository.
  const temporary = dataRoot ?? process.env.AGENT_DIALOGUE_DATA;
  if (temporary && basename(temporary).startsWith(prefix) && dirname(temporary) === realpathSync(tmpdir())) {
    const config = join(temporary, 'control', 'projects.json');
    if (!existsSync(config)) {
      const root = join(temporary, 'fixture-project');
      await mkdir(root, { recursive: true });
      await mkdir(dirname(config), { recursive: true });
      await writeFile(config, JSON.stringify({ schema: 1, projects: [{ id: 'agent-dialogue', root, label: 'AgentDialogue' }] }), { flag: 'wx' });
    }
    options = { worktreeRoot: join(temporary, 'fixture-worktrees'), ...options };
  }
  const control = { fixtures, getCodexQuota: async () => null,
    brocoExecImpl: async () => ({ stdout: JSON.stringify({ runner: { online: true } }) }),
    fetchImpl: async () => { throw new Error('Unexpected GLM request in fixture'); }, ...options };
  if (!control.secretStore && !control.secretDir) {
    const entries = new Map();
    const mask = bytes => bytes.map(byte => byte ^ 0xa5);
    control.secretStore = { read: id => entries.get(id), write: (id, bytes) => entries.set(id, bytes), encrypt: mask, decrypt: mask };
  }
  const server = makeServer({ dataRoot, ...serverOptions, control });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (path, options) => fetch(base + path, options);
  const bootstrap = async () => {
    const response = await request(`${api}/bootstrap`);
    assert.equal(response.status, 200);
    return response.json();
  };
  const write = (path, token, body, { method = 'POST', headers = {} } = {}) => request(api + path, {
    method, headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(token ? { 'X-Control-Token': token } : {}), ...headers },
    body: JSON.stringify(body),
  });
  async function create(token, body = {}) {
    const response = await write('/rooms', token, {
      title: 'Fixture 方案会诊', project: 'agent-dialogue', memberIds: ['claude-gala', 'codex-me'], ...body,
    });
    assert.equal(response.status, 201);
    return (await response.json()).room;
  }
  return { base, request, bootstrap, write, create, close: () => new Promise(resolve => server.close(resolve)) };
}

export async function readStream(base, path, { headers, timeoutMs = 5000 } = {}) {
  const controller = new AbortController();
  const response = await fetch(base + path, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]), headers });
  assert.equal(response.status, 200);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  async function next() {
    while (!buffer.includes('\n\n')) {
      const { value, done } = await reader.read();
      if (done) throw new Error('SSE ended before the next event');
      buffer += value;
    }
    const end = buffer.indexOf('\n\n');
    const lines = buffer.slice(0, end).split('\n');
    buffer = buffer.slice(end + 2);
    const field = name => lines.find(line => line.startsWith(`${name}: `))?.slice(name.length + 2);
    const event = field('event');
    const id = field('id');
    return { event, id: id === undefined ? undefined : Number(id), data: JSON.parse(field('data')) };
  }
  async function until(predicate) {
    for (;;) {
      const frame = await next();
      if (predicate(frame)) return frame;
    }
  }
  return { next, until, close: () => controller.abort() };
}

async function smoke() {
  const fixture = await temporaryData();
  const previousData = process.env.AGENT_DIALOGUE_DATA;
  process.env.AGENT_DIALOGUE_DATA = fixture.directory;
  let wire, stream;
  try {
    wire = await startFixture();
    const { token, quotas, settings, providers, members } = await wire.bootstrap();
    const missing = quotas.accounts.find(account => account.id === 'claude-me');
    assert.equal(missing.status, 'unconfigured');
    assert.equal(missing.windows, undefined);
    assert.deepEqual(settings.defaultMemberIds, ['claude-gala', 'codex-me', 'claude-me', 'gemini']);
    assert.deepEqual(providers.glm, { id: 'glm', configured: false, baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      model: '', models: [], modelsFetchedAt: null, modelEfforts: {} });
    assert.equal(members.find(member => member.id === 'glm').status, 'missing');
    console.log('PASS bootstrap 200：返回 settings，额度文件缺失时订阅数据为空');
    console.log('PASS bootstrap 返回 GLM 公开状态，GLM 不在房间默认名单中');

    const health = await wire.request(`${api}/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).broco, 'online');
    console.log('PASS GET /health 返回 broco 探测结果 online');

    assert.equal((await wire.write('/rooms', undefined, {})).status, 403);
    assert.equal((await wire.write('/rooms', token, {}, { headers: { Origin: 'https://example.invalid' } })).status, 403);
    assert.equal((await wire.write('/rooms', token, {}, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    console.log('PASS 缺少 X-Control-Token、跨站 Origin、跨站 Sec-Fetch-Site 均为 403');

    const patch = await wire.write('/settings', token, { memberOverrides: { 'claude-gala': { model: 'sonnet' } } }, { method: 'PATCH' });
    assert.equal(patch.status, 200);
    const updated = await patch.json();
    assert.equal(updated.settings.memberOverrides['claude-gala'].model, 'sonnet');
    const saved = await wire.write('/settings', token, undefined, { method: 'GET' });
    assert.equal(saved.status, 200);
    assert.deepEqual(await saved.json(), updated);
    console.log('PASS PATCH /settings 200，GET /settings 返回已保存设置');

    const room = await wire.create(token);
    assert.equal(room.autoReview, true);
    assert.equal(room.autoMerge, false);
    console.log('PASS 新建房间默认开启自动审核、关闭自动合入');
    const messages = `/rooms/${room.id}/messages`;
    const unknown = await wire.write(messages, token, { text: '@no-such-member 测试' });
    assert.equal(unknown.status, 400);
    assert.equal((await unknown.json()).code, 'UNKNOWN_MEMBER');
    console.log('PASS 未知成员 400 UNKNOWN_MEMBER');

    stream = await readStream(wire.base, `${api}/rooms/${room.id}/events?after=0`);
    assert.equal((await stream.next()).event, 'hello');
    const response = await wire.write(messages, token, { text: '@claude-gala 测试派单' });
    assert.equal(response.status, 202);
    assert.deepEqual((await response.json()).routed, ['claude-gala']);
    const working = await stream.until(frame => frame.event === 'status' && frame.data.status === 'working');
    const reply = await stream.until(frame => frame.event === 'message' && frame.data.message.role === 'member');
    const idle = await stream.until(frame => frame.event === 'status' && frame.data.status === 'idle');
    assert.equal(reply.data.message.text, 'Claude fixture 已回复');
    assert.ok(working.id < reply.id && reply.id < idle.id);
    console.log('PASS 创建房间 201、派单 202、SSE status / message / status 有序返回');

    const deleted = await wire.write(`/rooms/${room.id}`, token, undefined, { method: 'DELETE' });
    assert.equal(deleted.status, 200);
    assert.deepEqual(await deleted.json(), { deleted: true, id: room.id });
    assert.equal((await stream.next()).event, 'deleted');
    await assert.rejects(stream.next(), /SSE ended/);
    assert.equal((await wire.request(`${api}/rooms/${room.id}`)).status, 404);
    console.log('PASS DELETE 房间 200，SSE 关闭，再次读取为 404');
  } finally {
    stream?.close();
    await wire?.close();
    if (previousData === undefined) delete process.env.AGENT_DIALOGUE_DATA;
    else process.env.AGENT_DIALOGUE_DATA = previousData;
    await fixture.remove();
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await smoke();
