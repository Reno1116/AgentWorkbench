import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { createProviders, PROVIDER_SPECS } from '../lib/control/providers.mjs';
import { GATEWAY_ORIGIN } from '../lib/control/security.mjs';
import { createControlStore } from '../lib/control/store.mjs';
import { startFixture, temporaryData } from '../tools/control-smoke.mjs';

const localKey = 'LcX7-fake-local-8Wzp';
const savedKey = 'SvJ3-fake-saved-9Rnq';
const deepseekKey = 'DsP5-fake-deepseek-2Tvm';

function noKeys(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const key of [localKey, savedKey, deepseekKey]) {
    for (const fragment of [key, key.slice(0, 4), key.slice(-4)]) {
      assert.ok(!text.includes(fragment), 'provider metadata contains no fixture key fragments');
    }
  }
}

async function fixture(t, options = {}) {
  const temp = await temporaryData();
  t.after(() => temp.remove());
  const now = { value: Date.UTC(2026, 11, 10) };
  const clock = () => now.value;
  const store = createControlStore(temp.directory, clock);
  const entries = new Map();
  const mask = bytes => bytes.map(byte => byte ^ 0xa5);
  const providers = createProviders(store, {
    now: clock,
    secretStore: { read: id => entries.get(id), write: (id, bytes) => entries.set(id, bytes), encrypt: mask, decrypt: mask },
    home: temp.directory,
    readFile: async () => { throw new Error('No fixture settings'); },
    ...options,
  });
  return { directory: temp.directory, now, clock, providers, entries };
}

test('Gala falls back to injected Claude settings, caches for 60s, and prefers saved keys', async t => {
  let reads = 0;
  let settings = { env: { ANTHROPIC_AUTH_TOKEN: localKey, ANTHROPIC_API_KEY: 'secondary-fixture' },
    ANTHROPIC_AUTH_TOKEN: 'tertiary-fixture' };
  const { directory, now, providers, entries } = await fixture(t, { async readFile(path, encoding) {
    reads++;
    assert.equal(path, join(directory, '.claude', 'settings.json'));
    assert.equal(encoding, 'utf8');
    return JSON.stringify(settings);
  } });

  assert.equal((await providers.publicState('deepseek')).keySource, 'none');
  assert.equal(reads, 0);
  const fallback = await providers.publicState('gala');
  assert.deepEqual(fallback, { id: 'gala', configured: false, keySource: 'local-claude',
    baseUrl: GATEWAY_ORIGIN, model: '', models: [], modelsFetchedAt: null, modelEfforts: {}, lockedBaseUrl: GATEWAY_ORIGIN });
  const loaded = await providers.load('gala');
  assert.equal(loaded.apiKey, localKey);
  assert.equal(loaded.keySource, 'local-claude');
  assert.equal(loaded.lookupMode, 'company');
  assert.equal(entries.size, 0);
  assert.equal(reads, 1);

  await assert.rejects(providers.update('gala', { model: `echo-${localKey.slice(-4)}` }), { code: 'INVALID_INPUT' });
  await assert.rejects(providers.update('gala', { apiKey: savedKey, model: localKey }), { code: 'INVALID_INPUT' });
  const saved = await providers.update('gala', { apiKey: savedKey, model: 'chat-model' });
  assert.equal(saved.configured, true);
  assert.equal(saved.keySource, 'saved');
  assert.equal((await providers.load('gala')).apiKey, savedKey);
  noKeys([fallback, saved, await providers.publicState('gala')]);
  noKeys(await readFile(join(directory, 'control', 'providers', 'gala.json'), 'utf8'));
  noKeys(entries.get('gala').toString('latin1'));
  await assert.rejects(providers.update('gala', { clearKey: true, model: savedKey }), { code: 'INVALID_INPUT' });

  settings = { env: { ANTHROPIC_API_KEY: 'secondary-fixture' }, ANTHROPIC_AUTH_TOKEN: 'tertiary-fixture' };
  now.value += 59_999;
  const cleared = await providers.update('gala', { clearKey: true });
  assert.equal(cleared.configured, false);
  assert.equal(cleared.keySource, 'local-claude');
  assert.equal(entries.get('gala'), undefined);
  assert.equal((await providers.load('gala')).apiKey, localKey);
  now.value++;
  assert.equal((await providers.load('gala')).apiKey, 'secondary-fixture');
  assert.equal(reads, 2);
  now.value += 60_000;
  settings = { ANTHROPIC_AUTH_TOKEN: 'tertiary-fixture' };
  assert.equal((await providers.load('gala')).apiKey, 'tertiary-fixture');
  now.value += 60_000;
  settings = { ANTHROPIC_AUTH_TOKEN: 'invalid\nkey' };
  assert.equal((await providers.publicState('gala')).keySource, 'none');
  await assert.rejects(providers.load('gala'), { code: 'PROVIDER_UNCONFIGURED' });
});

