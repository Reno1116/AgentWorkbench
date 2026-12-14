import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ACCOUNT_META, QuotaError, createQuotaService, readLocalQuotaAccounts } from '../lib/quotas.mjs';
import { makeServer } from '../server.mjs';

test('per-account TTL, cooldown and in-flight requests are independent, including refresh-all', async () => {
  let now = 0;
  const calls = [];
  const gate = Promise.withResolvers();
  const adapters = Object.fromEntries(ACCOUNT_META.map(({ id }) => [id, async () => {
    calls.push(id);
    if (id === 'claude-me') await gate.promise;
    return { accountKey: 'private', windows: [{ remainingPercent: 0 }] };
  }]));
  const service = createQuotaService({ adapters, now: () => now });
  const pending = service.get({ id: 'claude-me' });
  const all = service.get({ force: true });
  const fast = await service.get({ id: 'codex', force: true });
  assert.deepEqual(fast.accounts.map(a => a.id), ['codex']);
  assert.equal(fast.accounts[0].windows[0].remainingPercent, 0);
  gate.resolve();
  assert.equal((await pending).accounts.length, 1);
  assert.equal((await all).accounts.length, 5);
  assert.equal(calls.length, 5);
  assert.doesNotMatch(JSON.stringify(service.peek()), /private|accountKey/);
  calls.length = 0;
  now = 9_999;
  await service.get({ force: true });
  assert.deepEqual(calls, []);
  now = 10_000;
  await service.get({ id: 'codex', force: true });
  assert.deepEqual(calls, ['codex']);
  calls.length = 0;
  now = 70_000;
  await service.get();
  assert.deepEqual(calls, ['codex', 'claude-gala', 'codex-gala']);
  calls.length = 0;
  now = 300_000;
  await service.get();
  assert.deepEqual(calls, ACCOUNT_META.map(m => m.id));
  await assert.rejects(service.get({ id: 'unknown' }));
});

test('a reset makes a recent value stale, and only same-account errors retain the original observation', async () => {
  let now = 0, accountKey = 'first', fail = false;
  const service = createQuotaService({ now: () => now, adapters: {
    'claude-me': async () => {
      if (fail) throw new QuotaError('network', accountKey);
      return { mode: 'remote', accountKey, windows: [{ remainingPercent: 50, resetsAt: new Date(now + 5000).toISOString() }] };
    },
  } });
  const query = async () => (await service.get({ id: 'claude-me', force: true })).accounts[0];
  const initial = await query();
  assert.equal(initial.status, 'ready');
  now = 5000;
  assert.equal((await query()).status, 'stale');
  now = 10_000;
  fail = true;
  const failed = await query();
  assert.equal(failed.status, 'error');
  assert.equal(failed.updatedAt, initial.updatedAt);
  assert.deepEqual(failed.windows, initial.windows);
  accountKey = 'second';
  now += 10_000;
  const changed = await query();
  assert.equal(changed.windows, undefined);
  assert.equal(changed.updatedAt, null);
  fail = false;
  now += 10_000;
  const restored = await query();
  assert.equal(restored.status, 'ready');
  assert.equal(restored.updatedAt, new Date(now).toISOString());
  assert.equal(restored.mode, 'remote');
  assert.equal(restored.accountKey, undefined);
});

test('passive reads skip active subscriptions and never expose account keys', async () => {
  const calls = [];
  const accounts = await readLocalQuotaAccounts({
    'claude-me': async opts => { calls.push(opts); return null; },
    'codex-gala': async opts => {
      calls.push(opts);
      return { accountKey: 'private', updatedAt: new Date(0).toISOString(), budgets: [{ resetsAt: new Date(1).toISOString() }] };
    },
  }, () => 1);
  assert.deepEqual(calls, [{ passive: true }, { passive: true }]);
  assert.deepEqual(accounts.map(a => a.id), ['codex-gala']);
  assert.equal(accounts[0].status, 'stale');
  assert.equal(accounts[0].accountKey, undefined);
});

test('quota route validates account before querying and rejects cross-site requests', async t => {
  const calls = [];
  const dataRoot = await mkdtemp(join(tmpdir(), 'quota-route-'));
  const server = makeServer({ dataRoot, quotaService: { get: async opts => { calls.push(opts); return { accounts: [] }; } } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(dataRoot, { recursive: true, force: true });
  });
  const url = 'http://127.0.0.1:' + server.address().port + '/api/quotas';
  for (const suffix of ['?id=', '?id=unknown', '?id=codex&id=deepseek', '?id=__proto__']) {
    assert.equal((await fetch(url + suffix)).status, 400);
  }
  assert.equal((await fetch(url, { headers: { Origin: 'https://example.invalid' } })).status, 403);
  assert.equal((await fetch(url + '?id=deepseek&refresh=1')).status, 200);
  assert.deepEqual(calls, [{ id: 'deepseek', force: true }]);
});
