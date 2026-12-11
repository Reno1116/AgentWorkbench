import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [mode, ...args] = process.argv.slice(2);
const root = process.env.AGENT_DIALOGUE_FIXTURE;
const { createGateStore } = await import(pathToFileURL(join(root, 'lib', 'gates.mjs')));
const gates = createGateStore();
const brocoPath = join(root, 'broco');
const workerPath = join(root, 'fake-worker.mjs');
const tracePath = join(root, 'worker-starts.txt');

function write(path, contents) {
  writeFileSync(path, contents, 'utf8');
}

function set(channel, enabled) {
  const { revision } = gates.getState();
  return gates.setChannel(channel, { enabled, expectedRevision: revision });
}

if (mode === 'build') {
  mkdirSync(join(brocoPath, 'bin'), { recursive: true });
  mkdirSync(join(brocoPath, 'lib'), { recursive: true });
  write(join(brocoPath, 'package.json'), '{"type":"module"}');
  write(tracePath, '');
  write(workerPath, String.raw`
import { appendFileSync } from 'node:fs';
const [name] = process.argv.slice(2);
appendFileSync(process.env.AGENT_DIALOGUE_FIXTURE_TRACE, name + '\n');
if (name === 'hold') {
  process.stdin.resume();
  await new Promise(resolve => process.stdin.once('end', resolve));
}
console.log('fixture reply');
`);
  write(join(brocoPath, 'bin', 'broco'), "#!/usr/bin/env node\nawait import('../lib/cli.mjs')\n");
  write(join(brocoPath, 'lib', 'cli-process.mjs'), `
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
export function executable(name) {
  const worker = fileURLToPath(new URL('../../fake-worker.mjs', import.meta.url));
  const child = spawn(process.execPath, [worker, name], { windowsHide: true });
  const done = once(child, 'exit');
  return { child, done };
}
`);
  write(join(brocoPath, 'lib', 'crew.mjs'), `
import { executable } from './cli-process.mjs'
export class Crew {
  constructor({ worker = 'codex', model = 'personal' } = {}) {
    this.workerSettings = () => ({ id: 'fixture-project', worker, model })
    this.store = { claim() {} }
    this.queue = []
    this.active = null
  }
  async say({ name, worker, model }) {
    const { worker: defaultWorker, model: defaultModel } = this.workerSettings()
    return this.acceptSay({ name, worker: worker ?? defaultWorker, model: model ?? defaultModel })
  }
  async acceptSay({ name, worker, model, requestedAttachments }) {
    const settings = this.workerSettings()
    const execution = { model, attachments: [] }
    if (requestedAttachments?.length) {
      execution.attachments = requestedAttachments
    }
    if (this.active) {
      const active = this.active
      const steer = !execution.attachments.length && active && await active.ready.promise
      if (steer) return { kind: 'injected' }
      this.queue.push({ name, provider: worker, model, execution })
      return { kind: 'queued' }
    }
    return this.startTurn({ name, provider: worker, model, execution })
  }
  async startTurn(c) {
    c = { ...c, ...c.execution }
    try {
      this.store.claim(c)
    } catch (error) {
      this.lastError = error.message
      throw error
    }
    const { child, done } = executable(c.name)
    this.active = { child, ready: { promise: Promise.resolve(true) } }
    if (c.name === 'hold') return { child, done }
    child.stdin.end()
    const [code] = await done
    this.active = null
    if (code !== 0) throw new Error('fixture worker failed')
    return { name: c.name, turn: 1, cwd: process.cwd(), kind: 'started' }
  }
  async dequeue() {
    return this.startTurn(this.queue.shift())
  }
}
`);
  write(join(brocoPath, 'lib', 'runner-main.mjs'), `
const RUNNER_PROTOCOL = 15
export function ready() {
  const res = { end: JSON.parse }
  return res.end(JSON.stringify({ pid: process.pid, protocol: RUNNER_PROTOCOL, credentialProxy: true }))
}
`);
  write(join(brocoPath, 'lib', 'cli.mjs'), `
import { parseArgs } from 'node:util'
import { Crew } from './crew.mjs'
import { ready as runnerHealth } from './runner-main.mjs'
const ready = () => process.env.FIXTURE_OLD_RUNNER ? {} : runnerHealth()
async function main() {
  const { positionals: [cmd, name], values } = parseArgs({ allowPositionals: true, options: {
    worker: { type: 'string' }, model: { type: 'string' }, json: { type: 'boolean' }
  } })
  const runner = await ready()
  if (cmd === 'status') return console.log('fixture status')
  const result = await new Crew().say({ ...values, name })
  console.log(JSON.stringify(result))
}
main().catch(error => { console.error(error.message); process.exitCode = 1 })
`);
} else if (mode === 'set') {
  set(args[0], args[1] === 'true');
} else if (mode === 'issue') {
  gates.issueOverride(args[0], args[1] ? { project: resolve(args[1]), task: args[2] } : {});
} else if (mode === 'exercise') {
  const run = (argv, env = {}) => spawnSync(process.execPath, ['--no-warnings', join(brocoPath, 'bin', 'broco'), ...argv],
    { encoding: 'utf8', env: { ...process.env, ...env }, timeout: 10000, windowsHide: true });
  const count = () => readFileSync(tracePath, 'utf8').trim().split('\n').filter(Boolean).length;
  const start = count();
  set('codex', true);
  set('codex-gala', false);
  set('deepseek', false);
  const cases = [
    ['say', 'company', 'codex-gala', '--worker=codex', '--model=ccs-gala/gpt-6.2-sol'],
    ['review', 'company-review', 'codex-gala', '--worker', 'codex', '--model', 'ccs-gala/gpt-6.2-sol'],
    ['map', 'deepseek-batch', 'deepseek', '--worker', 'custom:deepseek', '--model', 'deepseek-flash'],
    ['retry', 'deepseek-retry', 'deepseek', '--worker=custom:deepseek']
  ];
  for (const [cmd, name, channel, ...flags] of cases) {
    const denied = run([cmd, name, ...flags, '--json']);
    assert.equal(denied.status, 1, denied.stderr);
    assert.match(denied.stderr, new RegExp('channel=' + channel + ' reason=channel_disabled request=[0-9a-f-]{36}'));
  }
  assert.equal(count(), start);
  assert.equal(run(['say', 'personal', '--json']).status, 0);
  assert.equal(count(), start + 1);
  assert.equal(run(['say', 'stale-runner'], { FIXTURE_OLD_RUNNER: '1' }).status, 1);
  assert.equal(run(['status'], { FIXTURE_OLD_RUNNER: '1' }).stdout.trim(), 'fixture status');
  assert.equal(count(), start + 1);
  console.log('PASS: broco gates the parsed worker and model and refuses launches through an unpatched runner');

  const { Crew } = await import(pathToFileURL(join(brocoPath, 'lib', 'crew.mjs')));
  const crew = new Crew({ model: 'ccs-gala/gpt-6.2-sol' });
  await assert.rejects(crew.say({ name: 'resolved-default' }), /channel=codex-gala/);
  set('codex-gala', true);
  const running = await crew.say({ name: 'hold' });
  try {
    // Attachments prevent the upstream native steer and send this request to the queue.
    const pending = await crew.acceptSay({ name: 'queued-before-close', worker: 'codex',
      model: 'ccs-gala/gpt-6.2-sol', requestedAttachments: [{}] });
    assert.equal(pending.kind, 'queued');
    set('codex-gala', false);
    await assert.rejects(crew.say({ name: 'new-after-close' }), /channel_disabled/);
    gates.issueOverride('codex-gala', { project: 'fixture-project', task: 'approved-queued' });
    assert.equal((await crew.say({ name: 'approved-queued' })).kind, 'queued');
    assert.equal(running.child.exitCode, null);
  } finally {
    running.child.stdin.end();
    assert.deepEqual(await running.done, [0, null]);
    crew.active = null;
  }
  // A stale conversation model must not mask the saved execution model.
  crew.queue[0].model = 'personal';
  await assert.rejects(crew.dequeue(), /channel=codex-gala reason=channel_disabled/);
  assert.match(crew.lastError, /request=[0-9a-f-]{36}/);
  assert.equal((await crew.dequeue()).kind, 'started');
  await assert.rejects(crew.say({ name: 'approved-queued' }), /channel_disabled/);
  assert.equal(count(), start + 3);
  console.log('PASS: dequeue checks the saved model, spends one scoped ticket and lets an active worker finish');
} else {
  throw new Error('Unknown fixture mode');
}
