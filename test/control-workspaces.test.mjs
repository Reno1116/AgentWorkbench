import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { requireLocalOrigin } from '../lib/control/security.mjs';
import { readStream, startFixture, temporaryData } from '../tools/control-smoke.mjs';

async function setup(t, folderPicker, now = Date.now) {
  const temp = await temporaryData();
  let wire;
  t.after(async () => {
    await wire?.close();
    await temp.remove();
  });
  wire = await startFixture(temp.directory, { options: { folderPicker }, now });
  const { token } = await wire.bootstrap();
  const config = join(temp.directory, 'control', 'projects.json');
  const post = (path, body, origin = wire.base) => wire.write(path, token, body, {
    headers: origin ? { Origin: origin } : {},
  });
  return {
    ...temp, config, wire, token,
    pick: origin => post('/workspaces/pick-folder', {}, origin),
    create: (token, label) => post('/workspaces', { token, label }),
    read: () => readFile(config, 'utf8'),
  };
}

test('picker cancellation is a no-op, a concurrent request receives 409, and invalid origins receive 403', async t => {
  const opened = Promise.withResolvers();
  const result = Promise.withResolvers();
  let calls = 0;
  const ctx = await setup(t, () => {
    calls++;
    opened.resolve();
    return result.promise;
  });
  const before = await ctx.read();
  assert.equal((await ctx.pick('http://example.invalid')).status, 403);
  assert.equal((await ctx.pick(null)).status, 403);
  const originRequest = {
    headersDistinct: { host: ['127.0.0.1:4517'], origin: ['http://127.0.0.1:4517'] },
    socket: { remoteAddress: '192.0.2.2' },
  };
  assert.throws(() => requireLocalOrigin(originRequest, 4517, { requireOrigin: true }), { statusCode: 403 });
  for (const remoteAddress of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
    assert.doesNotThrow(() => requireLocalOrigin({ ...originRequest, socket: { remoteAddress } }, 4517, { requireOrigin: true }));
  }
  assert.equal(calls, 0);

  const first = ctx.pick();
  await opened.promise;
  try {
    const second = await ctx.pick();
    assert.equal(second.status, 409);
    assert.equal((await second.json()).code, 'FOLDER_PICKER_BUSY');
  } finally { result.resolve(null); }
  const cancelled = await first;
  assert.equal(cancelled.status, 200);
  assert.deepEqual(await cancelled.json(), { ok: true, cancelled: true });
  assert.equal(await ctx.read(), before);
  assert.equal(calls, 1);
  assert.equal((await ctx.pick()).status, 200);
});

test('ordinary directories are registered atomically and can create and run a room; variants keep the existing entry', async t => {
  let selected;
  const ctx = await setup(t, () => selected);
  const root = join(ctx.directory, 'Plain Folder');
  await mkdir(root);
  const before = JSON.parse(await ctx.read());
  before.projects[0].protectedPaths = ['private'];
  await writeFile(ctx.config, JSON.stringify(before));
  selected = root;
  const picked = await (await ctx.pick()).json();
  assert.deepEqual(picked, { ok: true, cancelled: false, path: root, token: picked.token });
  const saved = await ctx.create(picked.token, '  新工作区  ');
  assert.equal(saved.status, 201);
  const project = { id: 'plain-folder', label: '新工作区', root };
  assert.deepEqual(await saved.json(), { project, duplicate: false });
  const stored = await ctx.read();
  assert.deepEqual(JSON.parse(stored), { ...before, projects: [...before.projects, project] });
  assert.equal((await readdir(join(ctx.directory, 'control'))).some(name => name.endsWith('.tmp')), false);
  assert.equal((await ctx.create(picked.token, '重放')).status, 400);

  selected = process.platform === 'win32' ? root.toUpperCase().replaceAll('\\', '/') + '/' : root + '/';
  const again = await (await ctx.pick()).json();
  const duplicate = await ctx.create(again.token, '另一个名字');
  assert.equal(duplicate.status, 200);
  const existing = (await ctx.wire.bootstrap()).projects.find(item => item.id === project.id);
  assert.deepEqual(await duplicate.json(), { project: existing, duplicate: true });
  assert.equal(await ctx.read(), stored);

  const room = await ctx.wire.create(ctx.token, { project: project.id });
  const stream = await readStream(ctx.wire.base, `/api/control/rooms/${room.id}/events`);
  try {
    const message = await ctx.wire.write(`/rooms/${room.id}/messages`, ctx.token, { text: '@codex-me 目录检查' });
    assert.equal(message.status, 202);
    const reply = await stream.until(frame => frame.event === 'message' && frame.data.message.role === 'member');
    assert.equal(reply.data.message.text, 'Codex fixture 已回复');
    const bootstrap = await ctx.wire.bootstrap();
    assert.ok(bootstrap.roomActivity[room.id] >= Date.parse(room.createdAt));
  } finally { stream.close(); }
});

test('sensitive paths, missing directories, invalid labels and expired tokens leave the config unchanged', async t => {
  let selected;
  let now = Date.now();
  const ctx = await setup(t, () => selected, () => now);
  const ssh = join(ctx.directory, '.ssh');
  const normal = join(ctx.directory, 'normal');
  await mkdir(ssh);
  await mkdir(normal);
  const before = await ctx.read();
  for (const root of [ssh, ...(process.platform === 'win32' ? ['C:\\Windows'] : [])]) {
    selected = root;
    const { token } = await (await ctx.pick()).json();
    const denied = await ctx.create(token, '敏感目录');
    assert.equal(denied.status, 400);
    assert.equal((await denied.json()).code, 'WORKSPACE_PATH_BLOCKED');
  }
  selected = join(ctx.directory, 'missing');
  const missing = await (await ctx.pick()).json();
  assert.equal((await ctx.create(missing.token, '不存在')).status, 400);
  selected = normal;
  for (const label of ['   ', '名'.repeat(121)]) {
    const { token } = await (await ctx.pick()).json();
    assert.equal((await ctx.create(token, label)).status, 400);
    assert.equal((await ctx.create(token, '有效')).status, 400);
  }
  const { token } = await (await ctx.pick()).json();
  now += 300_000;
  assert.equal((await ctx.create(token, '已过期')).status, 400);
  assert.equal(await ctx.read(), before);
});

test('Chinese directory names use unique legal fallback IDs and accept a 120-character label', async t => {
  let selected;
  const ctx = await setup(t, () => selected, () => 1_800_000_000_000);
  const ids = [];
  for (const name of ['中文', '资料', '备份']) {
    selected = join(ctx.directory, name);
    await mkdir(selected);
    const { token } = await (await ctx.pick()).json();
    const response = await ctx.create(token, '名'.repeat(120));
    assert.equal(response.status, 201);
    ids.push((await response.json()).project.id);
  }
  assert.match(ids[0], /^ws-[a-z0-9]+$/);
  assert.deepEqual(ids.slice(1), [ids[0] + '-2', ids[0] + '-3']);
});
