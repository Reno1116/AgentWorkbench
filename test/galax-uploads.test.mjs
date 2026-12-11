import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { access, link, mkdir, readdir, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { isAbsolute, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { galax } from '../lib/control/adapters/galax.mjs';
import { fixtureAdapter } from '../lib/control/adapters/fixture.mjs';
import { defaultFixtures, readStream, startFixture, temporaryData } from '../tools/control-smoke.mjs';

const images = [
  ['png', Buffer.from('89504e470d0a1a0a', 'hex'), 'image/png'],
  ['jpeg', Buffer.from('ffd8ff', 'hex'), 'image/jpeg'],
  ['webp', Buffer.from('RIFF\x00\x00\x00\x00WEBP'), 'image/webp'],
  ['gif', Buffer.from('GIF89a'), 'image/gif'],
];

async function setup(t, options) {
  const temp = await temporaryData();
  const tmp = join(temp.directory, 'uploads', '.tmp');
  await mkdir(tmp, { recursive: true });
  await writeFile(join(tmp, 'stale.part'), 'interrupted upload');
  let server;
  t.after(async () => {
    await server?.close();
    await temp.remove();
  });
  server = await startFixture(temp.directory, options);
  const { token, members } = await server.bootstrap();
  assert.deepEqual(await readdir(tmp), []);
  const upload = (room, body, filename = 'photo.png', mime = 'image/png') => server.request(
    '/api/control/rooms/' + room.id + '/uploads', {
      method: 'POST', body, headers: { 'X-Control-Token': token, 'X-Filename': encodeURIComponent(filename), 'Content-Type': mime },
    });
  return { ...server, token, members, tmp, directory: temp.directory, upload };
}

test('upload routes validate bytes, stream images, isolate rooms and cascade deletion', async t => {
  const server = await setup(t);
  const { token } = server;
  const room = await server.create(token);
  const other = await server.create(token);
  const uploaded = [];
  for (const [ext, bytes, mime] of images) {
    const response = await server.upload(room, bytes, `../folder\\photo.${ext}`, mime);
    assert.equal(response.status, 201);
    const item = await response.json();
    assert.equal(item.roomId, room.id);
    assert.equal(item.filename, 'photo.' + ext);
    assert.equal(item.mime, mime);
    assert.equal(item.bytes, bytes.length);
    const download = await server.request(item.url);
    assert.equal(download.status, 200);
    assert.equal(download.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(download.headers.get('content-disposition'), 'inline');
    assert.equal(download.headers.get('cache-control'), 'private, max-age=31536000, immutable');
    assert.equal(download.headers.get('content-type'), mime);
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes);
    uploaded.push(item);
  }
  const multipart = new FormData();
  multipart.append('image', new Blob([images[0][1]], { type: 'text/plain' }), 'multipart.txt');
  const multi = () => server.request('/api/control/rooms/' + room.id + '/uploads', {
    method: 'POST', body: multipart, headers: { 'X-Control-Token': token },
  });
  const single = await multi();
  assert.equal(single.status, 201);
  assert.equal((await single.json()).mime, 'image/png');
  multipart.append('second', new Blob([images[0][1]]), 'second.png');
  assert.equal((await multi()).status, 415);
  assert.equal((await server.upload(room, Buffer.from('plain text'))).status, 415);
  assert.deepEqual(await readdir(server.tmp), []);
  const first = uploaded[0];
  const extraLink = join(server.directory, 'hardlink.png');
  await link(join(server.directory, 'uploads', room.id, first.id + '.png'), extraLink);
  assert.equal((await server.request(first.url)).status, 404);
  const post = attachments => server.write('/rooms/' + other.id + '/messages', token, { text: '图片', attachments });
  const crossRoom = await post([first.id]);
  assert.equal(crossRoom.status, 400);
  const crossBody = await crossRoom.json();
  assert.equal(crossBody.code, 'ATTACHMENT_NOT_IN_ROOM');
  assert.deepEqual(await (await post(['up_00000000-0000-0000-0000-000000000000'])).json(), crossBody);
  assert.equal((await post(['invalid'])).status, 400);
  assert.equal((await post(Array(5).fill(first.id))).status, 400);
  assert.equal((await server.write('/rooms/' + room.id, token, undefined, { method: 'DELETE' })).status, 200);
  await assert.rejects(access(join(server.directory, 'uploads', room.id)), { code: 'ENOENT' });
  const db = new DatabaseSync(join(server.directory, 'control', 'uploads.sqlite'), { readOnly: true });
  try { assert.equal(db.prepare('SELECT COUNT(*) AS count FROM room_uploads WHERE room_id = ?').get(room.id).count, 0); }
  finally { db.close(); }
  assert.equal((await server.request(uploaded[1].url)).status, 404);
});

test('oversize chunked upload receives 413 before the client ends its stream', { timeout: 15000 }, async t => {
  const server = await setup(t);
  const room = await server.create(server.token);
  const large = Buffer.alloc(21 * 1024 * 1024);
  images[0][1].copy(large);
  const rejected = await server.upload(room, large);
  assert.equal(rejected.status, 413);
  await rejected.json();
  assert.deepEqual(await readdir(server.tmp), []);
  const req = httpRequest(server.base + '/api/control/rooms/' + room.id + '/uploads', {
    method: 'POST', headers: { 'X-Control-Token': server.token, 'Content-Type': 'image/png', 'Transfer-Encoding': 'chunked' },
  });
  try {
    const received = once(req, 'response');
    const finished = received.then(() => true);
    const chunk = Buffer.alloc(1024 * 1024);
    images[0][1].copy(chunk);
    for (let i = 0; i < 20; i++) {
      if (!req.write(chunk) && await Promise.race([once(req, 'drain').then(() => false), finished])) break;
    }
    req.write(Buffer.from([0]));
    const [response] = await received;
    assert.equal(response.statusCode, 413);
    const ended = once(response, 'end');
    response.resume();
    await ended;
    assert.deepEqual(await readdir(server.tmp), []);
  } finally { req.destroy(); }
});

test('message attachments reach vision members, stay public in SSE and preserve text-only delivery', { timeout: 15000 }, async t => {
  const memberIds = ['claude-gala', 'codex-me', 'deepseek'];
  const requests = new Map();
  const fixtures = defaultFixtures();
  fixtures.delete('codex');
  for (const id of memberIds) fixtures.set(id, fixtureAdapter(id, { respond: request => {
    requests.set(id, request);
    return 'fixture reply';
  } }));
  let now = Date.now();
  const server = await setup(t, { fixtures, now: () => now });
  const { token } = server;
  for (const id of memberIds) assert.equal(server.members.find(member => member.id === id).supportsVision, id !== 'deepseek');
  const room = await server.create(token, { memberIds, allowMemberWrite: false });
  const item = await (await server.upload(room, images[0][1])).json();
  const stream = await readStream(server.base, '/api/control/rooms/' + room.id + '/events');
  try {
    const text = '@claude-gala @codex @deepseek 看图';
    const send = body => server.write('/rooms/' + room.id + '/messages', token, body);
    const response = await send({ text, attachments: [item.id, item.id] });
    assert.equal(response.status, 202);
    assert.deepEqual((await response.json()).routed, memberIds);
    const frame = await stream.until(({ data }) => data.message?.role === 'user');
    const { roomId, ...summary } = item;
    assert.deepEqual(frame.data.message.attachments, [summary]);
    for (let i = 0; i < memberIds.length; i++) await stream.until(({ data }) => data.message?.role === 'member');
    for (const id of ['claude-gala', 'codex-me']) {
      const { prompt, attachments } = requests.get(id);
      assert.equal(attachments.length, 1);
      assert.ok(isAbsolute(attachments[0].absPath));
      assert.ok(prompt.includes(attachments[0].absPath));
    }
    assert.equal(requests.get('deepseek').prompt, text);
    assert.equal(requests.get('deepseek').attachments, undefined);
    const detail = await (await server.request('/api/control/rooms/' + room.id)).json();
    assert.deepEqual(detail.messages.find(message => message.role === 'user').attachments, [summary]);
    now += 3000;
    assert.equal((await send({ text: '@deepseek 只发文字' })).status, 202);
    const plain = await stream.until(({ data }) => data.message?.text === '@deepseek 只发文字');
    assert.equal(plain.data.message.attachments, undefined);
    await stream.until(({ data }) => data.message?.role === 'member');
    assert.equal(requests.get('deepseek').prompt, '@deepseek 只发文字');
  } finally { stream.close(); }
});

test('Galax adds every image reference and uses only the first frame for video', async t => {
  const temp = await temporaryData();
  t.after(temp.remove);
  for (const [key, value] of [['GALA_UID', 'fixture.uid'], ['GALA_MCP_TOKEN', 'fixture+token']]) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  const calls = [];
  const adapter = galax({ dataRoot: temp.directory, spawnImpl(_command, args) {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
    queueMicrotask(async () => {
      try {
        if (args[0] === '--version') child.stdout.end('0.3.3');
        else if (args[0] === 'doctor') child.stdout.end('{"ok":true,"data":{"ready":true}}');
        else {
          calls.push(args);
          const file = join(args[args.indexOf('--output-dir') + 1], args[0] === 'image' ? 'result.png' : 'result.mp4');
          await writeFile(file, 'fixture');
          child.stdout.end(JSON.stringify({ ok: true, data: { downloads: [{ path: file }] } }));
        }
        child.stderr.end();
        child.emit('close', 0);
      } catch (error) { child.emit('error', error); }
    });
    return child;
  } });
  const paths = ['one.png', 'two.png'].map(name => join(temp.directory, name));
  const attachments = paths.map(absPath => ({ absPath }));
  for (const modality of ['image', 'video']) {
    const events = [];
    for await (const event of adapter.dispatch({ text: 'fixture prompt', attachments, galaxOptions: { modality } })) events.push(event);
    assert.equal(events.at(-1).type, 'done', JSON.stringify(events));
  }
  const references = args => args.flatMap((arg, index) => arg === '--reference' ? [args[index + 1]] : []);
  assert.deepEqual(references(calls[0]), paths);
  assert.deepEqual(references(calls[1]), ['first_frame=' + paths[0]]);
});
