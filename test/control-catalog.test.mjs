import assert from 'node:assert/strict';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createModelCatalog } from '../lib/control/models/catalog.mjs';
import { startFixture, temporaryData } from '../tools/control-smoke.mjs';

function workerState(t, enabled) {
  const names = ['BROCO_IN_WORKER', 'AGENT_CROSS_CALL'];
  const original = names.map(name => process.env[name]);
  t.after(() => names.forEach((name, index) => {
    if (original[index] === undefined) delete process.env[name];
    else process.env[name] = original[index];
  }));
  delete process.env.AGENT_CROSS_CALL;
  if (enabled) process.env.BROCO_IN_WORKER = '1';
  else delete process.env.BROCO_IN_WORKER;
}

const preset = { supportedModels: ['preset-chat'], supportedEfforts: ['high'] };
const registry = { catalog: () => new Map([['codex-me', preset], ['gemini', preset]]) };
const empty = { models: [], modelsFetchedAt: null };

async function setup(t) {
  const tmp = await temporaryData();
  t.after(() => tmp.remove());
  const dataRoot = join(tmp.directory, 'control');
  await mkdir(dataRoot);
  let at = Date.UTC(2026, 11, 10);
  return { dataRoot, directory: tmp.directory, file: join(dataRoot, 'models-catalog.json'),
    now: () => at, advance: ms => { at += ms; } };
}

test('agy output is filtered and saved atomically, with fresh and stale snapshots', async t => {
  workerState(t, false);
  const { dataRoot, file, now, advance } = await setup(t);
  const choices = Array.from({ length: 201 }, (_, index) => `gemini-${String(index).padStart(3, '0')}`);
  const expected = ['fallback-model', ...choices.slice(0, 199)];
  const execImpl = t.mock.fn(async () => ({
    stdout: ['Fetching available models...', ...choices.toReversed().map(id => `${id}\tGemini Display Name`),
      'gemini-000\tDuplicate', 'fallback-model Display Name', 'bad id\tInvalid',
      'text-embedding-3-small\tEmbedding', 'whisper-1\tWhisper', 'tts-1\tSpeech', 'image-gen\tImage'].join('\r\n'),
  }));
  const options = { dataRoot, now, registry, providers: { publicState: async () => empty }, execImpl };
  const catalog = createModelCatalog(options);
  assert.equal((await catalog.snapshot()).updatedAt, null);
  const result = await catalog.refresh('gemini');
  const fetchedAt = new Date(now()).toISOString();
  assert.deepEqual(result, { entry: { models: expected, efforts: ['high'], source: 'agy', fetchedAt, stale: false },
    fetchedCount: 200, modelsUpdatedAt: fetchedAt });
  assert.deepEqual(execImpl.mock.calls[0].arguments,
    [{ command: 'agy', args: ['models'] }, { project: dataRoot, timeoutMs: 20_000, captureStderr: true }]);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {
    schema: 1, members: { gemini: { models: expected, efforts: ['high'], fetchedAt, source: 'agy' } },
  });
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);

  const restarted = createModelCatalog(options);
  advance(600_000);
  assert.equal((await restarted.snapshot()).members.gemini.stale, false);
  advance(1);
  const snapshot = await restarted.snapshot();
  assert.equal(snapshot.updatedAt, fetchedAt);
  assert.deepEqual(snapshot.members.gemini, { ...result.entry, stale: true });
  assert.deepEqual(snapshot.members['codex-me'], {
    models: [], efforts: [], source: 'broco', fetchedAt: null, stale: true,
  });
});

