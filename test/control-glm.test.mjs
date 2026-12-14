import assert from 'node:assert/strict';
import { access, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixtureAdapter } from '../lib/control/adapters/fixture.mjs';
import { createProviders, providerJson } from '../lib/control/providers.mjs';
import { providerLookup } from '../lib/control/security.mjs';
import { createControlStore } from '../lib/control/store.mjs';
import { defaultFixtures, readStream, startFixture, temporaryData } from '../tools/control-smoke.mjs';

const api = '/api/control';
const path = '/providers/glm';
const modelsPath = `${path}/models`;
const defaultUrl = 'https://open.bigmodel.cn/api/paas/v4';
const firstKey = 'A0X1-fixture-credential-7eQX';
const nextKey = 'A0X1-fixture-credential-V8zb';
const defaultProvider = { id: 'glm', configured: false, baseUrl: defaultUrl, model: '', models: [], modelsFetchedAt: null, modelEfforts: {} };
const mask = bytes => bytes.map(byte => byte ^ 0x8c);
const cipher = { encrypt: mask, decrypt: mask };

test('short provider keys and echoed short prefixes are replaced with a fixed mask', async () => {
  for (const [apiKey, content] of [
    ['X', 'key=X'],
    ['X9aZ', 'key=X9aZ'],
    ['X9aZ2', 'key=X9aZ…'],
    ['X9aZ2Bk7', [{ type: 'text', text: 'X9' }, { type: 'text', text: 'aZ…' }]],
    ['X9aZ2Bk7', 'key=X9aZ2Bk7'],
    ['X9aZ2Bk7', 'key=…2Bk7'],
  ]) {
    const payload = await providerJson(async () => Response.json({ choices: [{ message: { content } }] }), {
      apiKey, baseUrl: defaultUrl, endpoint: 'chat/completions', body: {}, timeoutMs: 3000,
    });
    assert.equal(payload.choices[0].message.content, '***');
  }
});

function noSecrets(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const key of [firstKey, nextKey]) {
    assert.ok(!text.includes(key), 'payload does not contain a full fixture key');
    assert.ok(!text.includes(key.slice(-4)), 'payload does not contain a fixture key suffix');
  }
}

async function json(response, status = 200) {
  const body = await response.text();
  noSecrets(body);
  assert.equal(response.status, status, body);
  return JSON.parse(body);
}

async function setup(t, { fetchImpl, fixtures, secretOptions } = {}) {
  const temp = await temporaryData();
  const dataRoot = join(temp.directory, 'data');
  const secretDir = join(temp.directory, 'secrets');
  const options = { secretDir, cipher, ...secretOptions, ...(fetchImpl && { fetchImpl }) };
  let now = Date.UTC(2026, 11, 9, 5);
  const start = () => startFixture(dataRoot, { options, fixtures, now: () => now });
  let wire = await start();
  const streams = new Set();
  async function close() {
    for (const stream of streams) stream.close();
    streams.clear();
    await wire.close();
  }
  t.after(async () => { await close(); await temp.remove(); });
  return {
    dataRoot, secretDir, control: join(dataRoot, 'control'),
    get wire() { return wire; },
    now: () => now,
    advance(ms = 2001) { now += ms; },
    async restart() { await close(); wire = await start(); },
    patch: (token, value) => wire.write(path, token, value, { method: 'PATCH' }),
    create: token => wire.create(token, { allowMemberWrite: false, memberIds: ['glm', 'claude-gala'], chair: 'claude-gala' }),
    async stream(room) {
      const stream = await readStream(wire.base, `${api}/rooms/${room.id}/events`);
      streams.add(stream);
      return stream;
    },
  };
}

async function terminalFrames(stream, ids) {
  const waiting = new Set(ids);
  const frames = [];
  while (waiting.size) {
    const frame = await stream.next();
    noSecrets(frame);
    frames.push(frame);
    if (frame.event === 'status' && ['idle', 'error', 'offline'].includes(frame.data.status)) waiting.delete(frame.data.memberId);
  }
  return frames;
}

