import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { readStream, startFixture, temporaryData } from '../tools/control-smoke.mjs';

const baseUrl = 'https://example.com/v1';
const key = 'draft-fixture-8765';
const createBody = { label: 'Fixture channel', protocol: 'anthropic', templateId: 'anthropic', baseUrl,
  authMode: 'stored', apiKey: key, model: 'claude-fixture', effort: 'medium' };

async function setup(t, options = {}) {
  const temp = await temporaryData();
  const wire = await startFixture(temp.directory, options);
  t.after(async () => { await wire.close(); await temp.remove(); });
  const boot = await wire.bootstrap();
  return {
    wire, boot, root: join(temp.directory, 'control'),
    request: async (method, path, body, status, token = boot.token) => {
      const response = await wire.write(path, token, body, { method,
        headers: method === 'DELETE' ? { 'Content-Type': 'application/json' } : {} });
      const data = await response.json();
      assert.equal(response.status, status, JSON.stringify(data));
      assert.doesNotMatch(JSON.stringify(data), /draft-fixture|8765/);
      return data;
    },
  };
}

test('member discovery, validation, credentials, builtins and deletion cascade', async t => {
  const secrets = new Map();
  let failEncrypt = false;
  const fetchImpl = async () => Response.json({ content: [{ type: 'text', text: 'fixture reply' }] });
  let clock = Date.now();
  const { wire, boot, root, request } = await setup(t, { now: () => clock, options: { fetchImpl, secretStore: {
    read: id => secrets.get(id), write: (id, bytes) => secrets.set(id, bytes),
    encrypt(bytes) { if (failEncrypt) throw new Error('encrypt failure'); return bytes.map(byte => byte ^ 0xa5); },
    decrypt: bytes => bytes.map(byte => byte ^ 0xa5),
  } } });
  const discovery = await request('GET', '/members', undefined, 200, '');
  assert.deepEqual(discovery.members, boot.members);
  const { templates } = await request('GET', '/member-templates', undefined, 200, '');
  assert.equal(templates.length, 9);
  assert.deepEqual(templates, boot.memberTemplates);
  assert.equal((await request('POST', '/members', createBody, 403, '')).code, 'INVALID_CONTROL_TOKEN');
  for (const [patch, status, code] of [
    [{ extra: true }, 400, 'INVALID_FIELD'], [{ model: 'bad model' }, 400, 'INVALID_FIELD'],
    [{ label: 'DEEPSEEK' }, 409, 'LABEL_CONFLICT'], [{ baseUrl: 'https://127.0.0.1' }, 422, 'BASEURL_REJECTED'],
    [{ apiKey: undefined }, 400, 'KEY_REQUIRED'],
  ]) assert.equal((await request('POST', '/members', { ...createBody, ...patch }, status)).code, code);
  failEncrypt = true;
  await request('POST', '/members', createBody, 503);
  assert.deepEqual((await request('GET', '/members', undefined, 200)).tombstones, {});
  failEncrypt = false;

  const { member } = await request('POST', '/members', createBody, 201);
  const { id } = member;
  const path = '/members/' + id;
  assert.equal(member.configState, 'configured');
  assert.equal((await request('PATCH', path, { label: 'deepseek' }, 409)).code, 'LABEL_CONFLICT');
  assert.equal((await request('PATCH', path, { baseUrl: 'https://elsewhere.example/v1' }, 400)).code, 'KEY_REQUIRED');
  assert.equal((await request('PATCH', path, { baseUrl: 'http://elsewhere.example' }, 422)).code, 'BASEURL_REJECTED');
  assert.equal((await request('PATCH', '/members/claude-me', { apiKey: key }, 400)).code, 'FIELD_NOT_ALLOWED');
  assert.equal((await request('PATCH', '/members/claude-me', { label: 'Other' }, 400)).code, 'FIELD_NOT_ALLOWED');
  assert.equal((await request('DELETE', '/members/claude-me/key', undefined, 400)).code, 'FIELD_NOT_ALLOWED');
  assert.equal((await request('DELETE', '/members/claude-me', undefined, 409)).code, 'BUILTIN_NOT_DELETABLE');
  const adapters = join(root, 'adapters.json');
  const beforeAdapters = JSON.parse(await readFile(adapters, 'utf8'));
  const toggle = await request('PATCH', '/members/claude-me', { enabled: false }, 200);
  assert.equal(toggle.member.enabled, false);
  beforeAdapters.members.find(entry => entry.id === 'claude-me').enabled = false;
  assert.deepEqual(JSON.parse(await readFile(adapters, 'utf8')), beforeAdapters);

  const builtinApi = await request('PATCH', '/members/deepseek', { model: 'deepseek-fixture', apiKey: key, effort: 'high' }, 200);
  assert.equal(builtinApi.member.configState, 'configured');
  assert.equal((await request('DELETE', '/members/deepseek/key', undefined, 200)).member.configState, 'unconfigured');
  const cleared = await request('DELETE', path + '/key', undefined, 200);
  assert.equal(cleared.member.configState, 'unconfigured');
  assert.equal(secrets.get(id), undefined);
  await request('PATCH', path, { apiKey: key }, 200);
  const env = 'AGENT_DIALOGUE_T2_FIXTURE_KEY';
  const previous = process.env[env];
  process.env[env] = 'environment-fixture-1234';
  t.after(() => { if (previous === undefined) delete process.env[env]; else process.env[env] = previous; });
  const envMember = await request('PATCH', path, { authMode: 'env', apiKeyEnv: env }, 200);
  assert.equal(envMember.member.configState, 'configured');
  const envCleared = await request('DELETE', path + '/key', undefined, 200);
  assert.equal(envCleared.member.configState, 'unconfigured');
  const envRestored = await request('PATCH', path, { apiKeyEnv: env }, 200);
  assert.equal(envRestored.member.configState, 'configured');
  assert.equal(secrets.get(id), undefined);
  assert.equal((await request('PATCH', path, { authMode: 'stored' }, 400)).code, 'KEY_REQUIRED');
  await request('PATCH', path, { authMode: 'stored', apiKey: key }, 200);
  const room = await wire.create(boot.token, { memberIds: [id, 'codex-me'], chair: id });
  await request('PATCH', '/settings', {
    defaultMemberIds: [id, 'codex-me'], defaultChair: id,
    memberOverrides: { [id]: { model: 'claude-fixture' } },
    memberProfiles: { [id]: { name: '历史显示名' } },
  }, 200);
  const stream = await readStream(wire.base, '/api/control/rooms/' + room.id + '/events');
  try {
    await request('POST', '/rooms/' + room.id + '/messages', { text: '@' + id + ' hello' }, 202);
    const reply = await stream.until(frame => frame.event === 'message' && frame.data.message.role === 'member');
    assert.equal(reply.data.message.memberLabel, '历史显示名');
    await stream.until(frame => frame.event === 'status' && frame.data.status === 'idle');
  } finally { stream.close(); }
  await request('PATCH', '/settings', { memberProfiles: { [id]: { name: '删除时名称' } } }, 200);
  const settingsPath = join(root, 'settings.json');
  const saved = JSON.parse(await readFile(settingsPath, 'utf8'));
  await writeFile(settingsPath, JSON.stringify({ ...saved, defaultMemberIds: [id] }));
  const meta = join(root, 'rooms', room.id, 'meta.json');
  const before = await readFile(meta, 'utf8');
  const deleted = await request('DELETE', path, undefined, 200);
  assert.deepEqual([deleted.removed, deleted.tombstone.label], [id, '删除时名称']);
  assert.equal(secrets.get(id), undefined);
  await assert.rejects(readFile(join(root, 'providers', id + '.json')), { code: 'ENOENT' });
  assert.equal(await readFile(meta, 'utf8'), before);
  const { settings } = await wire.bootstrap();
  assert.deepEqual(settings.defaultMemberIds, []);
  assert.equal(settings.defaultChair, '');
  assert.equal(settings.memberOverrides[id], undefined);
  assert.equal(settings.memberProfiles?.[id], undefined);
  const roomPath = '/rooms/' + room.id;
  const detail = await request('GET', roomPath, undefined, 200);
  assert.equal(detail.messages.find(message => message.role === 'member').memberLabel, '历史显示名');
  await request('PATCH', roomPath, { memberIds: room.memberIds, chair: room.chair }, 200);
  await request('PATCH', roomPath, { memberIds: [id, 'unknown-channel'] }, 400);
  await wire.create(boot.token, { memberIds: undefined });
  clock += 2000;
  const skipped = await request('POST', roomPath + '/messages', { text: '@' + id + ' ping' }, 202);
  assert.deepEqual(skipped.routed, []);
  const after = await request('GET', roomPath, undefined, 200);
  assert.ok(after.messages.some(message => message.role === 'system' && message.text === '成员 删除时名称 已移除'));
  for (const [method, suffix, body] of [['PATCH', '', {}], ['DELETE', '/key', undefined], ['DELETE', '', undefined]]) {
    assert.equal((await request(method, path + suffix, body, 404)).code, 'MEMBER_NOT_FOUND');
  }
});

