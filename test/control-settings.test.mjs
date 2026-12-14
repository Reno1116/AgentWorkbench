import assert from 'node:assert/strict';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { claudeGala } from '../lib/control/adapters/claude-gala.mjs';
import { claudeMe } from '../lib/control/adapters/claude-me.mjs';
import { codexMe } from '../lib/control/adapters/codex-me.mjs';
import { gemini } from '../lib/control/adapters/gemini.mjs';
import { defaultFixtures, readStream, startFixture, temporaryData } from '../tools/control-smoke.mjs';

const api = '/api/control';
const defaultMemberIds = ['claude-gala', 'codex-me', 'claude-me', 'gemini'];
test('room review switches default on create, fall back off for historical rooms and persist explicit changes', async t => {
  const tmp = await temporaryData();
  const wire = await startFixture(tmp.directory);
  t.after(async () => { await wire.close(); await tmp.remove(); });
  const { token, templates } = await wire.bootstrap();
  assert.ok(templates.every(template => !template.memberIds.includes('claude-gala')));
  const switches = ({ autoReview, autoMerge }) => ({ autoReview, autoMerge });
  const readRoom = async id => (await (await wire.request(`${api}/rooms/${id}`)).json()).room;

  for (const fields of [{}, { templateId: 'review-room' }]) {
    const created = await wire.create(token, { ...fields, ...(fields.templateId && { memberIds: undefined }) });
    assert.deepEqual(switches(created), { autoReview: true, autoMerge: false });

    const meta = join(tmp.directory, 'control', 'rooms', created.id, 'meta.json');
    const saved = JSON.parse(await readFile(meta, 'utf8'));
    delete saved.autoReview;
    delete saved.autoMerge;
    await writeFile(meta, JSON.stringify(saved));
    assert.deepEqual(switches(await readRoom(created.id)), { autoReview: false, autoMerge: false });
    assert.deepEqual(switches((await wire.bootstrap()).rooms.find(room => room.id === created.id)), { autoReview: false, autoMerge: false });
    const patch = body => wire.write(`/rooms/${created.id}`, token, body, { method: 'PATCH' });
    assert.equal((await patch({ autoReview: 'true' })).status, 400);
    assert.equal((await patch({ autoReview: true, autoMerge: true })).status, 200);
    const updated = await readRoom(created.id);
    assert.deepEqual(switches(updated), { autoReview: true, autoMerge: true });
    assert.equal(updated.schema, created.schema);
  }
  const explicit = await wire.create(token, { autoReview: false, autoMerge: true });
  assert.deepEqual(switches(explicit), { autoReview: false, autoMerge: true });
});

const expectedDefaults = {
  schema: 1, defaultMemberIds, defaultChair: 'claude-gala',
  autoStart: false, onlyChairReads: false, dailyBudget: 60,
  memberOverrides: {
    'claude-gala': { model: '', effort: '' }, 'claude-me': { model: '', effort: '' },
    'codex-me': { model: '', effort: 'high' }, gemini: { model: '', effort: '' },
  },
};

