import assert from 'node:assert/strict';
import test from 'node:test';
import {
  chatHistory, mergeOverrides, mergeRoomModels, providerState, relayOptions,
  roomProviderStates, roomRoster, settingsRoster, writeOptions,
} from '../lib/control/room-inputs.mjs';

function invalidInput(run, message) {
  assert.throws(run, { statusCode: 400, code: 'INVALID_INPUT', message });
}

test('relayOptions selects keys from input and defaults and validates both limits', () => {
  assert.deepEqual(relayOptions(
    { autoStart: false, maxRelay: 10, discussion: 'ignored' },
    { autoStart: true, discussionMaxRounds: 1, dailyBudget: 60 },
    ['autoStart', 'maxRelay', 'discussionMaxRounds', 'autoMerge'],
  ), { autoStart: false, maxRelay: 10, discussionMaxRounds: 1 });
  assert.deepEqual(relayOptions({ discussionMaxRounds: 6, maxRelay: 1 }, {}),
    { discussionMaxRounds: 6, maxRelay: 1 });
  invalidInput(() => relayOptions({ autoStart: 1 }, {}), '接力开关必须是布尔值');
  for (const value of [0, 7, 1.5, '3']) {
    invalidInput(() => relayOptions({}, { discussionMaxRounds: value }), '讨论轮数上限必须在 1 到 6 之间');
  }
  for (const value of [0, 11, 1.5, '3']) {
    invalidInput(() => relayOptions({ maxRelay: value }, {}), '接力上限或日预算无效');
  }
});

test('writeOptions honors explicit settings and falls back through defaults', () => {
  assert.deepEqual(writeOptions({}, { allowMemberWrite: null, approvalTier: null }),
    { allowMemberWrite: true, approvalTier: 'auto' });
  assert.deepEqual(writeOptions({}, { allowMemberWrite: false, approvalTier: 'full' }),
    { allowMemberWrite: false, approvalTier: 'full' });
  assert.deepEqual(writeOptions(
    { allowMemberWrite: false, approvalTier: 'auto' }, { allowMemberWrite: true, approvalTier: 'full' },
  ), { allowMemberWrite: false, approvalTier: 'auto' });
  invalidInput(() => writeOptions({ allowMemberWrite: null }, {}), '允许成员修改必须是布尔值');
  invalidInput(() => writeOptions({ approvalTier: 'manual' }, {}), '审批档位必须是 auto 或 full');
});

test('roomRoster enforces membership, seat fields and the chair seat', () => {
  const room = { memberIds: ['lead', 'guest'], chair: 'lead' };
  const chairSeat = { tier: 1, alwaysReply: true, canDispatch: true };
  const guestSeat = { tier: 2, alwaysReply: false, canDispatch: false, instruction: 'review' };
  assert.deepEqual(roomRoster(room), { lead: chairSeat, guest: { tier: 1 } });
  assert.deepEqual(roomRoster(room, { guest: guestSeat }, { guest: { tier: 1 } }),
    { lead: chairSeat, guest: guestSeat });
  invalidInput(() => roomRoster(room, { outsider: guestSeat }), '席位配置无效');
  for (const guest of [
    { ...guestSeat, unknown: true }, { ...guestSeat, tier: 3 },
    { ...guestSeat, alwaysReply: 1 }, { ...guestSeat, canDispatch: 1 },
    { ...guestSeat, instruction: false },
  ]) {
    invalidInput(() => roomRoster(room, { guest }), '席位配置无效');
  }
  for (const lead of [{ tier: 2, alwaysReply: true }, { tier: 1, alwaysReply: false }, { tier: 1 }]) {
    invalidInput(() => roomRoster(room, { lead }), '总控必须是必回复的一级成员');
  }
});

test('settingsRoster fills to the default minimum in member order and falls back to the first seat', () => {
  const members = new Map([['first', {}], ['second', {}], ['third', {}]]);
  assert.deepEqual(settingsRoster(['missing', 'third'], 'second', members),
    { defaultMemberIds: ['third', 'first'], defaultChair: 'third' });
  assert.deepEqual(settingsRoster([], 'second', members),
    { defaultMemberIds: ['first', 'second'], defaultChair: 'second' });
});

