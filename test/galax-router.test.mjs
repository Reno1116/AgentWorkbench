import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, rmdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fetchGalaxQuota, resolveArtifact } from '../lib/control/galax-core.mjs';
import { readStream, startFixture, temporaryData } from '../tools/control-smoke.mjs';

const uid = 'fixture.uid';
const token = 'fixture+token';
const job = 'ga_fixture-123';
const quotaBody = { ok: true, data: {
  weekly: { limit_cny: '25', used_cny: '13.50', remaining_cny: '11.50' },
  monthly: { limit_cny: '100', used_cny: '75', remaining_cny: '25' },
  pending: { used: 1, limit: 4 }, rate: { used: 2, limit: 5, window_seconds: 60 },
} };

function setCredentials(t, enabled = true) {
  for (const [key, value] of Object.entries({ GALA_UID: uid, GALA_MCP_TOKEN: token })) {
    const before = process.env[key];
    process.env[key] = enabled ? value : '';
    t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
  }
}

function fixtureSpawn(run) {
  return (command, args, options) => {
    assert.equal(command, 'art-cli');
    assert.equal(options.shell, false);
    assert.equal(options.env.CI, '1');
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    const close = (code, stdout = '', stderr = '') => {
      child.stdout.end(stdout);
      child.stderr.end(stderr);
      child.emit('close', code);
    };
    child.kill = () => close(null);
    queueMicrotask(() => void Promise.resolve().then(() => run(args, close)).catch(error => child.emit('error', error)));
    return child;
  };
}

test('quota expires at 60 seconds, forces refresh and degrades safely', async t => {
  setCredentials(t);
  let timestamp = 1_000_000;
  let calls = 0;
  const spawnImpl = fixtureSpawn((args, close) => {
    assert.deepEqual(args, ['quota', '--json', '--no-input']);
    calls++;
    if (calls === 4) close(1, '', 'request ' + uid + ' denied for ' + token);
    else if (calls !== 5) close(0, JSON.stringify(quotaBody));
  });
  const read = refresh => fetchGalaxQuota({ now: () => timestamp, spawnImpl, refresh, timeoutMs: 30 });
  const first = await read();
  assert.deepEqual(first, {
    status: 'ready', currency: 'CNY', week: { limit: 25, used: 13.5, remain: 11.5 },
    month: { limit: 100, used: 75, remain: 25 }, concurrency: { used: 1, limit: 4 },
    rateLimit: { used: 2, limit: 5, windowSeconds: 60 }, fetchedAt: new Date(timestamp).toISOString(),
  });
  timestamp += 59_999;
  assert.equal(await read(), first);
  assert.equal(calls, 1);
  timestamp++;
  assert.notEqual(await read(), first);
  assert.equal(calls, 2);
  assert.equal((await read(true)).status, 'ready');
  assert.equal(calls, 3);
  assert.deepEqual(await read(true), { status: 'error', message: 'request *** denied for ***' });
  assert.match((await read(true)).message, /超时/);
  process.env.GALA_UID = '';
  assert.deepEqual(await read(), { status: 'unconfigured' });
  assert.equal(calls, 5);
});

test('artifact path validation rejects traversal and realpath escapes', async t => {
  const temp = await temporaryData();
  const links = [];
  t.after(async () => {
    for (const { path, type } of links.reverse()) {
      await (type === 'junction' && process.platform === 'win32' ? rmdir(path) : unlink(path));
    }
    await temp.remove();
  });
  async function link(target, path, type) {
    await symlink(target, path, type);
    links.push({ path, type });
  }
  const root = temp.directory;
  const dir = join(root, 'galax', job);
  const outside = join(root, 'outside');
  await mkdir(dir, { recursive: true });
  await mkdir(outside);
  await writeFile(join(dir, 'pitch.png'), 'safe');
  await writeFile(join(outside, 'pitch.png'), 'outside');
  await link(outside, join(root, 'galax', 'ga_escape-123'), 'junction');
  const escaped = join(dir, 'escape.png');
  try { await link(join(outside, 'pitch.png'), escaped, 'file'); }
  catch (error) {
    if (error.code !== 'EPERM') throw error;
    await link(outside, escaped, 'junction');
  }
  assert.equal(await resolveArtifact(root, job, 'pitch.png'), join(dir, 'pitch.png'));
  for (const [jobId, name] of [
    ['../outside', 'pitch.png'], ['ga_short', 'pitch.png'], [job, '../pitch.png'],
    [job, '..\\pitch.png'], [job, 'x..png'], [job, '%2e%2e%2fsecret'], [job, 'escape.png'],
    ['ga_escape-123', 'pitch.png'],
  ]) await assert.rejects(resolveArtifact(root, jobId, name), { statusCode: 400 });
});