async function send(ws, token, room, stream, text, { mentions = ['glm'], replyTo } = {}) {
  ws.advance();
  const result = await json(await ws.wire.write(`/rooms/${room.id}/messages`, token, { text, mentions, replyTo }), 202);
  assert.deepEqual(result.routed, mentions);
  return { id: `m_${result.seq}`, frames: await terminalFrames(stream, mentions) };
}

const memberReplies = frames => frames.filter(frame => frame.event === 'message' && frame.data.message.role === 'member')
  .map(frame => frame.data.message);
const completion = content => Response.json({ choices: [{ message: { content } }] });

test('provider routes validate, encrypt separately and project only public GLM state', async t => {
  const calls = [];
  const ws = await setup(t, { fetchImpl: async (url, init) => {
    calls.push({ url, init });
    return Response.json({ data: [{ id: 'glm-b' }, { id: 'glm-a' }] });
  } });
  const { wire } = ws;
  const metadata = join(ws.control, 'providers', 'glm.json');
  const secret = join(ws.secretDir, 'glm.key');
  const boot = await json(await wire.request(`${api}/bootstrap`));
  const { token } = boot;
  assert.deepEqual(boot.providers.glm, defaultProvider);
  assert.ok(!boot.settings.defaultMemberIds.includes('glm'));
  const seat = boot.members.find(member => member.id === 'glm');
  assert.equal(seat.status, 'missing');
  assert.match(seat.detail, /未配置 API Key/);
  assert.deepEqual(seat.capabilities, ['read', 'write', 'review']);
  assert.deepEqual(seat.supportedEfforts, ['low', 'high', 'max']);
  assert.equal(seat.steerKind, 'queue');
  await assert.rejects(access(secret), { code: 'ENOENT' });
  const get = (key = token, headers) => wire.write(path, key, undefined, { method: 'GET', headers });
  assert.equal((await get('')).status, 403);
  assert.equal((await get(token, { Origin: 'https://cross-origin.example' })).status, 403);
  assert.equal((await wire.write(path, '', { model: 'fixture' }, { method: 'PATCH' })).status, 403);
  assert.equal((await wire.write(modelsPath, token, {}, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await wire.write(modelsPath, '', {})).status, 403);
  assert.deepEqual(await json(await get()), { provider: defaultProvider });
  assert.equal((await json(await wire.write(modelsPath, token, {}), 400)).code, 'PROVIDER_UNCONFIGURED');
  for (const patch of [{ apiKey: null }, { apiKey: '' }, { apiKey: `\n${firstKey}` }, { apiKey: `${firstKey}\x7f` },
    { apiKey: 'x'.repeat(513) }, { apiKey: firstKey, clearKey: true }, { clearKey: 'true' }, { model: 'glm x' },
    { model: 'glm\n' }, { model: 'x'.repeat(65) }, { model: 'glm', secret: firstKey }]) {
    assert.equal((await json(await ws.patch(token, patch), 400)).code, 'INVALID_INPUT');
  }
  assert.deepEqual(await json(await ws.patch(token, { apiKey: ` ${firstKey} ` })), { provider: { ...defaultProvider, configured: true } });
  const withoutModel = (await wire.bootstrap()).members.find(member => member.id === 'glm');
  assert.equal(withoutModel.status, 'missing');
  assert.match(withoutModel.detail, /未选定模型/);
  const encrypted = await readFile(secret);
  noSecrets(encrypted.toString('latin1'));
  assert.deepEqual(await readdir(ws.secretDir), ['glm.key']);
  const configured = await json(await ws.patch(token, { model: 'z-ai/glm-4.7', baseUrl: `${defaultUrl}///` }));
  const ready = await json(await wire.request(`${api}/bootstrap`));
  assert.deepEqual(ready.providers.glm, configured.provider);
  assert.equal(ready.members.find(member => member.id === 'glm').available, true);
  assert.deepEqual(await readFile(secret), encrypted);
  assert.equal(calls.length, 0, 'probe does not call the network');

  const pulled = await json(await wire.write(modelsPath, token, {}));
  assert.deepEqual(pulled.provider.models, ['glm-a', 'glm-b']);
  assert.equal(calls[0].url, `${defaultUrl}/models`);
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${firstKey}`);
  const stored = await readFile(metadata, 'utf8');
  noSecrets(stored);
  assert.deepEqual(JSON.parse(stored), { schema: 1, baseUrl: defaultUrl, model: 'z-ai/glm-4.7', models: ['glm-a', 'glm-b'],
    modelsFetchedAt: new Date(ws.now()).toISOString(), channelEpoch: 1, channelChangedAt: null, modelEfforts: {}, modelEffortDefaults: {} });
  const change = { baseUrl: 'http://127.0.0.1:9240/relay/' };
  const denied = await json(await ws.patch(token, change), 400);
  assert.equal(denied.code, 'INVALID_INPUT');
  assert.equal(denied.error, '切换接口地址时请重新输入该渠道的 API Key 或先清除旧 Key');
  assert.equal(await readFile(metadata, 'utf8'), stored);
  assert.deepEqual(await readFile(secret), encrypted);

  ws.advance();
  const switched = await json(await ws.patch(token, { ...change, apiKey: nextKey }));
  assert.deepEqual(switched.provider, { ...configured.provider, baseUrl: 'http://127.0.0.1:9240/relay' });
  assert.notDeepEqual(await readFile(secret), encrypted);
  const storedSwitch = JSON.parse(await readFile(metadata, 'utf8'));
  assert.equal(storedSwitch.channelEpoch, 2);
  assert.equal(storedSwitch.channelChangedAt, new Date(ws.now()).toISOString());
  await json(await wire.write(modelsPath, token, {}));
  assert.equal(calls[1].url, 'http://127.0.0.1:9240/relay/models');
  assert.equal(calls[1].init.headers.Authorization, `Bearer ${nextKey}`);

  const cleared = await json(await ws.patch(token, { baseUrl: defaultUrl, clearKey: true, model: '' }));
  assert.deepEqual(cleared.provider, defaultProvider);
  await assert.rejects(access(secret), { code: 'ENOENT' });
  assert.deepEqual((await readdir(join(ws.control, 'providers'))).sort(), ['deepseek.json', 'gala.json', 'glm.json']);
  const audit = await readFile(join(ws.control, 'audit.jsonl'), 'utf8');
  noSecrets(audit);
  assert.equal(audit.trim().split('\n').length, 4);
  assert.ok(audit.trim().split('\n').every(line => JSON.parse(line).action === 'provider-config'));
});

test('GLM settings and room overrides save low, high and max and reject medium', async t => {
  const ws = await setup(t);
  const { wire } = ws;
  const { token } = await wire.bootstrap();
  const room = await ws.create(token);
  const roomPath = `/rooms/${room.id}`;
  const save = (path, field, effort) => wire.write(path, token, { [field]: { glm: { model: 'glm-5.4', effort } } }, { method: 'PATCH' });

  for (const effort of ['low', 'high', 'max']) {
    const { settings } = await json(await save('/settings', 'memberOverrides', effort));
    assert.equal(settings.memberOverrides.glm.effort, effort);
    const { room: updated } = await json(await save(roomPath, 'memberModels', effort));
    assert.equal(updated.memberModels.glm.effort, effort);
  }
  assert.equal((await json(await save('/settings', 'memberOverrides', 'medium'), 400)).code, 'INVALID_INPUT');
  assert.equal((await json(await save(roomPath, 'memberModels', 'medium'), 400)).code, 'INVALID_INPUT');
  assert.equal((await wire.bootstrap()).settings.memberOverrides.glm.effort, 'max');
  const { room: persisted } = await json(await wire.request(api + roomPath));
  assert.equal(persisted.memberModels.glm.effort, 'max');
});

test('Base URL validation blocks private and ambiguous addresses and DNS uses only permitted answers', async t => {
  const ws = await setup(t);
  const { token } = await ws.wire.bootstrap();
  for (const baseUrl of [
    '', 'open.bigmodel.cn', 'file:///api', 'ftp://public.example/v4', 'https:///public.example', 'https://user:pass@public.example',
    'https://@public.example', 'https://public.example/v4?', 'https://public.example/v4#', 'https://pub\nlic.example/v4',
    'https://public.example/v4\x85', 'https://public.example\\v4', 'http://public.example', 'http://127.1', 'http://0x7f000001',
    'http://[::1]', 'https://localhost', 'https://127.0.0.1', 'https://10.0.0.1', 'https://172.16.0.1', 'https://172.31.255.1',
    'https://192.168.0.10', 'https://169.254.169.254', 'https://0.3.0.1', 'https://100.64.0.1', 'https://100.127.255.255',
    'https://0xc0a80001', 'https://2852039166', 'https://[::]', 'https://[::1]', 'https://[fc00::5]', 'https://[fd12::5]',
    'https://[fe80::1]', 'https://[::ffff:10.1.2.3]', 'https://[::ffff:169.254.169.254]', 'https://[64:ff9b::a00:1]',
    'https://storage.local', 'https://metadata.google.internal.', 'https://api.localhost', 'https://intranet',
  ]) {
    const response = await ws.patch(token, { baseUrl });
    assert.equal(response.status, 400, baseUrl);
    assert.equal((await response.json()).code, 'INVALID_INPUT');
  }
  for (const [baseUrl, normalized] of [
    [' HTTPS://API.Example.Test:443/v4/// ', 'https://api.example.test/v4'], ['https://8.8.8.8', 'https://8.8.8.8'],
    ['https://[2606:4700:4700::1111]', 'https://[2606:4700:4700::1111]'], ['https://[::ffff:8.8.8.8]', 'https://[::ffff:808:808]'],
    ['http://LOCALHOST:9090/api/', 'http://localhost:9090/api'], ['http://127.0.0.1:80/', 'http://127.0.0.1'],
  ]) assert.equal((await json(await ws.patch(token, { baseUrl }))).provider.baseUrl, normalized);

  const lookup = (local, addresses, all = true) => new Promise((resolve, reject) => {
    providerLookup(local, (_hostname, options, callback) => {
      assert.equal(options.all, true);
      callback(null, addresses);
    })('fixture.example', { all }, (error, result, family) => error ? reject(error) : resolve(family ? [result, family] : result));
  });
  const publicAddress = { address: '8.8.8.8', family: 4 };
  const privateAddress = { address: '::ffff:a9fe:a9fe', family: 6 };
  assert.deepEqual(await lookup(false, [publicAddress], false), ['8.8.8.8', 4]);
  await assert.rejects(lookup(false, [privateAddress]));
  await assert.rejects(lookup(false, [publicAddress, privateAddress]));
  await assert.rejects(lookup(true, [publicAddress]));
  const loopback = [{ address: '::1', family: 6 }, { address: '127.0.0.1', family: 4 }];
  assert.deepEqual(await lookup(true, loopback), loopback);
});

test('model list caps and deduplicates ids, throttles requests and keeps manual entry on every failure', async t => {
  const choices = Array.from({ length: 205 }, (_, index) => ({ id: `glm-${String(index).padStart(3, '0')}` }));
  const calls = [];
  let respond = () => Response.json({ data: [...choices.toReversed(), choices[0], { id: '' }, { id: 'bad id' },
    { id: 4 }, { id: firstKey }, { id: firstKey.slice(0, 4) }, { id: firstKey.slice(-4) }, null] });
  const ws = await setup(t, { fetchImpl: (url, init) => { calls.push({ url, init }); return respond(); } });
  const { token } = await ws.wire.bootstrap();
  const pull = () => ws.wire.write(modelsPath, token, {});
  await json(await ws.patch(token, { apiKey: firstKey }));
  assert.equal((await ws.wire.write(modelsPath, token, { apiKey: nextKey })).status, 400);
  const result = await json(await pull());
  assert.equal(result.fetchedCount, 200);
  assert.deepEqual(result.provider.models, choices.slice(0, 200).map(({ id }) => id));
  assert.deepEqual((await ws.wire.bootstrap()).members.find(member => member.id === 'glm').supportedModels, result.provider.models);
  ws.advance(1999);
  assert.equal((await json(await pull(), 429)).code, 'PROVIDER_RATE_LIMIT');
  assert.equal(calls.length, 1);

  const echo = { error: firstKey };
  const failures = [
    ...[401, 403, 429, 404, 405].map(status => [() => Response.json(echo, { status }), status,
      status === 429 ? 'PROVIDER_RATE_LIMIT' : status < 404 ? 'PROVIDER_AUTH' : 'PROVIDER_MODELS_UNSUPPORTED']),
    [() => { throw new TypeError(firstKey); }, 502, 'PROVIDER_MODELS_FAILED'],
    [() => new Response(firstKey), 502, 'PROVIDER_MODELS_FAILED'],
    [() => Response.json(echo), 502, 'PROVIDER_MODELS_FAILED'],
    [() => Response.json({ data: [], padding: 'x'.repeat(512 * 1024) }), 502, 'PROVIDER_MODELS_FAILED'],
    ...[300, 301, 302, 303, 304, 305, 307, 308, 399].map(status => [
      () => new Response(null, { status, headers: { Location: 'http://169.254.169.254/models' } }), 502, 'PROVIDER_MODELS_FAILED']),
    [() => ({ status: 200, redirected: true }), 502, 'PROVIDER_MODELS_FAILED'],
  ];
  for (const [index, [reply, status, code]] of failures.entries()) {
    ws.advance(2000);
    respond = reply;
    assert.equal((await json(await pull(), status)).code, code);
    const { provider } = await json(await ws.patch(token, { model: `manual/glm-${index}` }));
    assert.equal(provider.model, `manual/glm-${index}`);
    assert.deepEqual(provider.models, result.provider.models);
    assert.equal(provider.modelsFetchedAt, result.provider.modelsFetchedAt);
  }
  const originalTimeout = AbortSignal.timeout;
  const deadline = new AbortController();
  const entered = Promise.withResolvers();
  t.mock.method(AbortSignal, 'timeout', ms => ms === 10_000 ? deadline.signal : originalTimeout(ms));
  respond = () => { entered.resolve(); return new Promise(() => {}); };
  ws.advance();
  const pending = pull();
  await entered.promise;
  deadline.abort(new DOMException('fixture deadline', 'TimeoutError'));
  assert.equal((await json(await pending, 502)).code, 'PROVIDER_MODELS_FAILED');
  assert.equal(calls.length, failures.length + 2);
  for (const { url, init } of calls) {
    assert.equal(url, `${defaultUrl}/models`);
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.Authorization, `Bearer ${firstKey}`);
  }
});

test('a pending model pull cannot publish results after a channel switch', async t => {
  const entered = Promise.withResolvers();
  const upstream = Promise.withResolvers();
  const ws = await setup(t, { fetchImpl: () => { entered.resolve(); return upstream.promise; } });
  t.after(() => upstream.resolve(Response.json({ data: [] })));
  const { token } = await ws.wire.bootstrap();
  await json(await ws.patch(token, { apiKey: firstKey, model: 'glm-first' }));
  const pending = ws.wire.write(modelsPath, token, {});
  try {
    await entered.promise;
    ws.advance();
    assert.equal((await json(await ws.wire.write(modelsPath, token, {}), 429)).code, 'PROVIDER_RATE_LIMIT');
    await json(await ws.patch(token, { baseUrl: 'https://replacement.example/v4', apiKey: nextKey }));
  } finally { upstream.resolve(Response.json({ data: [{ id: 'stale-model' }] })); }
  assert.equal((await json(await pending, 409)).code, 'PROVIDER_CHANGED');
  assert.deepEqual((await ws.wire.bootstrap()).providers.glm.models, []);
});

test('a GLM turn shares completed room chat, survives restart and isolates rooms and changed channels', async t => {
  const requests = [];
  const delayed = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const fixtures = defaultFixtures();
  fixtures.set('claude-gala', {
    ...fixtures.get('claude-gala'),
    async *dispatch({ prompt }) {
      yield { type: 'message', text: '排除这段未完成内容', partial: true };
      yield { type: 'message', text: `成员观点 ${prompt}` };
    },
  });
  const ws = await setup(t, { fixtures, fetchImpl: (url, init) => {
    const body = JSON.parse(init.body);
    requests.push({ url, init, body });
    if (body.messages.at(-1).content === '旧渠道延迟轮') { entered.resolve(); return delayed.promise; }
    return requests.length === 1 ? completion([{ type: 'text', text: 'GLM ' }, { type: 'text', text: '首轮答复' }])
      : completion(`GLM 第 ${requests.length} 轮答复`);
  } });
  let { token } = await ws.wire.bootstrap();
  await json(await ws.patch(token, { apiKey: firstKey, model: 'provider/glm-a' }));
  const room = await ws.create(token);
  const secondRoom = await ws.create(token);
  let stream = await ws.stream(room);
  const first = await send(ws, token, room, stream, '旧渠道首轮');
  assert.equal(memberReplies(first.frames)[0].text, 'GLM 首轮答复');
  const peer = await send(ws, token, room, stream, '请另一成员评审', { mentions: ['claude-gala'] });
  const peerReply = memberReplies(peer.frames).find(reply => !reply.partial);
  await send(ws, token, room, stream, '需要补充什么', { replyTo: peerReply.id });
  assert.match(requests[1].body.messages[0].content, /只读分析.*发言者/);
  assert.deepEqual(requests[1].body.messages.slice(1), [
    { role: 'user', content: '旧渠道首轮' }, { role: 'assistant', content: 'GLM 首轮答复' }, { role: 'user', content: '请另一成员评审' },
    { role: 'user', content: '[房间成员 Claude · gala 回复]:\n成员观点 请另一成员评审' },
    { role: 'user', content: '引用的房间消息（供参考）：\n成员观点 请另一成员评审\n\n本轮消息：\n需要补充什么' },
  ]);
  assert.deepEqual(Object.keys(requests[1].body).sort(), ['messages', 'model', 'stream']);
  assert.equal(requests[1].body.model, 'provider/glm-a');
  await send(ws, token, secondRoom, await ws.stream(secondRoom), '独立房间');
  assert.deepEqual(requests[2].body.messages.slice(1), [{ role: 'user', content: '独立房间' }]);

  await ws.restart();
  ({ token } = await ws.wire.bootstrap());
  stream = await ws.stream(room);
  const replay = memberReplies(await terminalFrames(stream, ['glm']));
  assert.equal(replay[0].text, 'GLM 首轮答复');
  await terminalFrames(stream, ['claude-gala']);
  await terminalFrames(stream, ['glm']);
  await send(ws, token, room, stream, '重启后继续');
  const reconstructed = requests[3].body.messages.map(({ content }) => content);
  assert.ok(reconstructed.includes('旧渠道首轮'));
  assert.ok(reconstructed.includes('GLM 第 2 轮答复'));
  assert.ok(!reconstructed.includes('独立房间'));

  ws.advance();
  await json(await ws.wire.write(`/rooms/${room.id}/messages`, token, { text: '旧渠道延迟轮', mentions: ['glm'] }), 202);
  try {
    await entered.promise;
    ws.advance();
    await json(await ws.patch(token, { baseUrl: 'https://replacement.example/v4/', apiKey: nextKey }));
  } finally { delayed.resolve(completion('旧渠道延迟答复')); }
  const oldReply = memberReplies(await terminalFrames(stream, ['glm']))[0];
  await send(ws, token, room, stream, '切换后继续', { replyTo: oldReply.id });
  assert.deepEqual(requests[5].body.messages.slice(1), [{ role: 'user', content: '切换后继续' }]);
  assert.equal(requests[5].url, 'https://replacement.example/v4/chat/completions');
  assert.equal(requests[5].init.headers.Authorization, `Bearer ${nextKey}`);
  await send(ws, token, room, stream, '保留新渠道上下文');
  assert.deepEqual(requests[6].body.messages.slice(1), [
    { role: 'user', content: '切换后继续' }, { role: 'assistant', content: 'GLM 第 6 轮答复' }, { role: 'user', content: '保留新渠道上下文' },
  ]);
  for (const { init } of requests) {
    assert.equal(init.redirect, 'error');
    assert.equal(init.method, 'POST');
    assert.equal(init.headers['Content-Type'], 'application/json');
  }
});

test('room history retains at most the newest 24 messages and 24000 characters', async t => {
  const chats = [];
  const ws = await setup(t, { fetchImpl: (_url, init) => {
    chats.push(JSON.parse(init.body).messages.slice(1, -1));
    return completion('fixture answer');
  } });
  const { token } = await ws.wire.bootstrap();
  await json(await ws.patch(token, { apiKey: firstKey, model: 'glm' }));
  const log = createControlStore(ws.dataRoot, ws.now);
  for (const [count, length, limit] of [[30, 10, 24], [9, 5000, 4], [5, 6000, 4]]) {
    const room = await ws.create(token);
    const samples = Array.from({ length: count }, (_, i) => String(i).padEnd(length, '字'));
    log.log(room.id, samples.map(text => ({ type: 'message', role: 'user', kind: 'chat', text })));
    await send(ws, token, room, await ws.stream(room), 'next turn');
    assert.deepEqual(chats.at(-1).map(({ content }) => content), samples.slice(-limit));
    assert.ok(chats.at(-1).reduce((total, { content }) => total + content.length, 0) <= 24_000);
  }
});

test('GLM failures and cancellation stay per member, attempt one request and never leak upstream content', async t => {
  const requests = [];
  let peerCalls = 0;
  let response;
  let entered;
  const fixtures = defaultFixtures();
  fixtures.set('claude-gala', fixtureAdapter('claude-gala', { respond: () => { peerCalls++; return '另一成员照常回复'; } }));
  const ws = await setup(t, { fixtures, fetchImpl: (url, init) => {
    requests.push({ url, init });
    entered?.resolve(init.signal);
    return response();
  } });
  const originalTimeout = AbortSignal.timeout;
  let upstreamTimeout;
  t.mock.method(AbortSignal, 'timeout', ms => (ms === 120_000 && upstreamTimeout ? upstreamTimeout.signal : originalTimeout(ms)));
  const { token } = await ws.wire.bootstrap();
  await json(await ws.patch(token, { apiKey: firstKey, model: 'fixture-model' }));
  const room = await ws.create(token);
  const stream = await ws.stream(room);
  const failures = [
    ['PROVIDER_AUTH', () => Response.json({ error: firstKey }, { status: 401 })],
    ['PROVIDER_AUTH', () => Response.json({ error: firstKey }, { status: 403 })],
    ['PROVIDER_RATE_LIMIT', () => Response.json({ error: firstKey }, { status: 429 })],
    ['PROVIDER_UNREACHABLE', () => { throw new TypeError(firstKey); }],
    ['PROVIDER_TIMEOUT', () => { throw new DOMException(firstKey, 'AbortError'); }],
    ['PROVIDER_TIMEOUT', () => new Promise(() => {}), 'timeout'],
    ['CANCELLED', () => new Promise(() => {}), 'stop'],
    ['ADAPTER_ERROR', () => Response.redirect('http://169.254.169.254/latest', 307)],
    ['ADAPTER_ERROR', () => completion('x'.repeat(512 * 1024))],
    ['ADAPTER_ERROR', () => new Response(firstKey)],
  ];
  for (const [index, [code, respond, action]] of failures.entries()) {
    ws.advance();
    response = respond;
    entered = Promise.withResolvers();
    upstreamTimeout = action === 'timeout' ? new AbortController() : undefined;
    const route = `/rooms/${room.id}`;
    await json(await ws.wire.write(`${route}/messages`, token, { text: '全员一轮', mentions: ['all'] }), 202);
    const signal = await entered.promise;
    if (action === 'timeout') upstreamTimeout.abort(new DOMException('fixture deadline', 'TimeoutError'));
    if (action === 'stop') assert.deepEqual(await json(await ws.wire.write(`${route}/stop`, token, { memberId: 'glm' })), { stopped: true });
    const frames = await terminalFrames(stream, ['glm', 'claude-gala']);
    assert.equal(signal.aborted, Boolean(action));
    assert.deepEqual(memberReplies(frames).map(({ memberId }) => memberId), ['claude-gala']);
    assert.equal(frames.find(frame => frame.event === 'error')?.data.code, code);
    assert.equal(frames.find(frame => frame.event === 'error')?.data.memberId, 'glm');
    const state = frames.find(frame => frame.event === 'status' && frame.data.code === code);
    assert.equal(state.data.status, code === 'CANCELLED' ? 'idle' : 'error');
    assert.equal(requests.length, index + 1);
    assert.equal(peerCalls, index + 1);
  }
  entered = undefined;
  response = () => Response.json({ error: firstKey }, { status: 429 });
  const single = await send(ws, token, room, stream, '只点名 GLM');
  assert.equal(single.frames.find(frame => frame.event === 'error')?.data.code, 'PROVIDER_RATE_LIMIT');
  assert.equal(peerCalls, failures.length, 'GLM failure never falls back to the chair');
  response = () => completion([{ type: 'text', text: `回显 ${firstKey.slice(0, -4)}` },
    { type: 'text', text: `${firstKey.slice(-4)} / ${firstKey.slice(-4)}` }]);
  const safe = await send(ws, token, room, stream, '测试成功响应脱敏');
  assert.match(memberReplies(safe.frames)[0].text, /凭据已隐藏/);
  assert.equal(requests.length, failures.length + 2);
  const { messages } = await json(await ws.wire.request(`${api}/rooms/${room.id}`));
  assert.ok(messages.some(message => message.memberId === 'glm'));
  noSecrets(await readFile(join(ws.control, 'rooms', room.id, 'events.jsonl'), 'utf8'));
  const audit = await readFile(join(ws.control, 'audit.jsonl'), 'utf8');
  noSecrets(audit);
  const started = audit.trim().split('\n').map(line => JSON.parse(line))
    .filter(row => row.memberId === 'glm' && row.result === 'started');
  assert.equal(started.length, requests.length);
  for (const row of started) assert.deepEqual(row.argvSanitized, ['glm', 'POST', 'chat/completions']);
});

test('old adapter catalogs receive the enabled GLM built-in and preserve saved entries', async t => {
  const ws = await setup(t);
  await mkdir(ws.control, { recursive: true });
  const file = join(ws.control, 'adapters.json');
  const saved = { id: 'claude-gala', enabled: false, label: '已存成员名称' };
  const old = JSON.stringify({ schema: 1, members: [saved] });
  await writeFile(file, old);
  const boot = await ws.wire.bootstrap();
  assert.equal(boot.members.find(member => member.id === 'glm').enabled, true);
  assert.equal(boot.members.find(member => member.id === 'claude-gala').enabled, false);
  assert.equal(boot.members.find(member => member.id === 'claude-gala').label, saved.label);
  const migrated = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(migrated.schema, 2);
  assert.deepEqual(migrated.members.find(member => member.id === saved.id), saved);
  assert.equal(migrated.members.find(member => member.id === 'glm').enabled, true);
  await writeFile(file, JSON.stringify({ schema: 1, members: [saved, { id: 'glm', enabled: false, label: '自定义 GLM' }] }));
  const existing = (await ws.wire.bootstrap()).members.find(member => member.id === 'glm');
  assert.equal(existing.enabled, false);
  assert.equal(existing.label, '自定义 GLM');
});

test('a failed metadata write restores encrypted credentials and a mismatched channel cannot use them', async t => {
  const ws = await setup(t);
  const store = createControlStore(ws.dataRoot, ws.now);
  let failed = false;
  const providers = createProviders({ ...store, saveProvider(id, value) {
    if (failed) throw new Error('fixture disk failure');
    store.saveProvider(id, value);
  } }, { secretDir: ws.secretDir, cipher, now: ws.now });
  await providers.update('glm', { model: 'fixture', apiKey: firstKey });
  const before = await readFile(join(ws.secretDir, 'glm.key'));
  failed = true;
  await assert.rejects(providers.update('glm', { baseUrl: 'https://replacement.example', apiKey: nextKey }), /fixture disk failure/);
  assert.deepEqual(await readFile(join(ws.secretDir, 'glm.key')), before);
  assert.equal((await providers.load('glm')).baseUrl, defaultUrl);
  assert.equal((await providers.load('glm')).apiKey, firstKey);

  const state = JSON.parse(await readFile(join(ws.control, 'providers', 'glm.json'), 'utf8'));
  store.saveProvider('glm', { ...state, baseUrl: 'https://replacement.example', channelEpoch: 2, channelChangedAt: store.at() });
  assert.equal((await providers.publicState('glm')).configured, false);
  assert.equal((await providers.load('glm')).apiKey, undefined);
});
