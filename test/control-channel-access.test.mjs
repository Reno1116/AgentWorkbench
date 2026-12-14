import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { createRegistry } from '../lib/control/adapters/index.mjs';
import { decideNext } from '../lib/control/relay.mjs';
import { createControlStore } from '../lib/control/store.mjs';
import { defaultFixtures, startFixture, temporaryData } from '../tools/control-smoke.mjs';

test('授权只影响自动接力，讨论、派工及汇报都检查，手动派工保持待确认', () => {
  const room = { roster: { lead: { tier: 1, canDispatch: true }, dev: { tier: 2 } },
    memberIds: ['lead', 'dev'], autoStart: true, maxRelay: 5 };
  const request = { room, availableIds: room.memberIds, turns: 1, used: 1, wave: { depth: 1 },
    replies: [{ memberId: 'lead', sourceSeq: 1, text: '@dev 请继续' }] };
  assert.equal(decideNext(request).wave.items[0].memberId, 'dev');
  for (const access of [() => ({ relay: false }), () => ({ autoCall: false })]) {
    assert.equal(decideNext({ ...request, access }).actions[0].memberId, 'dev');
    assert.deepEqual(decideNext({ ...request, access, replies: [{ memberId: 'dev', text: 'done' }] }), {});
    assert.deepEqual(decideNext({ ...request, access, room: { ...room, discussion: true,
      roster: { ...room.roster, dev: { tier: 1 } } } }), {});
  }
});

test('渠道授权保存后重读，检测不暴露工作区、聊天记录或模型回复，禁用后立即拒绝', async t => {
  const tmp = await temporaryData();
  const fixtures = defaultFixtures();
  let calls = 0;
  let diagnostic;
  fixtures.set('codex-me', {
    async probe() { return { status: 'ready' }; },
    async *dispatch(req) {
      calls++;
      diagnostic = req;
      yield { type: 'message', text: 'private fixture response' };
    },
  });
  const wire = await startFixture(tmp.directory, { fixtures });
  t.after(async () => { await wire.close(); await tmp.remove(); });
  const { token } = await wire.bootstrap();
  const write = (op, body = {}) => wire.write('/members/codex-me/' + op, token, body,
    { method: op === 'access' ? 'PATCH' : 'POST' });
  assert.equal((await wire.write('/members/codex-me/access', null, { connect: true }, { method: 'PATCH' })).status, 403);
  assert.equal((await write('access', { relay: 'yes' })).status, 400);
  assert.equal((await write('connect')).status, 403);
  assert.equal((await write('install')).status, 200);
  assert.equal(calls, 0);
  const result = await write('access', { connect: true, relay: false, models: false });
  assert.equal(result.status, 200);
  const persisted = createRegistry(createControlStore(tmp.directory, Date.now), fixtures).channelAccess('codex-me');
  assert.deepEqual((await result.json()).access, persisted);
  assert.equal(persisted.relay, false);
  assert.equal((await wire.write('/models/codex-me/refresh', token, {})).status, 403);
  assert.equal((await wire.write('/members/test', token,
    { memberId: 'codex-me', protocol: 'openai', baseUrl: 'https://example.com/v1' })).status, 403);
  assert.equal((await wire.write('/members/test', token,
    { protocol: 'openai', baseUrl: 'https://example.com/v1', model: 'ccs-gala/paused' })).status, 409);
  assert.equal((await write('connect', { prompt: 'user prompt' })).status, 400);
  const reply = await (await write('connect')).json();
  assert.equal(reply.ok, true);
  assert.ok(!JSON.stringify(reply).includes('private'));
  assert.equal(diagnostic.permissionMode, 'read_only');
  assert.equal((await diagnostic.onPermissionRequest({})).decision, 'deny');
  assert.deepEqual(diagnostic.history, []);
  assert.ok(!existsSync(diagnostic.project));
  assert.equal((await write('connect')).status, 429);
  assert.equal((await wire.write('/members/codex-me', token, { enabled: false }, { method: 'PATCH' })).status, 200);
  assert.equal((await write('connect')).status, 409);
  assert.equal((await write('install')).status, 409);
  assert.equal(calls, 1);
});

test('暂停公司 Codex 时不修改成员启用配置，也不启动本机工具', async t => {
  const tmp = await temporaryData();
  t.after(() => tmp.remove());
  const previous = process.env.AGENT_WORKBENCH_ENABLE_COMPANY_CODEX;
  t.after(() => {
    if (previous === undefined) delete process.env.AGENT_WORKBENCH_ENABLE_COMPANY_CODEX;
    else process.env.AGENT_WORKBENCH_ENABLE_COMPANY_CODEX = previous;
  });
  delete process.env.AGENT_WORKBENCH_ENABLE_COMPANY_CODEX;
  const registry = createRegistry(createControlStore(tmp.directory, Date.now));
  const member = registry.catalog().get('codex-gala');
  const gates = { status: 'ok', channels: { 'codex-gala': true } };
  const row = (await registry.members(gates, new Map([[member.id, member]]))).get(member.id);
  assert.equal(row.publicMember.enabled, true);
  assert.equal(row.publicMember.gated, true);
  assert.equal(row.publicMember.available, false);
  assert.match(row.publicMember.detail, /暂停/);
});