test('workbench routes enforce origin and token, serve content and force quota refresh', async t => {
  setCredentials(t);
  const temp = await temporaryData();
  t.after(temp.remove);
  const dir = join(temp.directory, 'galax', job);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'pitch.png'), 'image fixture');
  await writeFile(join(dir, 'pitch.svg'), '<svg/>');
  const video = Buffer.alloc(2048, 42);
  video.fill(77, 1024);
  await writeFile(join(dir, 'motion.mp4'), video);
  const p3Artifacts = [
    ['sound.mp3', 'audio/mpeg', 'inline'], ['sound.wav', 'audio/wav', 'inline'],
    ['sound.m4a', 'audio/mp4', 'inline'], ['sound.ogg', 'audio/ogg', 'inline'],
    ['layers.zip', 'application/zip', 'attachment'], ['mesh.glb', 'model/gltf-binary', 'attachment'],
    ['mesh.fbx', 'application/octet-stream', 'attachment'], ['mesh.obj', 'model/obj', 'attachment'],
  ];
  await Promise.all(p3Artifacts.map(([name]) => writeFile(join(dir, name), video)));
  let calls = 0;
  const reveals = [];
  const nativeOptions = { galax: {
    spawnImpl: fixtureSpawn((args, close) => {
      if (args[0] === 'quota') { calls++; close(0, JSON.stringify(quotaBody)); }
      else if (args[0] === '--version') close(0, '0.3.3');
      else close(0, '{"ok":true,"data":{"ready":true}}');
    }),
    revealSpawnImpl(command, args, options) {
      const child = new EventEmitter();
      child.unref = () => reveals.push({ command, args, options });
      queueMicrotask(() => child.emit('spawn'));
      return child;
    },
  } };
  const wire = await startFixture(temp.directory, { options: { nativeOptions } });
  t.after(wire.close);
  const base = '/api/control/galax';
  assert.equal((await wire.request(base + '/quota', { headers: { Origin: 'https://example.invalid' } })).status, 403);
  for (const suffix of ['', '', '?refresh=1']) {
    assert.equal((await (await wire.request(base + '/quota' + suffix)).json()).status, 'ready');
  }
  assert.equal(calls, 2);
  const url = base + '/artifacts/' + job;
  for (const [name, contentType, disposition] of [
    ['pitch.png', 'image/png', 'inline'], ['pitch.png?download=1', 'image/png', 'attachment'],
    ['pitch.svg', 'application/octet-stream', 'attachment'],
  ]) {
    const response = await wire.request(url + '/' + name);
    assert.equal(response.status, 200, response.ok ? name : name + ': ' + await response.text());
    assert.equal(response.headers.get('content-type'), contentType);
    assert.match(response.headers.get('content-disposition'), new RegExp('^' + disposition));
    assert.equal(await response.text(), name.startsWith('pitch.png') ? 'image fixture' : '<svg/>');
  }
  assert.equal((await wire.request(url + '/%2e%2e%2fsecret')).status, 400);
  for (const [name, mime, disposition] of p3Artifacts) {
    const audio = mime.startsWith('audio/');
    const response = await wire.request(url + '/' + name, { headers: { Range: 'bytes=1024-' } });
    assert.equal(response.status, audio ? 206 : 200);
    assert.equal(response.headers.get('content-type'), mime);
    assert.equal(response.headers.get('content-disposition'), disposition + '; filename="' + name + '"');
    assert.equal(response.headers.get('accept-ranges'), audio ? 'bytes' : null);
    assert.equal(response.headers.get('content-range'), audio ? 'bytes 1024-2047/2048' : null);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), audio ? video.subarray(1024) : video);
  }
  const audioDownload = await wire.request(url + '/sound.mp3?download=1');
  assert.match(audioDownload.headers.get('content-disposition'), /^attachment/);
  await audioDownload.arrayBuffer();
  for (const [range, status, contentRange, length] of [
    ['bytes=0-1023', 206, 'bytes 0-1023/2048', 1024],
    ['bytes=1024-', 206, 'bytes 1024-2047/2048', 1024],
    ['bytes=2048-', 416, 'bytes */2048', 0],
    ['bytes=1-2048', 416, 'bytes */2048', 0],
    [undefined, 200, null, 2048],
    ['bytes=0-99,100-199', 200, null, 2048],
  ]) {
    const response = await wire.request(url + '/motion.mp4', { headers: range ? { Range: range } : {} });
    assert.equal(response.status, status);
    assert.equal(response.headers.get('accept-ranges'), 'bytes');
    assert.equal(response.headers.get('content-range'), contentRange);
    assert.equal(response.headers.get('content-length'), String(length));
    if (status !== 416) {
      assert.equal(response.headers.get('content-type'), 'video/mp4');
      assert.match(response.headers.get('content-disposition'), /^inline/);
    }
    const start = range === 'bytes=1024-' ? 1024 : 0;
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), video.subarray(start, start + length));
  }
  const boot = await wire.bootstrap();
  const reveal = '/galax/artifacts/' + job + '/reveal';
  assert.equal((await wire.write(reveal, undefined, { filename: 'pitch.png' })).status, 403);
  assert.equal((await wire.write(reveal, boot.token, { filename: '../escape' })).status, 400);
  assert.deepEqual(await (await wire.write(reveal, boot.token, { filename: 'pitch.png' })).json(), { ok: true });
  assert.deepEqual(await (await wire.write(reveal, boot.token, {})).json(), { ok: true });
  assert.equal(reveals.length, 2);
  assert.equal(reveals[0].options.shell, false);
  assert.deepEqual(reveals[1].args, [dir]);
  process.env.GALA_UID = '';
  const offline = (await wire.bootstrap()).members.find(member => member.id === 'galax');
  assert.equal(offline.configState, 'unconfigured');
  assert.equal(offline.configReason, 'cli_unauthed');
});