test('draft tests scope stored keys, validate headers, rate-limit and redact upstream errors', async t => {
  let clock = Date.now();
  let status = 200;
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push([url, init.method, init.headers, init.body && JSON.parse(init.body)]);
    if (init.method === 'GET' && status !== 200) return new Response(key + ' 8765', { status });
    return Response.json(init.method === 'GET' ? { data: [{ id: 'claude-fixture' }, { id: 'echo-8765' }] } : {});
  };
  const { request } = await setup(t, { now: () => clock, options: { fetchImpl } });
  const testPath = '/members/test';
  const draft = { protocol: 'anthropic', baseUrl, model: 'claude-fixture' };
  const { member } = await request('POST', '/members', createBody, 201);
  assert.equal((await request('POST', testPath, { ...draft, memberId: member.id, baseUrl: 'https://elsewhere.example' }, 400)).code, 'KEY_REQUIRED');
  assert.equal((await request('POST', testPath, { ...draft, apiKeyEnv: 'INVALID_NAME' }, 400)).code, 'INVALID_FIELD');
  assert.equal((await request('POST', testPath, { ...draft, protocol: 'unknown' }, 400)).code, 'INVALID_FIELD');
  assert.equal(calls.length, 0);
  const result = await request('POST', testPath, { ...draft, memberId: member.id }, 200);
  assert.deepEqual(result, { ok: true, models: ['claude-fixture'], modelListSupported: true, latencyMs: 0 });
  assert.deepEqual(calls.map(([url, method]) => [url, method]), [
    [baseUrl + '/models', 'GET'], [baseUrl + '/messages', 'POST'],
  ]);
  for (const [, , headers] of calls) {
    assert.equal(headers['x-api-key'], key);
    assert.equal(headers['anthropic-version'], '2023-06-01');
  }
  assert.deepEqual(calls[1][3], { model: draft.model, max_tokens: 8, messages: [{ role: 'user', content: 'ping' }] });
  await request('POST', testPath, { ...draft, apiKey: key }, 429);
  clock += 1000;
  status = 405;
  const unsupported = await request('POST', testPath, { ...draft, baseUrl: 'https://example.com/', apiKey: key }, 200);
  assert.equal(unsupported.ok, true);
  assert.equal(unsupported.modelListSupported, false);
  assert.equal(calls.at(-1)[0], baseUrl + '/messages');
  clock += 1000;
  status = 401;
  const failure = await request('POST', testPath, { ...draft, apiKey: key }, 200);
  assert.equal(failure.ok, false);
  assert.equal(failure.error.code, 'PROVIDER_AUTH');
  assert.ok(calls.every(([url]) => !url.includes('/chat/completions')));
  clock += 1000;
  status = 404;
  await request('POST', testPath, { ...draft, protocol: 'openai', apiKey: key }, 200);
  assert.equal(calls.at(-1)[0], baseUrl + '/chat/completions');
  assert.equal(calls.at(-1)[2].Authorization, 'Bearer ' + key);
});
