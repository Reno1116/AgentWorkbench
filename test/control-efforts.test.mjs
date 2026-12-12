import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { effortFallback, openaiChat } from '../lib/control/adapters/openai-chat.mjs';
import { createClaudeStreamAdapter } from '../lib/control/adapters/claude-stream.mjs';
import { fixtureAdapter } from '../lib/control/adapters/fixture.mjs';
import { API_EFFORTS, effortsFor, filterApiEfforts } from '../lib/control/models/catalog.mjs';
import { createProviders, PROVIDER_SPECS } from '../lib/control/providers.mjs';
import { createControlStore } from '../lib/control/store.mjs';
import { defaultFixtures, readStream, startFixture, temporaryData } from '../tools/control-smoke.mjs';

const fixtureKey = 'Kv9s-fixture-not-a-secret-4zQr';

test('effortsFor prefers own per-model levels, including empty arrays, then preset levels', () => {
  const member = { supportedEfforts: ['medium'] };
  const provider = { model: 'actual', modelEfforts: Object.assign(Object.create({ inherited: ['ultra'] }), {
    actual: ['low', 'max'], fixed: [],
  }) };
  assert.deepEqual(effortsFor(member, 'actual', provider), ['low', 'max']);
  assert.deepEqual(effortsFor(member, 'fixed', provider), []);
  assert.deepEqual(effortsFor(member, 'unknown', provider), ['medium']);
  assert.deepEqual(effortsFor(member, '', provider), ['low', 'max']);
  assert.deepEqual(effortsFor(member, 'actual', { model: 'actual' }), ['medium']);
  assert.deepEqual(effortsFor(member, 'inherited', provider), ['medium']);
  assert.deepEqual(effortsFor(), []);
  assert.deepEqual(filterApiEfforts([...API_EFFORTS.toReversed(), 'none', 'HIGH', null, 2]), API_EFFORTS);
});

test('provider model metadata persists, preserves explicit empty levels, and clears on channel changes', async t => {
  const tmp = await temporaryData();
  t.after(tmp.remove);
  const store = createControlStore(tmp.directory, Date.now);
  const entries = new Map();
  const secretStore = { read: id => entries.get(id), write: (id, value) => entries.set(id, value),
    encrypt: value => value, decrypt: value => value };
  const data = {
    gala: [
      { id: 'both', reasoning_levels: ['ultra', 'none', 'low', 'low', 'invalid'], supported_reasoning_levels: [{ effort: 'high' }] },
      { id: 'secondary', supported_reasoning_levels: [{ effort: 'xhigh' }, null, { effort: 'medium' }, { effort: 'invalid' }] },
      { id: 'fixed', reasoning_levels: [], supported_reasoning_levels: [{ effort: 'high' }] },
      { id: 'unknown' },
      { id: 'malformed', reasoning_levels: null, supported_reasoning_levels: [{ effort: 'high' }] },
      { id: 'skip-embed', reasoning_levels: ['max'] },
    ],
    deepseek: [
      { id: 'active', effort: { supported_levels: ['max', 'low', 'bogus', 'high', 'max'], default_level: 'high' } },
      { id: 'fixed', effort: { supported_levels: [], default_level: 'unsupported' } },
    ],
    glm: [{ id: 'plain', reasoning_levels: ['high'], effort: { supported_levels: ['low'] } }],
  };
  const options = { secretStore, localClaudeToken: async () => undefined, fetchImpl: async url => {
    const id = Object.keys(data).find(id => url === PROVIDER_SPECS[id].baseUrl + '/models');
    assert.ok(id);
    return Response.json({ data: data[id] });
  } };
  const channel = createProviders(store, options);
  for (const id of Object.keys(data)) await channel.update(id, { apiKey: fixtureKey });
  assert.deepEqual((await channel.fetchModels('gala')).provider.modelEfforts, {
    both: ['none', 'low', 'ultra'], fixed: [], secondary: ['medium', 'xhigh'],
  });
  const expected = { active: ['low', 'high', 'max'], fixed: [] };
  assert.deepEqual((await channel.fetchModels('deepseek')).provider.modelEfforts, expected);
  assert.deepEqual((await channel.fetchModels('glm')).provider.modelEfforts, {});
  const reopened = createProviders(store, options);
  assert.deepEqual((await reopened.publicState('deepseek')).modelEfforts, expected);
  assert.deepEqual((await reopened.load('deepseek')).modelEffortDefaults, { active: 'high' });
  const switched = await reopened.update('deepseek', { baseUrl: 'https://effort-fixture.example/v1', clearKey: true });
  assert.deepEqual(switched.models, []);
  assert.deepEqual(switched.modelEfforts, {});
  const saved = JSON.parse(await readFile(join(tmp.directory, 'control', 'providers', 'deepseek.json'), 'utf8'));
  assert.deepEqual(saved.modelEfforts, {});
  assert.deepEqual(saved.modelEffortDefaults, {});
});

