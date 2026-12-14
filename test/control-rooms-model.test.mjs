import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixtureAdapter } from '../lib/control/adapters/fixture.mjs';
import { createRoomService } from '../lib/control/rooms.mjs';
import { createControlStore } from '../lib/control/store.mjs';
import { defaultFixtures, readStream, startFixture, temporaryData } from '../tools/control-smoke.mjs';

const codex = 'codex-me';
const claude = 'claude-gala';
const project = 'agent-dialogue';
const invalidInput = { statusCode: 400, code: 'INVALID_INPUT' };

test('room models use the fresh catalog, preset fallback, and stale format validation', async t => {
  const tmp = await temporaryData();
  t.after(tmp.remove);
  const members = new Map([
    [codex, { allowCustomModel: false, supportedModels: ['preset'], supportedEfforts: ['high'] }],
    [claude, { allowCustomModel: false, supportedModels: ['sonnet'], supportedEfforts: [] }],
  ]);
  let entry = { models: ['hardware/catalog-model'], stale: false };
  const store = createControlStore(tmp.directory, Date.now);
  const rooms = createRoomService({
    store, now: Date.now, repositoryRoot: tmp.directory, registry: { catalog: () => members },
    catalog: { snapshot: async () => ({ members: { [codex]: entry } }) },
  });
  async function create(model) {
    const body = { title: 'Catalog fixture', project, memberIds: [codex, claude], memberModels: { [codex]: { model } } };
    return rooms.create(body, members, await rooms.modelSnapshot(body));
  }

  await assert.rejects(create('unknown-model'), invalidInput);
  await assert.rejects(create('preset'), invalidInput);
  const room = await create('hardware/catalog-model');
  assert.deepEqual(store.room(room.id).memberModels, { [codex]: { model: 'hardware/catalog-model', effort: '' } });
  entry = { models: [], stale: false };
  assert.equal((await create('preset')).memberModels[codex].model, 'preset');
  await assert.rejects(create('hardware/catalog-model'), invalidInput);
  entry = { models: ['hardware/catalog-model'], stale: true };
  assert.equal((await create('unknown-model')).memberModels[codex].model, 'unknown-model');
  await assert.rejects(create('invalid model'), invalidInput);
});

test('room model writes validate atomically, persist, merge fields, and prune removed members', async t => {
  const tmp = await temporaryData();
  const wire = await startFixture(tmp.directory);
  t.after(async () => { await wire.close(); await tmp.remove(); });
  const { token } = await wire.bootstrap();
  const memberIds = [claude, codex, 'gemini'];
  const memberModels = { [codex]: { model: 'fixture-codex' }, [claude]: { model: 'sonnet' } };
  const badCreate = await wire.write('/rooms', token, {
    title: 'Invalid room', project, memberIds, memberModels: { 'claude-me': { model: 'sonnet' } },
  });
  assert.equal(badCreate.status, 400);
  assert.equal((await badCreate.json()).code, 'INVALID_INPUT');

  const room = await wire.create(token, { memberIds, memberModels });
  const path = `/rooms/${room.id}`;
  const meta = join(tmp.directory, 'control', 'rooms', room.id, 'meta.json');
  const before = await readFile(meta, 'utf8');
  const readRoom = async () => (await (await wire.request(`/api/control${path}`)).json()).room;
  const patch = body => wire.write(path, token, body, { method: 'PATCH' });
  assert.equal(room.schema, 1);
  assert.deepEqual((await readRoom()).memberModels, {
    [codex]: { model: 'fixture-codex', effort: '' }, [claude]: { model: 'sonnet', effort: '' },
  });
  for (const invalid of [null, [], { 'claude-me': { model: 'sonnet' } }, { [codex]: { model: 1 } },
    { [codex]: { extra: 'field' } }, { gemini: { effort: 'high' } }, { [codex]: { effort: 'unknown' } }]) {
    const response = await patch({ memberModels: invalid });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, 'INVALID_INPUT');
  }
  assert.equal(await readFile(meta, 'utf8'), before);
  assert.equal((await patch({ memberModels: { [codex]: { effort: 'high' } } })).status, 200);
  assert.deepEqual(JSON.parse(await readFile(meta, 'utf8')).memberModels, {
    [codex]: { model: 'fixture-codex', effort: 'high' }, [claude]: { model: 'sonnet', effort: '' },
  });
  assert.equal((await patch({ memberIds: [codex, 'gemini'] })).status, 200);
  assert.deepEqual((await readRoom()).memberModels, { [codex]: { model: 'fixture-codex', effort: 'high' } });
});

test('patching an active turn leaves its parameters intact and the next turn uses the saved overrides', { timeout: 10_000 }, async t => {
  const tmp = await temporaryData();
  const fixtures = defaultFixtures();
  const calls = [];
  const firstTurnStarted = Promise.withResolvers();
  const holdFirstTurn = Promise.withResolvers();
  fixtures.set(codex, fixtureAdapter(codex, {
    async respond({ model, effort, signal }) {
      calls.push({ model, effort, signal });
      if (calls.length === 1) {
        firstTurnStarted.resolve();
        await holdFirstTurn.promise;
      }
      return 'Fixture reply';
    },
  }));
  let now = Date.now();
  const wire = await startFixture(tmp.directory, { fixtures, now: () => now });
  let stream;
  t.after(async () => {
    holdFirstTurn.resolve();
    stream?.close();
    await wire.close();
    await tmp.remove();
  });
  const { token } = await wire.bootstrap();
  const global = { model: 'global-codex', effort: 'high' };
  assert.equal((await wire.write('/settings', token, { memberOverrides: { [codex]: global } }, { method: 'PATCH' })).status, 200);
  const room = await wire.create(token, { allowMemberWrite: false, memberModels: { [codex]: { model: 'room-codex' } } });
  const path = `/rooms/${room.id}`;
  const patch = fields => wire.write(path, token, { memberModels: { [codex]: fields } }, { method: 'PATCH' });
  stream = await readStream(wire.base, `/api/control${path}/events`);
  const wait = status => stream.until(frame => frame.event === 'status' && frame.data.memberId === codex && frame.data.status === status);
  const send = async () => {
    now += 2100;
    assert.equal((await wire.write(`${path}/messages`, token, { text: `@${codex} fixture` })).status, 202);
    await wait('working');
  };

  await send();
  await firstTurnStarted.promise;
  assert.equal((await patch({ model: '', effort: 'low' })).status, 200);
  holdFirstTurn.resolve();
  await wait('idle');
  assert.equal(calls[0].signal.aborted, false);
  await send();
  await wait('idle');
  const cleared = await patch({ model: '', effort: '' });
  assert.equal(cleared.status, 200);
  assert.deepEqual((await cleared.json()).room.memberModels, {});
  await send();
  await wait('idle');
  assert.deepEqual(calls.map(({ model, effort }) => ({ model, effort })), [
    { model: 'room-codex', effort: 'high' }, { model: 'global-codex', effort: 'low' }, global,
  ]);
});
