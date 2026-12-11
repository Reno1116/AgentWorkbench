import assert from 'node:assert/strict';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { startFixture, temporaryData } from '../tools/control-smoke.mjs';

async function fixture(t, options) {
  const temp = await temporaryData();
  const wire = await startFixture(temp.directory, options);
  t.after(async () => { await wire.close(); await temp.remove(); });
  return { ...wire, directory: temp.directory };
}

function rawStatus(base, path, { method = 'GET', headers } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(base);
    const requestHeaders = Array.isArray(headers?.Host) ? headers.Host.flatMap(host => ['Host', host]) : headers;
    const req = request({ hostname: url.hostname, port: url.port, path, method, headers: requestHeaders }, res => {
      res.resume();
      res.once('end', () => resolve({ status: res.statusCode, headers: res.headers }));
    });
    req.once('error', reject);
    req.end();
  });
}

test('control validates Host, exact Origin, fetch metadata, control token and JSON before mutation', async t => {
  const wire = await fixture(t);
  const path = '/api/control/bootstrap';
  const host = new URL(wire.base).host;
  for (const headers of [
    { Host: `example.invalid:${new URL(wire.base).port}` }, { Host: [host, host] },
    { Origin: 'null' }, { Origin: ['http://' + host, 'http://' + host] },
    { Origin: wire.base.replace('127.0.0.1', 'localhost') }, { Origin: wire.base + '/' },
    { 'Sec-Fetch-Site': 'same-site' }, { 'Sec-Fetch-Site': 'cross-site' }, { 'Sec-Fetch-Site': 'none' },
  ]) assert.equal((await rawStatus(wire.base, path, { headers })).status, 403);
  const good = await rawStatus(wire.base, path, { headers: { Origin: wire.base, 'Sec-Fetch-Site': 'same-origin' } });
  assert.equal(good.status, 200);
  assert.equal(good.headers['cache-control'], 'no-store');
  const { token } = await wire.bootstrap();
  assert.equal((await wire.write('/rooms', undefined, {})).status, 403);
  assert.equal((await wire.write('/rooms', 'a'.repeat(43), {})).status, 403);
  assert.equal((await wire.write('/rooms', token, {}, { headers: { 'Content-Type': 'text/plain' } })).status, 403);
  const invalid = await wire.request('/api/control/rooms', {
    method: 'POST', headers: { 'X-Control-Token': token, 'Content-Type': 'application/json' }, body: '{',
  });
  assert.equal(invalid.status, 400);
  const inject = await wire.write('/rooms', token, { title: 'test', project: 'agent-dialogue', memberIds: ['claude-gala', 'codex-me'], cwd: '.' });
  assert.equal(inject.status, 400);
  assert.equal((await inject.json()).code, 'INVALID_INPUT');
  assert.deepEqual((await wire.bootstrap()).rooms, []);
  const room = await wire.create(token);
  const oversized = await wire.write(`/rooms/${room.id}/messages`, token, { text: '长'.repeat(22_000) });
  assert.equal(oversized.status, 413);
  assert.equal((await oversized.json()).code, 'BODY_TOO_LARGE');
});

test('settings GET/PATCH and room DELETE require a same-origin control token', async t => {
  const wire = await fixture(t);
  const { token } = await wire.bootstrap();
  const room = await wire.create(token);
  const headers = { 'X-Control-Token': token, Origin: wire.base, 'Sec-Fetch-Site': 'same-origin' };
  for (const [method, path] of [['GET', '/settings'], ['PATCH', '/settings'], ['DELETE', `/rooms/${room.id}`]]) {
    const pathname = `/api/control${path}`;
    assert.equal((await rawStatus(wire.base, pathname, { method })).status, 403);
    for (const override of [
      { 'X-Control-Token': 'a'.repeat(43) }, { Origin: 'https://example.invalid' },
      { 'Sec-Fetch-Site': 'cross-site' }, { Host: `example.invalid:${new URL(wire.base).port}` },
    ]) assert.equal((await rawStatus(wire.base, pathname, { method, headers: { ...headers, ...override } })).status, 403);
  }
  assert.equal((await rawStatus(wire.base, '/api/control/settings', { headers })).status, 200);
  assert.equal((await wire.write('/settings', token, {}, { method: 'PATCH', headers })).status, 200);
  assert.equal((await rawStatus(wire.base, '/api/control/rooms/%2e%2e', { method: 'DELETE', headers })).status, 400);
  assert.equal((await wire.request(`/api/control/rooms/${room.id}`)).status, 200);
});