test('broco refresh filters both workers, persists both records, and degrades safely on failure', async t => {
  const { directory, file, now, advance } = await setup(t);
  let offline = true;
  const brocoFetchImpl = t.mock.fn(async (url, options) => {
    assert.equal(url, 'http://127.0.0.1:4517/api/roster/global');
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    if (offline) throw new DOMException('Timed out', 'TimeoutError');
    return Response.json({ workers: [
      { id: 'claude', models: [{ id: 'sonnet-fixture' }], efforts: ['high'] },
      { id: 'codex', models: ['gpt-fixture', 'gpt-fixture', 'invalid id', 'model-embed'].map(id => ({ id })),
        efforts: ['ultra', 'invalid', 'low', 'ultra'] },
    ] });
  });
  const wire = await startFixture(directory, { now, options: { brocoFetchImpl } });
  t.after(() => wire.close());
  const refresh = (id, token) => wire.write(`/models/${id}/refresh`, token, {});
  const { token } = await wire.bootstrap();
  const failed = await refresh('codex-me', token);
  assert.equal(failed.status, 503);
  assert.equal((await failed.json()).code, 'CATALOG_UNAVAILABLE');
  const fallback = (await wire.bootstrap()).members.find(member => member.id === 'codex-me');
  assert.equal(fallback.modelsStale, true);
  assert.ok(fallback.supportedModels.includes('gpt-6.2-sol'));
  assert.equal(brocoFetchImpl.mock.callCount(), 1);

  offline = false;
  advance(2000);
  for (const response of await Promise.all(['codex-me', 'claude-me'].map(id => refresh(id, token)))) {
    assert.equal(response.status, 200);
    assert.equal((await response.json()).fetchedCount, 1);
  }
  const fetchedAt = new Date(now()).toISOString();
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).members, {
    'codex-me': { models: ['gpt-fixture'], efforts: ['ultra', 'low'], fetchedAt, source: 'broco' },
    'claude-me': { models: ['sonnet-fixture'], efforts: ['high'], fetchedAt, source: 'broco' },
  });
  const { members } = await wire.bootstrap();
  const codex = members.find(member => member.id === 'codex-me');
  const claude = members.find(member => member.id === 'claude-me');
  assert.deepEqual(codex.supportedModels, ['gpt-fixture']);
  assert.deepEqual(codex.supportedEfforts, ['ultra', 'low']);
  assert.equal(claude.modelsStale, false);
  assert.deepEqual(claude.supportedModels, ['sonnet-fixture']);
  assert.deepEqual(claude.supportedEfforts, []);
  const saved = await wire.write('/settings', token, {
    memberOverrides: { 'codex-me': { model: 'gpt-fixture', effort: 'ultra' } },
  }, { method: 'PATCH' });
  assert.equal(saved.status, 200);
  assert.deepEqual((await wire.bootstrap()).settings.memberOverrides['codex-me'], { model: 'gpt-fixture', effort: 'ultra' });
});