test('旧房间补齐讨论默认值，创建与更新验证轮数并保留旧流程字段', async t => {
  const tmp = await temporaryData();
  const wire = await startFixture(tmp.directory);
  t.after(async () => { await wire.close(); await tmp.remove(); });
  const { token, templates } = await wire.bootstrap();
  for (const template of templates) {
    assert.equal(template.discussion, false);
    assert.equal(template.discussionMaxRounds, 3);
  }

  const legacy = await wire.create(token);
  const extended = await wire.create(token, { autoStart: true, onlyChairReads: true, maxRelay: 2 });
  const create = body => wire.write('/rooms', token, { title: '讨论设置', project: 'agent-dialogue', ...body });
  const patch = (room, body) => wire.write(`/rooms/${room.id}`, token, body, { method: 'PATCH' });
  const readRoom = async room => (await (await wire.request(`${api}/rooms/${room.id}`)).json()).room;
  const discussionFields = ({ discussion, discussionMaxRounds }) => ({ discussion, discussionMaxRounds });
  for (const room of [legacy, extended]) {
    assert.deepEqual(discussionFields(room), { discussion: false, discussionMaxRounds: 3 });
    const meta = join(tmp.directory, 'control', 'rooms', room.id, 'meta.json');
    const saved = JSON.parse(await readFile(meta, 'utf8'));
    delete saved.discussion;
    delete saved.discussionMaxRounds;
    await writeFile(meta, JSON.stringify(saved));
    assert.deepEqual(discussionFields(await readRoom(room)), { discussion: false, discussionMaxRounds: 3 });
  }

  for (const value of [0, 7, 1.5, '3', null, Number.MAX_SAFE_INTEGER + 1]) {
    for (const submit of [create, body => patch(extended, body)]) {
      const invalid = await submit({ discussion: true, discussionMaxRounds: value });
      assert.equal(invalid.status, 400);
      assert.equal((await invalid.json()).error, '讨论轮数上限必须在 1 到 6 之间');
    }
  }
  assert.equal((await create({ discussion: 'true' })).status, 400);
  assert.equal((await patch(extended, { discussion: null })).status, 400);
  assert.deepEqual(discussionFields(await readRoom(extended)), { discussion: false, discussionMaxRounds: 3 });

  assert.equal((await patch(legacy, { discussion: false, discussionMaxRounds: 1 })).status, 200);
  assert.equal((await readRoom(legacy)).schema, 1);
  assert.equal((await patch(legacy, { discussion: true })).status, 200);
  const upgraded = await readRoom(legacy);
  assert.equal(upgraded.schema, 2);
  assert.deepEqual(discussionFields(upgraded), { discussion: true, discussionMaxRounds: 1 });

  const created = await wire.create(token, { discussion: true, discussionMaxRounds: 6 });
  assert.equal(created.schema, 2);
  assert.deepEqual(discussionFields(created), { discussion: true, discussionMaxRounds: 6 });
  assert.equal((await patch(extended, { discussion: true, discussionMaxRounds: 6 })).status, 200);
  assert.equal((await patch(extended, { discussion: false })).status, 200);
  const updated = await readRoom(extended);
  assert.deepEqual(discussionFields(updated), { discussion: false, discussionMaxRounds: 6 });
  for (const key of ['schema', 'autoStart', 'onlyChairReads', 'maxRelay', 'dailyBudget', 'autoReview', 'autoMerge']) {
    assert.equal(updated[key], extended[key]);
  }
});