test('mergeOverrides permits custom and stale-catalog models and validates effort against the global fallback', () => {
  const standard = { supportedModels: ['local'], supportedEfforts: ['low'] };
  const members = new Map([['standard', standard], ['custom', { ...standard, allowCustomModel: true }],
    ['gemini', standard]]);
  const providerStates = { standard: { model: 'local', modelEfforts: { remote: ['high'] } } };
  const snapshot = { members: { standard: { models: ['remote'], stale: false } } };
  invalidInput(() => mergeOverrides({}, { standard: { model: 'local' } }, members, providerStates, snapshot),
    '模型名称无效');
  assert.deepEqual(mergeOverrides({}, { custom: { model: 'custom-model' } }, members),
    { custom: { model: 'custom-model', effort: '' } });
  const stale = { members: { standard: { models: ['remote'], stale: true } } };
  assert.deepEqual(mergeOverrides({}, { standard: { model: 'unlisted' } }, members, providerStates, stale),
    { standard: { model: 'unlisted', effort: '' } });
  invalidInput(() => mergeOverrides({}, { standard: { model: 'bad model' } }, members, providerStates, stale),
    '模型名称无效');
  const patch = { standard: { model: '', effort: 'high' } };
  invalidInput(() => mergeOverrides({}, patch, members, providerStates, snapshot), '该成员不支持所选推理强度');
  assert.deepEqual(mergeOverrides({}, patch, members, providerStates, snapshot, { standard: { model: 'remote' } }),
    { standard: { model: '', effort: 'high' } });
  invalidInput(() => mergeOverrides({}, { gemini: { effort: 'low' } }, members), '该成员不支持所选推理强度');
});

test('mergeRoomModels filters unavailable retained patches before merging and drops empty results', () => {
  const members = new Map([['active', { supportedModels: ['local'] }], ['clear', {}]]);
  const current = { retired: { model: 'old', effort: '' }, clear: { model: 'old', effort: '' },
    outside: { model: 'old', effort: '' } };
  const ids = ['active', 'retired', 'clear'];
  assert.deepEqual(mergeRoomModels(
    current, { active: { model: 'local' }, retired: null, clear: { model: '' } },
    ids, members, {}, undefined, {}, ['active', 'retired'],
  ), { retired: { model: 'old', effort: '' }, active: { model: 'local', effort: '' } });
  invalidInput(() => mergeRoomModels(current, { outside: {} }, ids, members), '房间模型配置无效');
});

function chat(seq, text, fields = {}) {
  return { seq, type: 'message', kind: 'chat', role: 'user', text, at: seq, ...fields };
}

test('chatHistory keeps the latest 24 messages in order and enforces the 24k character window', () => {
  const events = Array.from({ length: 26 }, (_, index) => chat(index + 1, String(index + 1)));
  assert.deepEqual(chatHistory(events, 26, 'lead', new Map()),
    events.slice(1, 25).map(({ text, at }) => ({ role: 'user', content: text, at })));
  const longText = '字'.repeat(24_000);
  const longEvents = [chat(1, 'older'), chat(2, longText), chat(3, 'source')];
  assert.deepEqual(chatHistory(longEvents, 3, 'lead', new Map()), [{ role: 'user', content: longText, at: 2 }]);
  assert.deepEqual(chatHistory(longEvents, 3, 'lead', new Map(), 2, true), []);
});

test('chatHistory admits consumed interjections and preserves roles, labels and epoch', () => {
  const members = new Map([['guest', { label: '访客' }]]);
  const events = [
    chat(1, 'queued without consumption', { queued: true }),
    chat(2, 'interjection', { queued: true }),
    { seq: 3, type: 'interject-queue', status: 'consumed', refSeq: 2 },
    chat(4, 'own', { role: 'member', memberId: 'lead', channelEpoch: 0 }),
    chat(5, 'other', { role: 'member', memberId: 'guest' }),
    chat(6, 'partial', { role: 'member', memberId: 'guest', partial: true }),
    chat(7, 'source'),
  ];
  const expected = [
    { role: 'user', content: 'interjection', at: 2 },
    { role: 'assistant', content: 'own', at: 4, channelEpoch: 0 },
    { role: 'user', content: '[房间成员 访客 回复]:\nother', at: 5 },
  ];
  assert.deepEqual(chatHistory(events, 7, 'lead', members), expected);
  assert.deepEqual(chatHistory(events, 7, 'lead', members, 7, true),
    [{ ...expected[0], content: '[用户]:\ninterjection' }, ...expected.slice(1)]);
});

test('provider state is exposed only for API members and is keyed by roster ID', () => {
  const api = { accessType: 'api', defaultModel: 'remote', modelEfforts: { remote: ['high'] } };
  const cli = { ...api, accessType: 'cli' };
  const state = { model: 'remote', modelEfforts: { remote: ['high'] } };
  assert.deepEqual(providerState(api), state);
  assert.equal(providerState(cli), undefined);
  assert.equal(providerState(), undefined);
  assert.deepEqual(roomProviderStates(new Map([
    ['api-seat', { publicMember: api }],
    ['cli-seat', { publicMember: cli }],
  ])), { 'api-seat': state, 'cli-seat': undefined });
});
