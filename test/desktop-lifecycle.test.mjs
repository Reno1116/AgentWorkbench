import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { desktopLifecycle } from '../lib/desktop-lifecycle.mjs';
import { defaultFixtures, startFixture, temporaryData } from '../tools/control-smoke.mjs';
import { fixtureAdapter } from '../lib/control/adapters/fixture.mjs';

test('普通启动不暴露管理状态，未知状态拒绝退出，写入完成才可停机', () => {
  assert.equal(desktopLifecycle({}), undefined);
  const gate = desktopLifecycle({ WORKBENCH_PIPE: 'fixture' });
  assert.equal(gate.command('stop'), 'tasks');
  gate.roomsBusy = () => false;
  assert.equal(gate.begin(), false);
  assert.equal(gate.command('activate'), 'active');
  assert.equal(gate.begin(), true);
  assert.equal(gate.command('stop'), 'writing');
  gate.end();
  assert.equal(gate.command('stop'), 'closing');
  assert.equal(gate.command('activate'), 'closing');
  assert.equal(gate.begin(), false);
});

test('桌面重启保护真实房间任务，停机后新请求无法派单', async t => {
  const temp = await temporaryData();
  const fixtures = defaultFixtures();
  const unblock = Promise.withResolvers();
  fixtures.set('codex-me', fixtureAdapter('codex-me', { respond: async () => {
    await unblock.promise;
    return '完成';
  } }));
  const lifecycle = desktopLifecycle({ WORKBENCH_PIPE: 'test', WORKBENCH_INSTANCE: 'fixture', WORKBENCH_BUILD: 'ABC' });
  const wire = await startFixture(temp.directory, { fixtures, lifecycle });
  t.after(async () => { unblock.resolve(); await wire.close(); await temp.remove(); });
  const health = await (await fetch(wire.base + '/api/health')).json();
  assert.equal(health.instance, 'fixture');
  assert.equal(health.build, 'ABC');
  assert.equal(health.pid, process.pid);
  assert.equal(health.pipe, undefined);
  const { token } = await wire.bootstrap();
  assert.equal((await wire.write('/rooms', token, {})).status, 503);
  lifecycle.command('activate');
  const room = await wire.create(token, { allowMemberWrite: false });
  const send = () => wire.write('/rooms/' + room.id + '/messages', token, { text: '@codex-me 测试' });
  assert.equal((await send()).status, 202);
  assert.equal(lifecycle.command('stop'), 'tasks');
  unblock.resolve();
  for (let i = 0; i < 100 && lifecycle.roomsBusy(); i++) await delay(30);
  assert.equal(lifecycle.command('stop'), 'closing');
  assert.equal((await send()).status, 503);
});