test('Galax options validate before logging, and room-owned video upgrades are deduplicated for five minutes', async t => {
  setCredentials(t);
  const temp = await temporaryData();
  let wire;
  let stream;
  t.after(async () => { stream?.close(); await wire?.close(); await temp.remove(); });
  const calls = [];
  let at = Date.now();
  const spawnImpl = fixtureSpawn(async (args, close) => {
    if (args[0] === '--version') return close(0, '0.3.3');
    if (args[0] === 'doctor') return close(0, '{"ok":true,"data":{"ready":true}}');
    calls.push(args);
    await writeFile(join(args[args.indexOf('--output-dir') + 1], 'motion.mp4'), 'video fixture');
    const jobId = args.includes('--preview') ? 'remote_123' : 'upgrade_123';
    close(0, JSON.stringify({ ok: true, data: { job_id: jobId } }) + '\n');
  });
  wire = await startFixture(temp.directory, { now: () => at, options: { nativeOptions: { galax: { spawnImpl } } } });
  const boot = await wire.bootstrap();
  const room = await wire.create(boot.token, { memberIds: ['codex-me', 'galax'], autoStart: false });
  const other = await wire.create(boot.token);
  const path = '/rooms/' + room.id;
  const send = (galax, target = path) => wire.write(target + '/messages', boot.token, { text: 'pitch', mentions: ['galax'], galax });
  const upgrade = { modality: 'video', mode: 'upgrade', draftJobId: 'remote_123', resolution: '1080p' };
  for (const options of [
    { ...upgrade, draftJobId: 'bad id' }, { ...upgrade, model: '--bad model' },
    { ...upgrade, modality: 'audio' }, { ...upgrade, mode: 'invalid' }, { ...upgrade, resolution: '720p' },
    { modality: '3d' }, { modality: 'image', intent: 'operation' }, { modality: 'audio', audioMode: 'suno' },
    { modality: 'model_3d', exportFormat: 'GLB' }, { modality: 'model_3d', intent: 'operation', operation: 'bad' },
    { modality: 'assets', intent: 'download', assetId: '../invalid' }, upgrade,
  ]) assert.equal((await send(options)).status, 400);
  const unbound = await send({ modality: 'video', mode: 'upgrade' });
  assert.equal(unbound.status, 400);
  assert.equal((await unbound.json()).error, '视频升级需要绑定草稿卡片，请点击草稿上的升 1080p/4K');
  const detail = await (await wire.request('/api/control' + path)).json();
  assert.equal(detail.messages.filter(message => message.role === 'user').length, 0);
  assert.equal(calls.length, 0);

  stream = await readStream(wire.base, '/api/control' + path + '/events');
  const draft = await send({ modality: 'video', mode: 'draft', model: 'video-model' });
  assert.equal(draft.status, 202);
  assert.deepEqual((await draft.json()).routed, ['galax']);
  const done = predicate => stream.until(frame => frame.event === 'message' && predicate(frame.data.message.galax));
  const idle = () => stream.until(frame => frame.event === 'status' && frame.data.memberId === 'galax' && frame.data.status === 'idle');
  assert.equal(room.schema, 2);
  await done(result => result?.isDraft);
  await idle();
  assert.equal((await send(upgrade, '/rooms/' + other.id)).status, 400);
  assert.equal((await send({ modality: 'image', mode: 'upgrade', draftJobId: upgrade.draftJobId })).status, 400);
  at += 2001;
  const responses = await Promise.all([send(upgrade), send(upgrade)]);
  assert.deepEqual(responses.map(response => response.status).sort(), [202, 409]);
  await done(result => result?.mode === 'upgrade');
  await idle();
  assert.ok(calls[0].includes('--preview'));
  assert.deepEqual(calls[1].slice(-4), ['--draft-job-id', 'remote_123', '--resolution', '1080p']);
  assert.equal(calls.length, 2);
  at += 299_999;
  assert.equal((await send(upgrade)).status, 409);
  at++;
  assert.equal((await send(upgrade)).status, 202);
  await idle();
  assert.equal(calls.length, 3);
});