test('workbench assets enforce methods, cache, MIME, traversal and symlink boundaries', async t => {
  const temp = await temporaryData();
  const publicRoot = join(temp.directory, 'public');
  const workbench = join(publicRoot, 'workbench');
  await mkdir(join(workbench, 'assets'), { recursive: true });
  await writeFile(join(workbench, 'index.html'), '<!doctype html><title>fixture</title>');
  await writeFile(join(publicRoot, 'private.js'), 'sentinel');
  await writeFile(join(workbench, 'assets', 'index-aB12_cd9.js'), 'fixture;');
  await writeFile(join(workbench, 'assets', 'hidden.txt'), 'excluded');
  await symlink(publicRoot, join(workbench, 'assets', 'outside'), 'junction');
  const wire = await startFixture(temp.directory, { publicRoot });
  t.after(async () => { await wire.close(); await temp.remove(); });
  const legacy = await rawStatus(wire.base, '/workbench/assets/index-aB12_cd9.js', { method: 'HEAD' });
  assert.equal(legacy.status, 308);
  assert.equal(legacy.headers.location, '/assets/index-aB12_cd9.js');
  assert.equal(legacy.headers['cache-control'], 'no-cache');
  const index = await rawStatus(wire.base, '/', { method: 'HEAD' });
  assert.equal(index.status, 200);
  assert.equal(index.headers['cache-control'], 'no-cache');
  assert.match(index.headers['content-security-policy'], /script-src 'self'; style-src 'self'/);
  const script = await rawStatus(wire.base, '/assets/index-aB12_cd9.js');
  assert.equal(script.status, 200);
  assert.match(script.headers['cache-control'], /immutable/);
  assert.match(script.headers['content-type'], /javascript/);
  assert.equal((await rawStatus(wire.base, '/', { method: 'POST' })).status, 405);
  for (const path of [
    '/assets/../../private.js', '/assets/%2e%2e/%2e%2e/private.js',
    '/assets/outside/private.js', '/assets/hidden.txt', '/assets/missing.js',
    '/assets/%252e%252e/private.js', '/assets/%5c..%5cprivate.js', '/assets/%GG.js',
    '/workbench//example.invalid/', '/workbench/\\example.invalid/',
  ]) {
    const response = await rawStatus(wire.base, path);
    assert.equal(response.status, 404, path);
    assert.equal(response.headers.location, undefined, path);
  }
  for (const path of ['/', '/assets/index-aB12_cd9.js', '/workbench', '/favicon.ico']) {
    for (const headers of [
      { Host: 'example.invalid' }, { Origin: 'https://example.invalid' }, { 'Sec-Fetch-Site': 'cross-site' },
    ]) {
      const response = await rawStatus(wire.base, path, { headers });
      assert.equal(response.status, 403, path);
      assert.equal(response.headers.location, undefined, path);
    }
  }
});

test('control rejects unregistered, relative and symlink project paths and room ID traversal', async t => {
  const wire = await fixture(t);
  const { token } = await wire.bootstrap();
  const controlRoot = join(wire.directory, 'control');
  const outside = join(wire.directory, 'real');
  const alias = join(wire.directory, 'alias');
  await mkdir(outside);
  await symlink(outside, alias, 'junction');
  const config = { schema: 1, projects: [{ id: 'alias', label: 'symlink', root: alias }] };
  const configFile = join(controlRoot, 'projects.json');
  await writeFile(configFile, JSON.stringify(config));
  for (const project of ['..\\..\\Windows', outside, 'alias', 'D:\\Windows']) {
    const result = await wire.write('/rooms', token, { title: 'reject', project, memberIds: ['claude-gala', 'codex-me'] });
    assert.equal(result.status, 400);
  }
  for (const attack of ['..', '%2e%2e', 'C:escape', '%2fetc', 'r_../sessions']) {
    const result = await rawStatus(wire.base, `/api/control/rooms/${attack}`);
    assert.ok([400, 404].includes(result.status));
  }
  assert.deepEqual(JSON.parse(await readFile(configFile, 'utf8')), config);
});
