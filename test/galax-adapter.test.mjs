import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { galax } from '../lib/control/adapters/galax.mjs';

function setCredentials(t, uid, token) {
  for (const [key, value] of Object.entries({ GALA_UID: uid, GALA_MCP_TOKEN: token })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
}

const collect = async iterator => { const events = []; for await (const event of iterator) events.push(event); return events; };

function spawnFixture(run) {
  return (command, args, options) => {
    assert.equal(command, 'art-cli');
    assert.equal(options.shell, false);
    assert.equal(options.windowsHide, true);
    assert.equal(options.env.CI, '1');
    if (args[0] === '--version') assert.deepEqual(args, ['--version']);
    else assert.ok(args.includes('--no-input'));
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    const close = (code, stdout = '', stderr = '') => {
      child.stdout.end(stdout);
      child.stderr.end(stderr);
      child.emit('close', code);
    };
    child.kill = () => close(null);
    queueMicrotask(() => void Promise.resolve().then(() => run(args, child, close)).catch(error => child.emit('error', error)));
    return child;
  };
}

test('probe and dispatch degrade when art-cli or credentials are missing', async t => {
  setCredentials(t, '', '');
  const missing = galax({ spawnImpl: spawnFixture((args, child) => child.emit('error', Object.assign(new Error(), { code: 'ENOENT' }))) });
  assert.equal((await missing.probe()).status, 'missing');
  assert.match((await collect(missing.dispatch({ prompt: '@galax image' })))[0].message, /未安装/);
  const offline = galax({ probeCacheMs: 0, spawnImpl: spawnFixture((args, child, close) => {
    assert.deepEqual(args, ['--version']);
    close(0, '0.3.3');
  }) });
  assert.deepEqual(await offline.probe(), { status: 'offline',
    detail: '未认证：请先运行配置助手登录或配置 GALA_UID / GALA_MCP_TOKEN' });
  assert.equal((await collect(offline.dispatch({ prompt: '@galax image' })))[0].type, 'error');
  assert.match((await collect(offline.dispatch({ prompt: '@galax  ' })))[0].message, /提示词/);
});

test('probe coalesces calls for 30 seconds and allows caching to be disabled', async t => {
  setCredentials(t, 'fixture.uid', 'fixture+token');
  let timestamp = 0;
  const calls = [];
  const spawnImpl = spawnFixture((args, child, close) => {
    calls.push(args);
    if (args[0] === '--version') close(0, '0.3.3');
    else close(0, '{"ok":true,"data":{"ready":true}}');
  });
  const adapter = galax({ spawnImpl, now: () => timestamp });
  const [first, concurrent] = await Promise.all([adapter.probe(), adapter.probe()]);
  assert.equal(first.status, 'ready');
  assert.equal(concurrent, first);
  const probeArgs = [['--version'], ['doctor', '--json', '--no-input']];
  assert.deepEqual(calls, probeArgs);
  timestamp += 29_999;
  assert.equal(await adapter.probe(), first);
  timestamp++;
  assert.equal((await adapter.probe()).status, 'ready');
  assert.deepEqual(calls, [...probeArgs, ...probeArgs]);
  const uncached = galax({ spawnImpl, probeCacheMs: 0 });
  await uncached.probe();
  await uncached.probe();
  assert.deepEqual(calls.slice(4), [...probeArgs, ...probeArgs]);
});

test('JSONL progress and final metadata produce a single done with safe on-disk artifacts', async t => {
  setCredentials(t, 'fixture.uid', 'fixture+token');
  const directory = await mkdtemp(join(tmpdir(), 'galax-adapter-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const dataRoot = join(directory, 'fixture.uid');
  await mkdir(dataRoot);
  const adapter = galax({ dataRoot, spawnImpl: spawnFixture(async (args, child, close) => {
    if (args[0] === '--version') return close(0, '0.3.3');
    if (args[0] === 'doctor') return close(0, '{"ok":true,"data":{"ready":true}}');
    assert.equal(args[args.indexOf('--prompt') + 1], 'green pitch');
    assert.equal(args[args.indexOf('--model') + 1], 'fixture-model');
    assert.ok(args.includes('--jsonl') && args.includes('--wait'));
    const dir = args[args.indexOf('--output-dir') + 1];
    await writeFile(join(dir, 'fixture.uid.png'), 'png fixture');
    await writeFile(join(dir, 'job.json'), '{}');
    child.stdout.write('ignored line\r\n{"event":"progress","data":{"status":"running"}}\n');
    child.stdout.write('{"type":"delta","text":"processing fixture.uid"}\n');
    close(0, JSON.stringify({ ok: true, data: { model: 'fixture-model', downloads: [{ path: join(dir, 'fixture.uid.png') }] } }));
  }) });
  assert.equal((await adapter.probe()).status, 'ready');
  const events = await collect(adapter.dispatch({ text: ' @galax green pitch ', model: 'fixture-model' }));
  assert.deepEqual(events.map(event => event.type), ['status', 'delta', 'done']);
  assert.equal(events[1].text, 'processing ***');
  const { jobId, model, artifacts } = events[2].galax;
  assert.match(jobId, /^ga_[A-Za-z0-9-]{8,64}$/);
  assert.equal(model, 'fixture-model');
  assert.deepEqual(artifacts, [{
    filename: 'fixture.uid.png', mime: 'image/png', bytes: 11,
    url: '/api/control/galax/artifacts/' + jobId + '/fixture.uid.png',
  }]);
});

test('generation redacts stderr and ends on silence or cancellation, with no retry', async t => {
  setCredentials(t, 'fixture.uid', 'fixture+token');
  const dataRoot = await mkdtemp(join(tmpdir(), 'galax-adapter-'));
  t.after(() => rm(dataRoot, { recursive: true, force: true }));
  const checks = [
    { generate: close => close(1, '', 'uid=fixture.uid token=fixture+token'), expected: 'uid=*** token=***' },
    { generate: close => close(1, '', 'x'.repeat(2043) + 'fixture+token' + 'tail'), expected: 'x'.repeat(2043) + '***ta' },
    { generate: close => close(1, '{"ok":false,"error":{"code":"model_required"}}'), expected: /偏好/ },
    { generate() {}, expected: /长时间无输出/ },
    { generate(close, controller) { controller.abort(); }, abort: true, expected: /已取消/ },
  ];
  for (const { generate, expected, abort } of checks) {
    let submissions = 0;
    const controller = new AbortController();
    const adapter = galax({ dataRoot, firstLineMs: 20, spawnImpl: spawnFixture((args, child, close) => {
      if (args[0] === '--version') close(0, '0.3.3');
      else { submissions++; generate(close, controller); }
    }) });
    const [event] = await collect(adapter.dispatch({ text: '@galax image', signal: abort ? controller.signal : undefined }));
    assert.equal(submissions, 1);
    assert.equal(event.type, 'error');
    if (typeof expected === 'string') assert.equal(event.message, expected);
    else assert.match(event.message, expected);
  }
});
