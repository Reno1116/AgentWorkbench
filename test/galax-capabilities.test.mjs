import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { createGalaxCapabilities } from '../lib/control/galax-capabilities.mjs';
import { startFixture, temporaryData } from '../tools/control-smoke.mjs';

const path = '/api/control/galax/capabilities';
const row = (key, modality, operations) => ({
  key, modality, provider: 'fixture-provider', display_name: key.toUpperCase(),
  capabilities: { operations }, modes: [{ mode_key: 'fixture-mode', display_name: 'Fixture mode' }],
});
const models = [row('video-z', 'video', ['generate']), row('image-b', 'image', ['generate']),
  row('image-a', 'image', ['edit']), row('image-c', 'image', ['generate']),
  row('audio-a', 'audio', ['generate']), row('3d-a', 'model_3d', ['generate'])];

function fixtureSpawn({ onCall, getVersion, getModels }) {
  return (command, args, options) => {
    assert.equal(command, 'art-cli');
    assert.equal(options.shell, false);
    assert.ok(Array.isArray(args));
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    queueMicrotask(() => {
      onCall(args);
      const version = getVersion();
      if (!version) {
        child.emit('error', Object.assign(new Error('Executable unavailable'), { code: 'ENOENT' }));
        return;
      }
      if (args[0] !== '--version') assert.deepEqual(args, ['models', 'list', '--json', '--no-input']);
      child.stdout.end(args[0] === '--version' ? version : JSON.stringify({ ok: true, data: { models: getModels() } }));
      child.stderr.end();
      child.emit('close', 0);
    });
    return child;
  };
}

test('version and model catalog get independent timeout budgets', async t => {
  const temp = await temporaryData();
  t.after(temp.remove);
  const schedule = globalThis.setTimeout;
  const timers = t.mock.method(globalThis, 'setTimeout', schedule);
  const spawnImpl = fixtureSpawn({ onCall() {}, getVersion: () => 'art-cli 0.3.3', getModels: () => models });
  const get = createGalaxCapabilities({ dataRoot: temp.directory, spawnImpl });
  assert.equal((await get(true)).ok, true);
  assert.deepEqual(timers.mock.calls.map(call => call.arguments[1]), [8000, 20_000]);
});

test('capabilities route groups models, hits memory and disk, and refreshes by CLI version', async t => {
  const temp = await temporaryData();
  const calls = [];
  let wire;
  let version = 'art-cli 0.3.3';
  let at = Date.now();
  let response = models;
  const prior = process.env.GALA_MCP_TOKEN;
  const fixtureToken = 'fixture-capabilities-token';
  process.env.GALA_MCP_TOKEN = fixtureToken;
  t.after(async () => {
    if (prior === undefined) delete process.env.GALA_MCP_TOKEN;
    else process.env.GALA_MCP_TOKEN = prior;
    await wire?.close();
    await temp.remove();
  });
  const spawnImpl = fixtureSpawn({ onCall: args => calls.push(args[0]), getVersion: () => version, getModels: () => response });
  const start = () => startFixture(temp.directory, { now: () => at, options: { nativeOptions: { galax: { spawnImpl } } } });
  const get = async (query = '') => {
    const reply = await wire.request(path + query);
    assert.equal(reply.status, 200);
    const body = await reply.text();
    assert.ok(!body.includes(fixtureToken));
    return JSON.parse(body);
  };
  response = [...models, { ...row('secret-label', 'audio', ['generate']), display_name: fixtureToken }];
  wire = await start();
  const first = await get();
  assert.equal(first.ok, true);
  assert.equal(first.degraded, false);
  assert.equal(first.artCliVersion, version);
  assert.deepEqual(first.tabs.map(tab => [tab.key, tab.enabled, tab.defaultModel]), [
    ['image', true, 'image-b'], ['video', true, 'video-z'], ['audio', true, 'audio-a'],
    ['model_3d', true, '3d-a'], ['assets', true, null],
  ]);
  assert.deepEqual(first.tabs.map(tab => tab.intents), [
    ['generate', 'multiview-generate', 'multiview-edit', 'layer-decompose', 'enhance'],
    ['generate', 'enhance'], ['generate'], ['generate', 'operation'], ['upload', 'download'],
  ]);
  for (const tab of first.tabs) assert.deepEqual(Object.keys(tab.fieldsByIntent), tab.intents);
  assert.deepEqual(first.tabs[0].models.map(model => model.key), ['image-a', 'image-b', 'image-c']);
  assert.deepEqual(first.tabs[0].models[0].modes, [{ key: 'fixture-mode', displayName: 'Fixture mode' }]);
  assert.equal(first.tabs[2].models[1].displayName, '***');

  assert.deepEqual(await get(), first);
  assert.deepEqual(calls, ['--version', 'models', '--version']);
  await wire.close();
  wire = await start();
  assert.deepEqual(await get(), first);
  assert.equal(calls.filter(call => call === 'models').length, 1);
  const hash = createHash('sha256').update(version).digest('hex');
  const cache = await readFile(join(temp.directory, 'cache', 'galax-models-' + hash + '.json'), 'utf8');
  assert.deepEqual(JSON.parse(cache), first);

  at++;
  response = [row('image-refreshed', 'image', ['generate'])];
  assert.equal((await get('?refresh=1')).tabs[0].defaultModel, 'image-refreshed');
  assert.equal(calls.filter(call => call === 'models').length, 2);
  version = 'art-cli 0.3.4';
  assert.equal((await get()).artCliVersion, version);
  assert.equal(calls.filter(call => call === 'models').length, 3);
  at += 24 * 60 * 60_000;
  await get();
  assert.equal(calls.filter(call => call === 'models').length, 4);
});

test('missing CLI degrades with HTTP 200, caches for ten minutes, and can be refreshed', async t => {
  const temp = await temporaryData();
  let at = Date.now();
  let probes = 0;
  const spawnImpl = fixtureSpawn({ onCall: () => probes++, getVersion: () => null });
  const wire = await startFixture(temp.directory, { now: () => at, options: { nativeOptions: { galax: { spawnImpl } } } });
  t.after(async () => { await wire.close(); await temp.remove(); });
  const get = async (suffix = '') => {
    const response = await wire.request(path + suffix);
    assert.equal(response.status, 200);
    return response.json();
  };
  const initial = await get();
  assert.deepEqual(initial, { ok: false, artCliVersion: null, cachedAt: new Date(at).toISOString(), degraded: true, tabs: [] });
  at += 599_999;
  assert.deepEqual(await get(), initial);
  assert.equal(probes, 1);
  at++;
  assert.notEqual((await get()).cachedAt, initial.cachedAt);
  assert.equal(probes, 2);
  assert.equal((await get('?refresh=1')).degraded, true);
  assert.equal(probes, 3);
});