test('settings validate partial updates atomically, persist across restart, and supply new-room defaults', async t => {
  const tmp = await temporaryData();
  let wire = await startFixture(tmp.directory);
  t.after(async () => { await wire.close(); await tmp.remove(); });
  const boot = await wire.bootstrap();
  assert.deepEqual(boot.settings, expectedDefaults);
  const stored = join(tmp.directory, 'control');
  await writeFile(join(stored, 'adapters.json'), JSON.stringify({
    schema: 1, members: [{ id: 'codex', enabled: true }],
  }));
  const { members } = await wire.bootstrap();
  assert.equal(members.some(({ id }) => id === 'codex'), false);
  assert.deepEqual(members.find(({ id }) => id === 'codex-me').capabilities, ['read', 'write', 'review']);
  const settingsFile = join(stored, 'settings.json');
  const before = await readFile(settingsFile, 'utf8');
  assert.deepEqual(JSON.parse(before), expectedDefaults);
  const patch = body => wire.write('/settings', boot.token, body, { method: 'PATCH' });

  const oldRoom = await wire.create(boot.token);
  for (const body of [
    { defaultMemberIds: ['codex-me', 'not-registered'] }, { defaultMemberIds: ['claude-gala', 'claude-gala'] },
    { defaultMemberIds: ['claude-gala'] }, { defaultMemberIds: [...boot.members.map(member => member.id), 'ninth'] },
    { defaultChair: 'deepseek' }, { defaultChair: null }, { memberOverrides: [] },
    { memberOverrides: { 'not-registered': { model: 'model' } } },
    { memberOverrides: { 'claude-me': { model: 'short', effort: 'high' } } },
    { memberOverrides: { 'codex-me': { effort: 'invalid' } } },
    { memberOverrides: { gemini: { effort: 'invalid' } } },
    { memberOverrides: { 'claude-me': { model: 'model;echo' } } },
    { memberOverrides: { 'claude-me': { model: 'model\n' } } },
    { memberOverrides: { gemini: { model: 'x'.repeat(65) } } },
    { memberOverrides: { gemini: { model: 124 } } },
    { memberOverrides: { gemini: { model: 'fixture', cwd: '.' } } },
  ]) assert.equal((await patch(body)).status, 400);
  assert.equal(await readFile(settingsFile, 'utf8'), before);
  const missingChair = await patch({ defaultMemberIds: ['codex-me', 'claude-me'] });
  assert.equal(missingChair.status, 400);
  assert.equal((await missingChair.json()).code, 'UNKNOWN_MEMBER');
  assert.equal(await readFile(settingsFile, 'utf8'), before);
  const reducedMembers = ['claude-gala', 'codex-me'];
  const memberOnly = await patch({ defaultMemberIds: reducedMembers });
  assert.equal(memberOnly.status, 200);
  const { settings } = await memberOnly.json();
  assert.equal(settings.defaultChair, 'claude-gala');
  assert.deepEqual(settings.defaultMemberIds, reducedMembers);

  const defaultMemberIds = ['claude-me', 'codex-me', 'deepseek'];
  const [defaults, adapter] = await Promise.all([
    patch({ defaultMemberIds, defaultChair: 'claude-me' }),
    patch({ memberOverrides: { 'codex-me': { model: 'gpt-6.2-sol' }, deepseek: { model: 'deepseek-flash', effort: '' } } }),
  ]);
  assert.equal(defaults.status, 200);
  assert.equal(adapter.status, 200);
  const expected = {
    ...expectedDefaults, defaultMemberIds, defaultChair: 'claude-me',
    memberOverrides: { ...expectedDefaults.memberOverrides, 'codex-me': { model: 'gpt-6.2-sol', effort: 'high' }, deepseek: { model: 'deepseek-flash', effort: '' } },
  };
  const saved = await readFile(settingsFile, 'utf8');
  assert.deepEqual(JSON.parse(saved), expected);
  assert.ok(!(await readdir(stored)).some(name => name.startsWith('settings.json.')));
  const detail = await (await wire.request(`${api}/rooms/${oldRoom.id}`)).json();
  assert.deepEqual(detail.room.memberIds, oldRoom.memberIds);

  await wire.close();
  wire = await startFixture(tmp.directory);
  const restarted = await wire.bootstrap();
  assert.deepEqual(restarted.settings, expected);
  assert.equal(await readFile(settingsFile, 'utf8'), saved);
  const read = await wire.write('/settings', restarted.token, undefined, { method: 'GET' });
  assert.equal(read.status, 200);
  assert.deepEqual(await read.json(), { settings: expected });
  const roomResponse = await wire.write('/rooms', restarted.token, { title: '设置默认成员', project: 'agent-dialogue' });
  assert.equal(roomResponse.status, 201);
  const { room } = await roomResponse.json();
  assert.deepEqual(room.memberIds, defaultMemberIds);
  assert.equal(room.chair, 'claude-me');
});

test('nine built-ins are listed, eight fit in a room, and legacy invalid overrides are cleared on read only', async t => {
  const tmp = await temporaryData();
  const wire = await startFixture(tmp.directory);
  t.after(async () => { await wire.close(); await tmp.remove(); });
  const { token, members, settings } = await wire.bootstrap();
  const builtinIds = members.map(({ id }) => id);
  assert.equal(builtinIds.length, 9);
  assert.ok(builtinIds.includes('galax'));
  const memberIds = builtinIds.filter(id => id !== 'galax');
  const create = ids => wire.write('/rooms', token, { title: '房间人数', project: 'agent-dialogue', memberIds: ids });
  assert.equal((await create(builtinIds)).status, 400);
  assert.equal((await create(memberIds)).status, 201);
  const legacy = { ...settings, defaultMemberIds: memberIds, memberOverrides: {
    gemini: { model: 'gemini-fixture', effort: 'medium' }, 'codex-me': { model: 'invalid model', effort: 'high' },
  } };
  const file = join(tmp.directory, 'control', 'settings.json');
  await writeFile(file, JSON.stringify(legacy));
  const read = await wire.write('/settings', token, undefined, { method: 'GET' });
  assert.equal(read.status, 200);
  assert.deepEqual((await read.json()).settings, { ...legacy, memberOverrides: {
    gemini: { model: 'gemini-fixture', effort: '' }, 'codex-me': { model: '', effort: 'high' },
  } });
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), legacy);
  const patch = await wire.write('/settings', token, { memberOverrides: { gemini: { effort: 'medium' } } }, { method: 'PATCH' });
  assert.equal(patch.status, 400);
  assert.equal((await patch.json()).code, 'INVALID_INPUT');
});

