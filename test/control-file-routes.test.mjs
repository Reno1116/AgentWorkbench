import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createFileRoutes } from '../lib/control/file-routes.mjs';
import { createControlRouter } from '../lib/control/router.mjs';
import { ControlError } from '../lib/control/security.mjs';

const token = 'a'.repeat(43);
const roomId = 'r_' + 'a'.repeat(32);
const scope = { rootKind: 'room', rootId: roomId };
const metaRoute = '/api/control/file/meta';
const openRoute = '/api/control/file/open';

async function fixture(t) {
  const directory = await realpath(await mkdtemp(fileURLToPath(new URL('../.aw-file-routes-', import.meta.url))));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const root = join(directory, 'workspace');
  await mkdir(root);
  const launches = [];
  const route = createFileRoutes({
    token, workspace: (kind, id) => kind === 'room' && id === roomId ? root : undefined,
    platform: 'win32',
    spawnImpl(...args) {
      launches.push(args);
      const child = new EventEmitter();
      child.unref = () => {};
      queueMicrotask(() => child.emit('spawn'));
      return child;
    },
  });

  async function invoke(path, { method = 'GET', body, authenticated = true } = {}) {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    req.method = method;
    req.url = path;
    req.headers = body ? { 'content-type': 'application/json' } : {};
    req.headersDistinct = body ? { 'content-type': ['application/json'] } : {};
    if (authenticated) req.headersDistinct['x-control-token'] = [token];
    try {
      return await route(req, (status, data) => ({ status, data }), path.split('?')[0]);
    } catch (error) {
      if (!(error instanceof ControlError)) throw error;
      return { status: error.statusCode, data: { code: error.code, error: error.message } };
    }
  }

  return {
    directory, root, launches,
    meta: (path, target = scope, options) => invoke(metaRoute + '?' + new URLSearchParams({ ...target, path }), options),
    open: (path, mode, options) => invoke(openRoute, { method: 'POST', body: { ...scope, path, mode }, ...options }),
  };
}

test('reads a relative Markdown file against its room workspace', async t => {
  const { root, meta } = await fixture(t);
  await writeFile(join(root, 'README.md'), '# Hello');
  const { status, data } = await meta('./README.md');
  assert.equal(status, 200);
  assert.equal(data.name, 'README.md');
  assert.equal(data.relPath, 'README.md');
  assert.equal(data.absPath, join(root, 'README.md'));
  assert.equal(data.kind, 'markdown');
  assert.equal(data.content, '# Hello');
  assert.equal(data.encoding, 'utf-8');
  assert.equal(data.truncated, false);
});

test('absolute and file URL paths work outside the workspace', async t => {
  const { directory, meta } = await fixture(t);
  const path = join(directory, '外部 file.txt');
  await writeFile(path, 'outside');
  for (const input of [path, pathToFileURL(path).href]) {
    const { status, data } = await meta(input, { rootKind: 'global', rootId: 'unknown' });
    assert.equal(status, 200);
    assert.equal(data.absPath, path);
    assert.equal(data.content, 'outside');
  }
});

test('missing files and workspaces return distinct 404 errors', async t => {
  const { directory, meta } = await fixture(t);
  for (const input of ['missing.txt', join(directory, 'missing.txt')]) {
    assert.deepEqual(await meta(input), { status: 404, data: { code: 'FILE_NOT_FOUND', error: '文件不存在' } });
  }
  assert.deepEqual(await meta('README.md', { rootKind: 'global', rootId: 'unknown' }),
    { status: 404, data: { code: 'WORKSPACE_NOT_FOUND', error: '该会话工作区已失效' } });
  assert.equal((await meta('../outside.txt')).status, 400);
});

test('large text is truncated to 64 KiB without splitting a UTF-8 character', async t => {
  const { root, meta } = await fixture(t);
  const prefix = 'a'.repeat(64 * 1024 - 1);
  await writeFile(join(root, 'large.txt'), prefix + '中' + 'b'.repeat(512 * 1024));
  const { status, data } = await meta('large.txt');
  assert.equal(status, 200);
  assert.equal(data.kind, 'too-large');
  assert.equal(data.truncated, true);
  assert.equal(data.encoding, 'utf-8');
  assert.equal(data.content, prefix);
});

test('binary extensions and NUL bytes suppress content', async t => {
  const { root, meta } = await fixture(t);
  await writeFile(join(root, 'file.pdf'), 'ASCII header');
  await writeFile(join(root, 'binary.txt'), Buffer.from([97, 0, 98]));
  for (const path of ['file.pdf', 'binary.txt']) {
    const { status, data } = await meta(path);
    assert.equal(status, 200);
    assert.equal(data.kind, 'binary');
    assert.equal(Object.hasOwn(data, 'content'), false);
  }
});

test('invalid UTF-8 falls back to GBK', async t => {
  const { root, meta } = await fixture(t);
  await writeFile(join(root, 'gbk.txt'), Buffer.from([0xd6, 0xd0, 0xce, 0xc4]));
  const { status, data } = await meta('gbk.txt');
  assert.equal(status, 200);
  assert.equal(data.encoding, 'gbk');
  assert.equal(data.content, '中文');
});

test('open refuses executables and permits JS, reveal works for executable files', async t => {
  const { directory, root, open, launches } = await fixture(t);
  for (const ext of ['exe', 'bat', 'ps1', 'jar']) {
    const path = 'file.' + ext;
    await writeFile(join(root, path), '');
    const result = await open(path, 'open');
    assert.equal(result.status, 403);
    assert.equal(result.data.code, 'EXEC_REFUSED');
  }
  const js = join(directory, 'file.js');
  await writeFile(js, '');
  assert.equal((await open(js)).status, 200);
  assert.equal((await open('file.exe', 'reveal')).status, 200);
  const options = { detached: true, stdio: 'ignore' };
  assert.deepEqual(launches, [
    ['explorer.exe', [js], options],
    ['explorer.exe', ['/select,' + join(root, 'file.exe')], options],
  ]);
});

test('mounted routes require a token and enforce local origin', async t => {
  const { directory } = await fixture(t);
  const route = createControlRouter({ dataRoot: directory, repositoryRoot: directory, now: Date.now,
    gates: { getState: () => ({}) }, quotas: {} });
  const port = 4517;
  function invoke(method, path, origin) {
    const req = {
      method, url: path, headersDistinct: { host: ['localhost:4517'], origin: [origin] },
      socket: { remoteAddress: '127.0.0.1' }, resume() {},
    };
    return route(req, {}, (status, data) => ({ status, data }), port, path);
  }
  assert.equal((await invoke('GET', metaRoute, 'http://localhost:4517')).status, 401);
  assert.equal((await invoke('POST', openRoute, 'http://localhost:4517')).status, 401);
  assert.equal((await invoke('GET', metaRoute, 'http://outside.invalid')).status, 403);
});
