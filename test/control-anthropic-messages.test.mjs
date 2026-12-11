import assert from 'node:assert/strict';
import test from 'node:test';
import { createRegistry } from '../lib/control/adapters/index.mjs';
import { createCustomMembers } from '../lib/control/custom-members.mjs';
import { createProviders } from '../lib/control/providers.mjs';
import { createControlStore } from '../lib/control/store.mjs';
import { defaultFixtures, temporaryData } from '../tools/control-smoke.mjs';

test('Anthropic custom channels use Messages and Models with Anthropic headers', async t => {
  const temp = await temporaryData();
  t.after(() => temp.remove());
  const store = createControlStore(temp.directory, Date.now);
  const customMembers = createCustomMembers(store);
  const key = 'ant-fixture-7890';
  const id = 'c-anthropic';
  const baseUrl = 'https://example.com/proxy/v1';
  customMembers.add({ id, baseUrl, label: 'Anthropic fixture', protocol: 'anthropic',
    templateId: 'anthropic', authMode: 'stored', apiKeyEnv: null, model: 'claude-fixture', effort: null, enabled: true });
  const secrets = new Map();
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push([url, init]);
    assert.deepEqual(init.headers, {
      'x-api-key': key, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json',
    });
    if (init.method === 'GET') return Response.json({ data: [
      { id: 'claude-fixture' }, { id: 'embed-fixture' }, { id: 'echo-7890' }, { id: 'a b' },
    ] });
    return Response.json({ content: [{ type: 'text', text: 'hello' }, { type: 'thinking', text: 'hidden' },
      { type: 'text', text: ' world' }] });
  };
  const providers = createProviders(store, { customMembers, fetchImpl, secretStore: {
    read: id => secrets.get(id), write: (id, bytes) => secrets.set(id, bytes), encrypt: bytes => bytes, decrypt: bytes => bytes,
  } });
  await providers.update(id, { apiKey: key });
  assert.deepEqual((await providers.fetchModels(id)).provider.models, ['claude-fixture']);
  const registry = createRegistry(store, defaultFixtures(), { customMembers, providers, fetchImpl });
  const { adapter, publicMember } = (await registry.members({ status: 'ok' })).get(id);
  assert.equal(publicMember.available, true);
  const history = [
    { role: 'assistant', content: 'orphan' }, { role: 'user', content: 'question' },
    { role: 'assistant', content: 'answer' }, { role: 'user', content: 'context' },
  ];
  const events = await Array.fromAsync(adapter.dispatch({ mode: 'chat', prompt: 'followup', history }));
  assert.deepEqual(events.map(event => event.text), ['hello world']);
  const [, init] = calls[1];
  const body = JSON.parse(init.body);
  assert.equal(body.max_tokens, 4096);
  assert.equal(body.stream, false);
  assert.match(body.system, /Anthropic fixture/);
  assert.deepEqual(body.messages, [
    { role: 'user', content: 'question' }, { role: 'assistant', content: 'answer' },
    { role: 'user', content: 'context\n\nfollowup' },
  ]);
  assert.equal((await Array.fromAsync(adapter.dispatch({ mode: 'write' })))[0].code, 'ADAPTER_OFFLINE');
  assert.deepEqual(calls.map(([url, { method }]) => [url, method]), [
    ['https://example.com/proxy/v1/models', 'GET'], ['https://example.com/proxy/v1/messages', 'POST'],
  ]);
});