test('settings and room dispatch use model-specific efforts and audit a stale global effort', async t => {
  const tmp = await temporaryData();
  const fixtures = defaultFixtures();
  const calls = [];
  fixtures.set('deepseek', fixtureAdapter('deepseek', { respond({ model, effort }) {
    calls.push({ model, effort });
    return 'effort fixture reply';
  } }));
  const states = { deepseek: {
    configured: true, model: 'active', models: ['active', 'fixed'], modelEfforts: { active: ['low', 'high', 'max'], fixed: [] },
  } };
  let now = Date.now();
  const wire = await startFixture(tmp.directory, { fixtures, now: () => now, options: {
    providers: { publicState: async id => states[id] ?? { models: [] } },
  } });
  let stream;
  t.after(async () => { stream?.close(); await wire.close(); await tmp.remove(); });
  const { token, members } = await wire.bootstrap();
  const member = members.find(({ id }) => id === 'deepseek');
  assert.equal(member.defaultModel, 'active');
  assert.deepEqual(member.modelEfforts, states.deepseek.modelEfforts);
  const set = effort => wire.write('/settings', token, { memberOverrides: { deepseek: { effort } } }, { method: 'PATCH' });
  assert.equal((await set('medium')).status, 400);
  const saved = await set('max');
  assert.equal(saved.status, 200);
  assert.deepEqual((await saved.json()).settings.memberOverrides.deepseek, { model: '', effort: 'max' });
  assert.equal((await wire.bootstrap()).settings.memberOverrides.deepseek.effort, 'max');
  const room = await wire.create(token, { allowMemberWrite: false, memberIds: ['claude-gala', 'deepseek'] });
  const path = '/rooms/' + room.id;
  const patch = fields => wire.write(path, token, { memberModels: { deepseek: fields } }, { method: 'PATCH' });
  assert.equal((await patch({ effort: 'medium' })).status, 400);
  assert.equal((await patch({ model: 'fixed', effort: 'max' })).status, 400);
  assert.equal((await patch({ effort: 'max' })).status, 200);
  assert.equal((await patch({ effort: '' })).status, 200);
  stream = await readStream(wire.base, '/api/control' + path + '/events');
  const send = async () => {
    now += 2100;
    assert.equal((await wire.write(path + '/messages', token, { text: '@deepseek effort fixture' })).status, 202);
    await stream.until(frame => frame.event === 'status' && frame.data.memberId === 'deepseek' && frame.data.status === 'working');
    await stream.until(frame => frame.event === 'status' && frame.data.memberId === 'deepseek' && frame.data.status === 'idle');
  };
  await send();
  assert.equal((await patch({ model: 'fixed' })).status, 200);
  await send();
  assert.deepEqual(calls, [{ model: '', effort: 'max' }, { model: 'fixed', effort: '' }]);
  const audit = (await readFile(join(tmp.directory, 'control', 'audit.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(audit.filter(row => row.memberId === 'deepseek' && row.action === 'dispatch-effort' && row.result === 'defaulted').length, 1);
});

test('Claude stream only includes its CLI effort whitelist in actual dispatch arguments', async () => {
  for (const effort of [...API_EFFORTS, 'unknown', '']) {
    let actual;
    const adapter = createClaudeStreamAdapter({ supportsEffort: true, fixture(args) {
      actual = args;
      return { command: process.execPath, args: ['-e', 'console.log(JSON.stringify({type:"result",result:"ready"}))'] };
    } });
    const ctx = { mode: 'chat', project: process.cwd(), prompt: 'fixture', effort };
    for await (const event of adapter.dispatch(ctx)) {
      assert.notEqual(event.type, 'error');
    }
    const index = actual.indexOf('--effort');
    if (['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) {
      assert.notEqual(index, -1);
      assert.equal(actual[index + 1], effort);
    } else assert.equal(index, -1);
  }
});

async function chat(id, effort, errors = [], options = {}) {
  const requests = [];
  const events = [];
  const adapter = openaiChat({ id, label: id, providers: { load: async () => ({
    apiKey: fixtureKey, baseUrl: 'https://example.invalid', model: 'fixture',
  }) }, fetchImpl: async (_url, { body }) => {
    requests.push(JSON.parse(body));
    const error = errors[requests.length - 1];
    return error ? new Response(error.body, { status: error.status })
      : Response.json({ choices: [{ message: { content: options.reply ?? 'answer' } }] });
  } });
  for await (const event of adapter.dispatch({ mode: 'chat', prompt: 'fixture', effort, allowSilence: options.allowSilence })) events.push(event);
  return { requests, events };
}

test('OpenAI chat maps efforts by provider and keeps the default request free of effort parameters', async () => {
  for (const [id, effort, expected] of [
    ['glm', 'none', { thinking: { type: 'disabled' } }],
    ['deepseek', 'none', { thinking: { type: 'disabled' } }],
    ['gala', 'none', { reasoning_effort: 'none' }],
    ['deepseek', 'max', { reasoning_effort: 'max' }],
    ['glm', '', {}],
  ]) {
    const { requests, events } = await chat(id, effort);
    assert.equal(events[0].text, 'answer');
    assert.equal(requests.length, 1);
    const { model, messages, stream, ...params } = requests[0];
    assert.deepEqual(params, expected);
  }
});

test('OpenAI chat falls back once only for matching HTTP 400 and appends one notice on success', async () => {
  const rejected = { status: 400, body: JSON.stringify({ error: { message: 'Unsupported reasoning_effort ' + fixtureKey } }) };
  const disabledRejected = { status: 400, body: 'unknown thinking parameter' };
  for (const [effort, error, field] of [['high', rejected, 'reasoning_effort'], ['none', disabledRejected, 'thinking']]) {
    const { requests, events } = await chat('deepseek', effort, [error]);
    assert.equal(requests.length, 2);
    const { [field]: sent, ...defaultBody } = requests[0];
    assert.notEqual(sent, undefined);
    assert.deepEqual(requests[1], defaultBody);
    assert.equal(events[0].text, 'answer' + effortFallback);
  }
  for (const [effort, errors, expectedCalls] of [
    ['high', [rejected, rejected], 2],
    ['high', [{ status: 400, body: '{"message":"invalid model"}' }], 1],
    ['high', [{ ...rejected, status: 429 }], 1],
    ['', [rejected], 1],
  ]) {
    const { requests, events } = await chat('glm', effort, errors);
    assert.equal(requests.length, expectedCalls);
    assert.equal(events[0].type, 'error');
    assert.ok(!events[0].message.includes(fixtureKey));
  }
  const silent = await chat('glm', 'high', [rejected], { reply: '[[pass]]', allowSilence: true });
  assert.equal(silent.events[0].text, '[[pass]]');
});