test('provider routes isolate settings and model cooldown, enforce tokens, and reject redirects', async t => {
  const choices = Array.from({ length: 202 }, (_, index) => `chat-${String(index).padStart(3, '0')}`);
  const calls = [];
  let redirect;
  const { directory, now, clock, providers } = await fixture(t, {
    localClaudeToken: async () => localKey,
    fetchImpl: async (url, init) => {
      const gala = url === `${GATEWAY_ORIGIN}/models`;
      const key = gala ? localKey : deepseekKey;
      assert.equal(url, gala ? `${GATEWAY_ORIGIN}/models` : `${PROVIDER_SPECS.deepseek.baseUrl}/models`);
      assert.equal(init.lookupMode, gala ? 'company' : undefined);
      assert.equal(init.redirect, 'error');
      assert.equal(init.headers.Authorization, `Bearer ${key}`);
      calls.push(url);
      if (redirect) return redirect();
      const invalid = ['a-embed', 'a-rerank', 'a-TTS', 'a-whisper', 'a-image', 'a-vision-ocr', 'a-moderation',
        'a chat', 'a'.repeat(65), key, `a-${key.slice(0, 4)}`, `a-${key.slice(-4)}`, choices[0]];
      return Response.json({ data: [...invalid, ...choices.toReversed()].map(id => ({ id })) });
    },
  });
  const wire = await startFixture(directory, { now: clock, options: { providers } });
  t.after(() => wire.close());
  const { token, providers: bootProviders } = await wire.bootstrap();
  assert.deepEqual(Object.keys(bootProviders).sort(), ['deepseek', 'gala', 'glm']);
  const gala = '/providers/gala';
  const deepseek = '/providers/deepseek';
  const patch = (path, value, key = token) => wire.write(path, key, value, { method: 'PATCH' });
  const get = (path, key) => wire.write(path, key, undefined, { method: 'GET' });
  async function json(response, status = 200) {
    assert.equal(response.status, status);
    const value = await response.json();
    noKeys(value);
    return value;
  }

  assert.equal((await get(gala, '')).status, 403);
  assert.equal((await patch(deepseek, { model: 'chat' }, '')).status, 403);
  assert.equal((await wire.write(`${gala}/models`, '', {})).status, 403);
  assert.equal((await get('/providers/unknown', token)).status, 404);
  assert.equal((await get('/providers/constructor', token)).status, 404);
  const locked = await json(await patch(gala, { baseUrl: 'https://outside.example' }), 400);
  assert.equal(locked.code, 'INVALID_INPUT');
  assert.equal((await json(await get(gala, token))).provider.keySource, 'local-claude');
  assert.equal((await json(await patch(deepseek, { apiKey: deepseekKey, model: 'deepseek-chat' }))).provider.keySource, 'saved');

  for (const path of [deepseek, gala]) {
    const result = await json(await wire.write(`${path}/models`, token, {}));
    assert.equal(result.fetchedCount, 200);
    assert.deepEqual(result.provider.models, choices.slice(0, 200));
  }
  assert.equal((await json(await get(gala, token))).provider.configured, false);
  assert.equal((await json(await get(deepseek, token))).provider.model, 'deepseek-chat');
  assert.equal(calls.length, 2);

  for (const response of [
    () => Response.redirect('http://127.0.0.1:8000/models', 302),
    () => ({ status: 200, redirected: true }),
  ]) {
    now.value += 2001;
    redirect = response;
    const failed = await json(await wire.write(`${gala}/models`, token, {}), 502);
    assert.equal(failed.code, 'PROVIDER_MODELS_FAILED');
  }
  assert.equal(calls.length, 4);
});
