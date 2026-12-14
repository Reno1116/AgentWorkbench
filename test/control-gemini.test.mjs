import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gemini } from '../lib/control/adapters/gemini.mjs';
import { defaultFixtures, readStream, startFixture, temporaryData } from '../tools/control-smoke.mjs';

const prompt = 'Gemini fixture 私有提问';
const deniedMessage = 'agy 在无头模式下尝试调用受限工具被自动拒绝，未生成文字。请改用不需要执行命令的提问方式。';
const emptyReply = { type: 'error', code: 'EMPTY_REPLY', message: 'agy 未返回任何文字' };

async function runFixture({ stdout = '', stderr = '', exitCode = 0 } = {}) {
  const calls = [];
  const adapter = gemini({ fixture(args) {
    calls.push(args);
    return {
      command: process.execPath,
      args: ['-e', `
        process.stdout.write(${JSON.stringify(stdout)});
        process.stderr.write(${JSON.stringify(stderr)});
        process.exitCode = ${exitCode};
      `],
    };
  } });
  const events = [];
  for await (const event of adapter.dispatch({ project: process.cwd(), prompt, mode: 'chat' })) {
    events.push(event);
  }
  assert.equal(calls.length, 1);
  return { args: calls[0], events };
}

for (const diagnostic of ['auto-denied', 'No output produced', 'permission that headless mode cannot prompt']) {
  test(`Gemini classifies empty output with "${diagnostic}" without exposing stderr`, async () => {
    const { events } = await runFixture({ stderr: `fixture/private/path: ${diagnostic}` });
    assert.deepEqual(events, [{ type: 'error', code: 'TOOL_DENIED', message: deniedMessage }]);
  });
}

test('Gemini reports EMPTY_REPLY for empty output with blank or unrelated stderr', async () => {
  for (const stderr of ['', 'fixture/private/path: unrelated diagnostic']) {
    assert.deepEqual((await runFixture({ stderr })).events, [emptyReply]);
  }
});

test('Gemini keeps only the first 16 KiB of stderr and allows the process to finish', async () => {
  const beforeCap = 'x'.repeat(16 * 1024 - 20) + 'auto-denied';
  assert.deepEqual((await runFixture({ stderr: beforeCap })).events, [{ type: 'error', code: 'TOOL_DENIED', message: deniedMessage }]);
  const afterCap = 'x'.repeat(16 * 1024) + 'auto-denied'.repeat(500);
  assert.deepEqual((await runFixture({ stderr: afterCap })).events, [emptyReply]);
});

test('Gemini emits text with compatible flags, a read-only boundary and sanitized audit arguments', async () => {
  const { args, events } = await runFixture({ stdout: 'fixture 回复\n', stderr: 'auto-denied' });
  assert.deepEqual(events, [{ type: 'message', text: 'fixture 回复', format: 'markdown', partial: false }]);
  assert.deepEqual(args.slice(0, 3), ['--disable-slash-commands', '--output-format', 'text']);
  for (const flag of ['--mode', 'plan', '--dangerously-skip-permissions']) assert.ok(!args.includes(flag));
  const print = args.find(arg => arg.startsWith('--print='));
  assert.ok(print?.includes(prompt));
  assert.match(print, /只做项目内的只读分析/);
  assert.match(print, /只能用纯文字回复/);
  assert.match(print, /不要执行终端命令、访问凭据、调用其他模型或启动后台任务/);
  assert.match(print, /不要尝试调用任何工具/);
  assert.deepEqual(gemini().auditArgs, ['agy', 'acp', '--stdio', '--sandbox']);
});

test('Gemini preserves partial text before reporting a failed process', async () => {
  const { events } = await runFixture({ stdout: 'fixture 部分回复', stderr: 'auto-denied', exitCode: 2 });
  assert.deepEqual(events, [
    { type: 'message', text: 'fixture 部分回复', format: 'markdown', partial: true },
    { type: 'error', code: 'ADAPTER_ERROR', message: 'agy 调用失败' },
  ]);
});

test('a read-only room reports EMPTY_REPLY on SSE when an adapter yields no events', async t => {
  const tmp = await temporaryData();
  const fixtures = defaultFixtures();
  const memberId = 'codex-me';
  fixtures.set(memberId, {
    probe: async () => ({ status: 'ready' }),
    async *dispatch() {},
  });
  let wire, stream;
  t.after(async () => { stream?.close(); await wire?.close(); await tmp.remove(); });
  wire = await startFixture(tmp.directory, { fixtures });
  const { token } = await wire.bootstrap();
  const room = await wire.create(token, { allowMemberWrite: false });
  const path = `/rooms/${room.id}`;
  stream = await readStream(wire.base, `/api/control${path}/events`);
  const sent = await wire.write(`${path}/messages`, token, { text: `@${memberId} fixture` });
  assert.equal(sent.status, 202);
  await sent.json();

  const frames = [];
  let terminal;
  do {
    terminal = await stream.next();
    frames.push(terminal);
  } while (terminal.event !== 'status' || terminal.data.memberId !== memberId
    || ['awaiting', 'queued', 'working'].includes(terminal.data.status));

  assert.equal(terminal.data.status, 'error');
  assert.equal(terminal.data.code, 'EMPTY_REPLY');
  const error = frames.at(-2);
  assert.equal(error.event, 'error');
  assert.equal(error.data.memberId, memberId);
  assert.equal(error.data.code, 'EMPTY_REPLY');
  assert.equal(error.data.message, terminal.data.note);
  assert.doesNotMatch(JSON.stringify(frames), /回复已返回/);
  const detail = await (await wire.request(`/api/control${path}`)).json();
  assert.equal(detail.cursor, terminal.id);
  assert.equal(detail.members.find(member => member.id === memberId).status, 'error');
  assert.doesNotMatch(JSON.stringify(detail), /回复已返回/);
});
