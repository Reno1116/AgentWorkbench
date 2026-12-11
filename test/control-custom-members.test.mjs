import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createRegistry } from '../lib/control/adapters/index.mjs';
import { createCustomMembers } from '../lib/control/custom-members.mjs';
import { createModelCatalog } from '../lib/control/models/catalog.mjs';
import { createProviders } from '../lib/control/providers.mjs';
import { createControlStore } from '../lib/control/store.mjs';
import { startFixture, temporaryData } from '../tools/control-smoke.mjs';

const now = () => Date.parse('2026-12-11T00:00:00.000Z');
const record = {
  id: 'c-fixture', label: '  Fixture 渠道  ', protocol: 'openai', templateId: null,
  baseUrl: 'https://provider.example/v1/', authMode: 'stored', apiKeyEnv: null, model: 'chat-model',
  effort: 'medium', enabled: true,
};

async function setup(t) {
  const tmp = await temporaryData();
  t.after(() => tmp.remove());
  const store = createControlStore(tmp.directory, now);
  const members = createCustomMembers(store, { now });
  return { tmp, store, members, file: join(store.dataRoot, 'custom-members.json') };
}

test('custom members validate, persist separately and leave tombstones', async t => {
  const { store, members, file } = await setup(t);
  createRegistry(store).catalog();
  const adaptersFile = join(store.dataRoot, 'adapters.json');
  const adapters = readFileSync(adaptersFile, 'utf8');
  assert.deepEqual(members.list(), []);
  assert.equal(existsSync(file), false);
  const created = members.add(record);
  assert.equal(created.baseUrl, 'https://provider.example/v1');
  assert.equal(created.label, 'Fixture 渠道');
  assert.equal(created.vendor, 'custom');
  assert.equal(created.createdAt, new Date(now()).toISOString());
  assert.deepEqual(createCustomMembers(store).get(record.id), created);
  assert.match(members.generateId('Long slug '.repeat(6)), /^c-[a-z0-9-]{1,40}$/);
  const valid = members.validateRecord({ ...created, enabled: false });
  assert.equal(valid.enabled, false);
  for (const patch of [
    { id: 'deepseek' }, { label: 'dEePsEeK' }, { label: 'fixture 渠道' },
    { label: 'x\n' }, { label: 'x'.repeat(33) }, { protocol: 'other' }, { baseUrl: 'https://127.0.0.1' },
    { authMode: 'env', apiKeyEnv: 'PATH' }, { authMode: 'env', apiKeyEnv: 'lower_KEY' },
    { apiKeyEnv: 'FIXTURE_KEY' }, { model: '' }, { effort: 'max' }, { enabled: 1 },
    { templateId: 1 }, { vendor: '' }, { apiKey: 'fixture-only' }, { updatedAt: 'yesterday' },
  ]) assert.throws(() => members.add({ ...record, id: 'c-another', label: 'Another', ...patch }), { code: 'INVALID_INPUT' });
  assert.deepEqual(members.list(), [created]);
  const updated = members.update(created.id, { label: 'New display', enabled: false });
  assert.equal(updated.enabled, false);
  const removed = members.remove(created.id, 'Old display');
  assert.deepEqual(members.tombstones(), { [created.id]: removed });
  assert.equal(removed.label, 'Old display');
  assert.equal(members.get(created.id), undefined);
  assert.throws(() => members.add(record), { code: 'INVALID_INPUT' });
  assert.equal(readFileSync(adaptersFile, 'utf8'), adapters);
});

test('invalid documents degrade as a whole and tombstones retain the latest 500', async t => {
  const { members, file, store } = await setup(t);
  const created = members.add(record);
  const tombstones = Object.fromEntries(Array.from({ length: 501 }, (_, index) => ['c-old-' + index, {
    label: 'Old ' + index, vendor: 'custom', removedAt: new Date(now() + index * 1000).toISOString(),
  }]).reverse());
  const doc = { schema: 1, members: [created], tombstones };
  writeFileSync(file, JSON.stringify(doc));
  assert.equal(Object.keys(members.tombstones()).length, 500);
  assert.equal(members.tombstones()['c-old-0'], undefined);
  members.saveAll(doc);
  assert.equal(Object.keys(JSON.parse(readFileSync(file, 'utf8')).tombstones).length, 500);
  const warn = t.mock.method(console, 'warn', () => {});
  for (const invalid of ['broken JSON', JSON.stringify({ ...doc, schema: 2 }),
    JSON.stringify({ ...doc, members: [created, { ...created, id: 'c-other', unknown: true }] })]) {
    writeFileSync(file, invalid);
    assert.deepEqual(members.list(), []);
    assert.deepEqual(members.tombstones(), {});
  }
  assert.equal(warn.mock.callCount(), 6);
  assert.equal(createRegistry(store, new Map(), { customMembers: members }).catalog().size, 9);
});

