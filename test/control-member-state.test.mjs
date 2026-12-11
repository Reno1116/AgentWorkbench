import assert from 'node:assert/strict';
import test from 'node:test';
import { createRegistry } from '../lib/control/adapters/index.mjs';
import { createCustomMembers } from '../lib/control/custom-members.mjs';
import { createControlStore } from '../lib/control/store.mjs';
import { temporaryData } from '../tools/control-smoke.mjs';

test('member configuration reasons are independent of gates, enabled and runtime status', async t => {
  const tmp = await temporaryData();
  t.after(() => tmp.remove());
  const store = createControlStore(tmp.directory, Date.now);
  const customMembers = createCustomMembers(store);
  const envName = 'AGENT_DIALOGUE_T1_STATE_KEY';
  const previous = process.env[envName];
  t.after(() => { if (previous === undefined) delete process.env[envName]; else process.env[envName] = previous; });

  const custom = { id: 'c-stored', label: 'Stored fixture', vendor: 'custom', protocol: 'openai', templateId: null,
    baseUrl: 'https://example.com/v1', authMode: 'stored', apiKeyEnv: null, model: 'custom-chat', effort: null,
    enabled: false };
  customMembers.add(custom);
  customMembers.add({ ...custom, id: 'c-env', label: 'Environment fixture', authMode: 'env', apiKeyEnv: envName,
    protocol: 'anthropic', templateId: 'fixture', enabled: true });
  const cli = new Map([
    ['claude-gala', { status: 'ready' }], ['claude-me', { status: 'missing' }],
    ['codex-me', { status: 'offline', detail: 'broco runner 未启动' }],
    ['codex-gala', { status: 'offline', detail: '请登录 / auth required' }],
    ['gemini', { status: 'offline', detail: '当前由工人进程托管，agy 入口停用' }],
  ]);
  const probed = new Set();
  const fixtures = new Map([...cli].map(([id, probe]) => [id, {
    async probe() { probed.add(id); return probe; }, async *dispatch() {},
  }]));
  const providers = { publicState: async () => ({ configured: false, model: '' }) };
  const registry = createRegistry(store, fixtures, { providers, customMembers });
  const configured = registry.catalog();
  configured.get('claude-me').enabled = false;
  const gates = { status: 'ok', channels: {} };
  const provider = (configured, model, more) => ({ configured, model, baseUrl: 'https://example.com/v1', ...more });
  const states = {
    glm: provider(false, 'glm-chat'),
    deepseek: provider(true, '', { scopeMismatch: true }),
    gala: provider(false, '', { keySource: 'local-claude' }),
    'c-stored': provider(true, 'custom-chat'),
    'c-env': provider(false, 'custom-chat'),
  };
  delete process.env[envName];
  const before = await registry.members(gates, configured, states);
  const rows = [
    ['claude-gala', 'configured', 'ok'], ['claude-me', 'unconfigured', 'cli_missing'],
    ['codex-me', 'configured', 'ok'], ['codex-gala', 'unconfigured', 'cli_unauthed'],
    ['gemini', 'configured', 'ok'], ['glm', 'unconfigured', 'no_key'],
    ['deepseek', 'unconfigured', 'scope_mismatch'], ['gala', 'unconfigured', 'no_model'],
    ['c-stored', 'configured', 'ok'], ['c-env', 'unconfigured', 'env_missing'],
  ];
  for (const [id, configState, configReason] of rows) {
    const member = before.get(id).publicMember;
    assert.deepEqual([member.configState, member.configReason], [configState, configReason], id);
    if (!member.enabled || member.gated) assert.deepEqual([member.status, member.available], ['disabled', false], id);
  }
  assert.deepEqual(probed, new Set(cli.keys()));
  const { publicMember: cliMember } = before.get('claude-gala');
  assert.deepEqual([cliMember.kind, cliMember.protocol, cliMember.authMode, cliMember.baseUrl, cliMember.hasKey,
    cliMember.origin, cliMember.templateId, cliMember.apiKeyEnv, cliMember.gated],
  ['cli', null, 'cli', null, false, 'builtin', null, null, true]);
  assert.equal(before.get('gala').publicMember.hasKey, true);
  assert.equal(configured.get('c-env').channel, undefined);

  store.saveSettings({ memberOverrides: { gala: { model: 'gala-override' } } });
  process.env[envName] = 'test-value-123456';
  states['c-stored'] = provider(false, 'custom-chat', { scopeMismatch: true });
  states['c-env'] = provider(true, 'custom-chat', { keySource: 'env' });
  const after = await registry.members(gates, configured, states);
  assert.equal(after.get('gala').publicMember.configReason, 'ok');
  assert.equal(after.get('c-stored').publicMember.configReason, 'scope_mismatch');
  const { publicMember } = after.get('c-env');
  assert.deepEqual([publicMember.origin, publicMember.kind, publicMember.protocol, publicMember.authMode,
    publicMember.apiKeyEnv, publicMember.hasKey, publicMember.templateId, publicMember.baseUrl,
    publicMember.configState, publicMember.configReason, publicMember.gated, publicMember.available],
  ['custom', 'api', 'anthropic', 'env', envName, true, 'fixture', 'https://example.com/v1', 'configured', 'ok', false, true]);
  assert.deepEqual(publicMember.capabilities, ['read']);
  assert.equal(publicMember.writeTransport, 'none');
  assert.equal(JSON.stringify(publicMember).includes(process.env[envName]), false);

  states['c-env'] = provider(true, '');
  states['c-stored'] = provider(true, '');
  const withoutModel = await registry.members(gates, configured, states);
  assert.equal(withoutModel.get('c-env').publicMember.configReason, 'no_model');
  assert.equal(withoutModel.get('c-stored').publicMember.configReason, 'no_model');
  states['c-stored'] = provider(false, '');
  assert.equal((await registry.members(gates, configured, states)).get('c-stored').publicMember.configReason, 'no_key');
});