test('explicit Galax dispatch publishes usable URLs and persists, and @all excludes it', async t => {
  setCredentials(t);
  const temp = await temporaryData();
  let wire;
  let stream;
  t.after(async () => { stream?.close(); await wire?.close(); await temp.remove(); });
  let submissions = 0;
  let doctorCalls = 0;
  let at = Date.now();
  const nativeOptions = { galax: { spawnImpl: fixtureSpawn(async (args, close) => {
    if (args[0] === '--version') return close(0, '0.3.3');
    if (args[0] === 'doctor') {
      doctorCalls++;
      return close(0, '{"ok":true,"data":{"ready":true}}');
    }
    const prompt = submissions === 0 ? 'pitch @codex-me ***' : 'second pitch ***';
    assert.deepEqual(args.slice(0, 4), ['image', 'generate', '--prompt', prompt]);
    submissions++;
    await writeFile(join(args[args.indexOf('--output-dir') + 1], 'pitch.png'), 'image fixture');
    close(0, '{"ok":true,"data":{"model":"fixture-model"}}\n');
  }) } };
  const options = { now: () => at, options: { nativeOptions } };
  wire = await startFixture(temp.directory, options);
  const boot = await wire.bootstrap();
  const member = boot.members.find(member => member.id === 'galax');
  assert.equal(member.available, true);
  assert.equal(member.gated, false);
  assert.deepEqual(member.capabilities, ['read']);
  const room = await wire.create(boot.token);
  const roomUrl = '/api/control/rooms/' + room.id;
  stream = await readStream(wire.base, roomUrl + '/events');
  const sent = await wire.write('/rooms/' + room.id + '/messages', boot.token, { text: '@galax pitch @codex-me ' + token });
  assert.equal(sent.status, 202);
  assert.deepEqual((await sent.json()).routed, ['galax']);
  const reply = await stream.until(frame => frame.event === 'message' && frame.data.message.galax);
  assert.equal(reply.data.message.memberId, 'galax');
  assert.equal(submissions, 1);
  const result = reply.data.message.galax;
  assert.equal(result.artifacts[0].filename, 'pitch.png');
  assert.equal('path' in result.artifacts[0], false);
  const image = await wire.request(result.artifacts[0].url);
  assert.equal(await image.text(), 'image fixture');
  await stream.until(frame => frame.event === 'status' && frame.data.memberId === 'galax' && frame.data.status === 'idle');
  at += 2001;
  const explicit = await wire.write('/rooms/' + room.id + '/messages', boot.token, {
    text: 'second pitch ' + token, mentions: ['galax'],
  });
  assert.equal(explicit.status, 202);
  assert.deepEqual((await explicit.json()).routed, ['galax']);
  const second = await stream.until(frame => frame.event === 'message' && frame.data.message.galax);
  assert.equal(second.data.message.memberId, 'galax');
  assert.equal(submissions, 2);
  assert.equal(doctorCalls, 1);
  await stream.until(frame => frame.event === 'status' && frame.data.memberId === 'galax' && frame.data.status === 'idle');
  const broadcastRoom = await wire.create(boot.token, { memberIds: ['galax', 'claude-me'] });
  const broadcast = await wire.write('/rooms/' + broadcastRoom.id + '/messages', boot.token, { text: '@all pitch' });
  assert.equal(broadcast.status, 202);
  const broadcastResult = await broadcast.json();
  assert.deepEqual(broadcastResult.routed, []);
  assert.ok(broadcastResult.skipped.every(member => member.memberId !== 'galax'));
  assert.equal(submissions, 2);
  stream.close();
  await wire.close();
  wire = await startFixture(temp.directory, options);
  const detail = await (await wire.request(roomUrl)).json();
  assert.deepEqual(detail.messages.find(message => message.galax).galax, result);
  assert.ok(!JSON.stringify(detail).includes(token));
});