test('dynamic providers and catalog respect storage scope, env credentials and deletion', async t => {
  const { store, members } = await setup(t);
  const key = 'fixture-secret-7913';
  const secretDir = join(store.dataRoot, 'fixture-secrets');
  const cipher = bytes => bytes.map(byte => byte ^ 0xa5);
  const envName = 'AGENT_DIALOGUE_T1_TEST_KEY';
  const previous = process.env[envName];
  t.after(() => { if (previous === undefined) delete process.env[envName]; else process.env[envName] = previous; });
  const providers = createProviders(store, { customMembers: members, secretDir, now,
    cipher: { encrypt: cipher, decrypt: cipher }, localClaudeToken: () => undefined,
    fetchImpl: async (url, { headers }) => {
      assert.equal(url, 'https://provider.example/v1/models');
      assert.ok(headers.Authorization === 'Bearer ' + key || headers['x-api-key'] === key);
      return Response.json({ data: [{ id: 'discovered' }, { id: 'echo-7913' }, { id: 'embedding-model' }] });
    } });
  const registry = createRegistry(store, new Map(), { providers, customMembers: members });
  const catalog = createModelCatalog({ dataRoot: store.dataRoot, providers, registry, now });
  assert.deepEqual(providers.listProviderIds(), ['glm', 'deepseek', 'gala']);
  members.add(record);
  assert.equal(providers.getProviderSpec(record.id).defaultModel, record.model);
  const saved = await providers.update(record.id, { apiKey: key });
  assert.equal(saved.configured, true);
  assert.equal((await providers.load(record.id)).apiKey === key, true);
  const refreshed = await catalog.refresh(record.id);
  assert.deepEqual(refreshed.entry.models, ['discovered']);
  assert.deepEqual((await catalog.snapshot()).members[record.id].models, ['discovered']);
  assert.equal(JSON.stringify([saved, refreshed]).includes('7913'), false);

  members.update(record.id, { baseUrl: 'https://new-provider.example/v1', model: 'updated-model' });
  const changed = await providers.publicState(record.id);
  assert.equal(changed.scopeMismatch, true);
  assert.equal(changed.configured, false);
  assert.equal(changed.model, 'updated-model');
  assert.deepEqual(changed.models, []);
  await assert.rejects(providers.load(record.id), { code: 'PROVIDER_UNCONFIGURED' });
  members.remove(record.id);
  await providers.clearSecretAndMeta(record.id);
  assert.equal(existsSync(join(secretDir, record.id + '.key')), false);
  assert.equal(existsSync(join(store.dataRoot, 'providers', record.id + '.json')), false);
  await assert.rejects(catalog.refresh(record.id), { code: 'CATALOG_UNKNOWN' });

  const env = members.add({ ...record, id: 'c-env', protocol: 'anthropic', authMode: 'env', apiKeyEnv: envName });
  delete process.env[envName];
  assert.equal((await providers.publicState(env.id)).keySource, 'none');
  process.env[envName] = key;
  assert.equal((await providers.publicState(env.id)).keySource, 'env');
  assert.deepEqual((await catalog.refresh(env.id)).entry.models, ['discovered']);
  await assert.rejects(providers.update(env.id, { apiKey: key }), { code: 'INVALID_INPUT' });
  assert.equal(existsSync(join(secretDir, env.id + '.key')), false);
});

test('bootstrap exposes custom providers and tombstones, and settings persist the optional switch', async t => {
  const { tmp, store, members } = await setup(t);
  members.add(record);
  members.add({ ...record, id: 'c-deleted', label: 'Deleted fixture' });
  members.remove('c-deleted');
  const wire = await startFixture(tmp.directory);
  try {
    const boot = await wire.bootstrap();
    assert.equal(boot.settings.showUnconfiguredMembers ?? false, false);
    assert.equal(boot.providers[record.id].configured, false);
    assert.equal(boot.members.find(({ id }) => id === record.id).configReason, 'no_key');
    assert.equal(boot.tombstones['c-deleted'].label, 'Deleted fixture');
    const settingsFile = join(store.dataRoot, 'settings.json');
    const legacy = JSON.parse(readFileSync(settingsFile, 'utf8'));
    writeFileSync(settingsFile, JSON.stringify({ ...legacy, showUnconfiguredMembers: 'yes' }));
    assert.equal((await wire.bootstrap()).settings.showUnconfiguredMembers, false);
    const patch = body => wire.write('/settings', boot.token, body, { method: 'PATCH' });
    const bad = await patch({ showUnconfiguredMembers: 1 });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).code, 'INVALID_INPUT');
    for (const value of [true, false]) {
      assert.equal((await patch({ showUnconfiguredMembers: value })).status, 200);
      assert.equal((await wire.bootstrap()).settings.showUnconfiguredMembers, value);
      assert.equal(JSON.parse(readFileSync(settingsFile, 'utf8')).showUnconfiguredMembers, value);
    }
  } finally { await wire.close(); }
});