test('Gala refresh shares a gateway request and updates both CLI snapshots', async t => {
  const { dataRoot, file, now, advance } = await setup(t);
  const fetchModels = t.mock.fn(async () => ({
    provider: { models: ['haiku', 'sonnet', 'opus', 'fable', 'claude-fixture', 'gpt-fixture', 'other-chat'], modelsFetchedAt: new Date(now()).toISOString() },
    fetchedCount: 7,
  }));
  const catalog = createModelCatalog({ dataRoot, now, registry, providers: { fetchModels, publicState: async () => empty } });
  await catalog.refresh('gala');
  const saved = JSON.parse(await readFile(file, 'utf8')).members;
  assert.deepEqual(saved['claude-gala'], { models: ['claude-fixture', 'fable', 'haiku', 'opus', 'sonnet'],
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'], fetchedAt: new Date(now()).toISOString(), source: 'gateway' });
  assert.deepEqual(saved['codex-gala'], { models: ['gpt-fixture'],
    efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], fetchedAt: new Date(now()).toISOString(), source: 'gateway' });
  const [claude, codex] = await Promise.all([catalog.refresh('claude-gala'), catalog.refresh('codex-gala')]);
  assert.deepEqual(claude.entry, { ...saved['claude-gala'], stale: false });
  assert.deepEqual(codex.entry, { ...saved['codex-gala'], stale: false });
  assert.equal(fetchModels.mock.callCount(), 2);
  assert.ok(fetchModels.mock.calls.every(call => call.arguments[0] === 'gala'));
  advance(600_001);
  assert.equal((await catalog.snapshot()).members['codex-gala'].stale, true);
});

test('worker mode blocks Gemini before invoking the executor', async t => {
  workerState(t, true);
  const { dataRoot, file, now } = await setup(t);
  const execImpl = t.mock.fn();
  const catalog = createModelCatalog({ dataRoot, registry, now, execImpl });
  await assert.rejects(catalog.refresh('gemini'), { statusCode: 503, code: 'CATALOG_UNAVAILABLE' });
  assert.equal(execImpl.mock.callCount(), 0);
  await assert.rejects(stat(file), { code: 'ENOENT' });
});

test('failed or empty agy output preserves the previous cache', async t => {
  workerState(t, false);
  const { dataRoot, file, now, advance } = await setup(t);
  const saved = JSON.stringify({ schema: 1, members: { gemini: {
    models: ['gemini-saved'], efforts: [], source: 'agy', fetchedAt: new Date(now()).toISOString(),
  } } });
  await writeFile(file, saved);
  let output = { stdout: 'gemini-partial', failure: 'TIMEOUT' };
  const catalog = createModelCatalog({ dataRoot, registry, now, execImpl: async () => output });
  await assert.rejects(catalog.refresh('gemini'), { statusCode: 503, code: 'CATALOG_UNAVAILABLE' });
  advance(2000);
  output = { stdout: 'Fetching available models...\nwhisper-1\tWhisper' };
  await assert.rejects(catalog.refresh('gemini'), { statusCode: 503, code: 'CATALOG_UNAVAILABLE' });
  assert.equal(await readFile(file, 'utf8'), saved);
});

test('bootstrap recovers from corrupt cache and refresh routes share per-id limits', async t => {
  workerState(t, false);
  const { directory, file, now, advance } = await setup(t);
  await writeFile(file, '{ broken JSON');
  const states = { glm: empty, deepseek: empty, gala: empty };
  const fetchModels = t.mock.fn(async id => {
    const provider = { models: [`${id}-chat`], modelsFetchedAt: new Date(now()).toISOString() };
    states[id] = provider;
    return { provider, fetchedCount: 1 };
  });
  const wire = await startFixture(directory, { now, options: {
    providers: { publicState: async id => states[id], fetchModels },
    catalogExecImpl: async () => ({ stdout: 'Fetching available models...\ngemini-chat\tGemini Chat' }),
  } });
  t.after(() => wire.close());
  const boot = await wire.bootstrap();
  const { token } = boot;
  assert.deepEqual(Object.keys(boot.providers), ['glm', 'deepseek', 'gala']);
  assert.equal(boot.modelsUpdatedAt, null);
  const gemini = boot.members.find(member => member.id === 'gemini');
  assert.equal(gemini.modelsSource, 'agy');
  assert.equal(gemini.modelsStale, true);
  assert.deepEqual(gemini.supportedModels, []);

  const refresh = '/models/glm/refresh';
  assert.equal((await wire.write(refresh, '', {})).status, 403);
  assert.equal((await wire.write(refresh, token, { unexpected: true })).status, 400);
  assert.equal((await wire.write('/models/INVALID/refresh', token, {})).status, 400);
  const unknown = await wire.write('/models/unknown-member/refresh', token, {});
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.json()).code, 'CATALOG_UNKNOWN');

  const first = await wire.write(refresh, token, undefined, { headers: { 'Content-Type': 'application/json' } });
  assert.equal(first.status, 200);
  const fetchedAt = new Date(now()).toISOString();
  assert.deepEqual(await first.json(), {
    entry: { models: ['glm-chat'], efforts: [], source: 'provider', fetchedAt, stale: false },
    fetchedCount: 1, modelsUpdatedAt: fetchedAt, provider: states.glm,
  });
  advance(1999);
  for (const path of [refresh, '/providers/glm/models']) {
    const limited = await wire.write(path, token, {});
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get('Retry-After'), '2');
    assert.equal((await limited.json()).code, 'PROVIDER_RATE_LIMIT');
  }
  assert.equal(fetchModels.mock.callCount(), 1);
  const other = await wire.write('/models/deepseek/refresh', token, {});
  assert.equal(other.status, 200);
  advance(1);
  const compatible = await wire.write('/providers/glm/models', token, {});
  assert.equal(compatible.status, 200);
  assert.deepEqual(await compatible.json(), { provider: states.glm, fetchedCount: 1 });

  advance(600_001);
  const stale = await wire.bootstrap();
  const glm = stale.members.find(member => member.id === 'glm');
  assert.equal(stale.modelsUpdatedAt, states.glm.modelsFetchedAt);
  assert.equal(glm.modelsSource, 'provider');
  assert.equal(glm.modelsStale, true);
  assert.deepEqual(glm.supportedModels, ['glm-chat']);

  const repaired = await wire.write('/models/gemini/refresh', token, {});
  assert.equal(repaired.status, 200);
  assert.equal((await repaired.json()).fetchedCount, 1);
  const repairedBoot = await wire.bootstrap();
  const updated = repairedBoot.members.find(member => member.id === 'gemini');
  assert.equal(repairedBoot.modelsUpdatedAt, new Date(now()).toISOString());
  assert.equal(updated.modelsSource, 'agy');
  assert.equal(updated.modelsStale, false);
  assert.deepEqual(updated.supportedModels, ['gemini-chat']);
});