test('four active adapters receive saved model and supported effort on their actual fixture command lines', async t => {
  const tmp = await temporaryData();
  const invocations = new Map();
  const fixtures = defaultFixtures();
  const fixture = id => args => {
    invocations.set(id, args);
    const script = id === 'gemini'
      ? `const printArg = process.argv.slice(1).find(part => part.startsWith('--print=')); if (!printArg || !printArg.includes('只读') || !printArg.includes('@all')) process.exit(2); console.log('agy fixture');`
      : `console.log('wrapper fixture');`;
    return { command: process.execPath, args: ['-e', script, '--', ...(id === 'gemini' ? args : [])] };
  };
  fixtures.set('claude-gala', claudeGala({ fixture: fixture('claude-gala') }));
  fixtures.set('claude-me', claudeMe({ fixture: fixture('claude-me') }));
  fixtures.set('codex-me', codexMe({ fixture: fixture('codex-me'), args: ['-Effort', 'low'] }));
  fixtures.set('gemini', gemini({ fixture: fixture('gemini') }));
  // Keep this argv regression test on the legacy one-shot paths.
  for (const id of ['claude-gala', 'codex-me']) {
    const wrapper = fixtures.get(id);
    fixtures.set(id, { ...wrapper, dispatch: req => wrapper.dispatch({ ...req, onPermissionRequest: undefined }) });
  }
  const wire = await startFixture(tmp.directory, { fixtures });
  let stream;
  t.after(async () => { stream?.close(); await wire.close(); await tmp.remove(); });
  const { token, members } = await wire.bootstrap();
  const catalog = new Map(members.map(member => [member.id, member]));
  for (const id of ['claude-gala', 'claude-me']) {
    assert.deepEqual(catalog.get(id).supportedModels, ['opus', 'sonnet', 'haiku']);
  }
  assert.deepEqual(catalog.get('claude-gala').supportedEfforts, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(catalog.get('claude-me').supportedEfforts, []);
  assert.deepEqual(catalog.get('codex-me').supportedModels, ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-sol', 'gpt-6-astra']);
  assert.deepEqual(catalog.get('codex-me').supportedEfforts, ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
  assert.deepEqual(catalog.get('gemini').supportedModels, []);
  assert.equal(catalog.has('codex'), false);
  assert.deepEqual(catalog.get('codex-gala').supportedEfforts, catalog.get('codex-me').supportedEfforts);
  assert.deepEqual(catalog.get('gemini').supportedEfforts, []);
  assert.deepEqual(catalog.get('gala').supportedEfforts, ['low', 'medium', 'high']);
  assert.deepEqual(catalog.get('glm').supportedEfforts, ['low', 'high', 'max']);
  assert.deepEqual(catalog.get('deepseek').supportedEfforts, ['low', 'high', 'max']);
  assert.ok(members.every(member => member.allowCustomModel));

  const memberOverrides = {
    'claude-gala': { model: 'provider/claude:fixture.v1' }, 'claude-me': { model: 'haiku' },
    'codex-me': { model: 'gpt-6.2-astra', effort: 'xhigh' }, gemini: { model: 'gemini-fixture' },
  };
  assert.equal((await wire.write('/settings', token, { memberOverrides }, { method: 'PATCH' })).status, 200);
  const room = await wire.create(token, { memberIds: defaultMemberIds });
  const url = `/rooms/${room.id}`;
  stream = await readStream(wire.base, `${api}${url}/events`);
  const response = await wire.write(`${url}/messages`, token, { text: '@all 设置透传 fixture', mode: 'read_only' });
  assert.equal(response.status, 202);
  assert.deepEqual((await response.json()).routed, defaultMemberIds);
  const terminals = new Map();
  while (terminals.size < 4) {
    const { data } = await stream.until(frame => frame.event === 'status' && ['idle', 'error', 'offline'].includes(frame.data.status));
    terminals.set(data.memberId, data.status);
  }
  assert.deepEqual([...terminals.values()], ['idle', 'idle', 'idle', 'idle']);
  assert.deepEqual(invocations.get('claude-gala').slice(4), ['-ReadOnly', '-Model', 'provider/claude:fixture.v1']);
  assert.deepEqual(invocations.get('claude-me').slice(4), ['-Model', 'haiku']);
  assert.deepEqual(invocations.get('codex-me').slice(4), ['-Model', 'gpt-6.2-astra', '-Effort', 'xhigh']);
  assert.deepEqual(invocations.get('gemini').slice(0, -1), [
    '--disable-slash-commands', '--output-format', 'text', '--model', 'gemini-fixture',
  ]);
  assert.match(invocations.get('gemini').at(-1), /^--print=.*只读[\s\S]*@all/u);
});
