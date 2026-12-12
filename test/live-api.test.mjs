import assert from 'node:assert/strict';
import test from 'node:test';
import { openaiChat } from '../lib/control/adapters/openai-chat.mjs';

const fixture = 'mock-1234-hidden-5678';
const frame = (delta, finish_reason = null) => 'data: ' + JSON.stringify({ choices: [{ delta, finish_reason }] }) + '\r\n\r\n';
const end = 'data: [DONE]\n\n';
const chat = (id, fetchImpl) => openaiChat({
  id, label: id, fetchImpl,
  providers: { load: async () => ({ baseUrl: 'https://fixture.invalid', apiKey: fixture, model: 'sample' }) },
});

for (const id of ['deepseek', 'glm', 'gala']) {
  test(id + ' streams split UTF-8 text before done and publishes no private reasoning', { timeout: 3000 }, async () => {
    const calls = [], first = Promise.withResolvers();
    let wire;
    const adapter = chat(id, async (_, init) => {
      assert.equal(JSON.parse(init.body).stream, true);
      return new Response(new ReadableStream({ start(controller) {
        wire = controller;
        const input = ': keepalive\n\n' + frame({ reasoning_content: 'private' }) + frame({ content: '开始' });
        for (const octet of Buffer.from(input)) controller.enqueue(Uint8Array.of(octet));
      } }));
    });
    const result = Array.fromAsync(adapter.dispatch({ mode: 'chat', prompt: 'test', onActivity: event => {
      calls.push(event);
      if (event.kind === 'text') first.resolve();
    } }));
    await first.promise;
    assert.deepEqual(calls, [{ kind: 'thinking' }, { kind: 'thoughtEnd' }, { kind: 'text', text: '开始' }]);
    wire.enqueue(Buffer.from(frame({ content: '完成' }) + frame({}, 'stop') + end));
    const messages = await result;
    assert.equal(messages.length, 1);
    assert.equal(messages[0].text, '开始完成');
    assert.deepEqual(calls.at(-1), { kind: 'text', text: '完成' });
  });
}

test('API masks split echoes, inline thoughts and fragmented silent replies', async () => {
  for (const source of ['公开<think>private</think>文字' + fixture + '末尾' + fixture.slice(-4), '[[pass]]']) {
    const events = [];
    const wire = Array.from(source, content => frame({ content })).join('') + end;
    const [message] = await Array.fromAsync(chat('glm', async () => new Response(wire)).dispatch({
      mode: 'chat', prompt: 'test', onActivity: event => events.push(event), allowSilence: true,
    }));
    const visible = events.map(event => event.text ?? '').join('');
    if (source === '[[pass]]') {
      assert.equal(visible, '');
      assert.equal(message.text, source);
    } else {
      assert.equal(visible, '公开文字［凭据已隐藏］末尾［凭据已隐藏］');
      assert.equal(message.text, visible);
      assert.doesNotMatch(JSON.stringify(events), /private|hidden|mock|5678/);
    }
  }
});

test('API accepts JSON in the same response, with explicit effort fallback only once', async () => {
  const requests = [], events = [];
  const [message] = await Array.fromAsync(chat('gala', async (_, init) => {
    requests.push(JSON.parse(init.body));
    if (requests.length === 1) return Response.json({ error: 'unsupported reasoning_effort' }, { status: 400 });
    return Response.json({ choices: [{ message: { content: '答复' } }] });
  }).dispatch({ mode: 'chat', prompt: 'test', effort: 'low', onActivity: e => events.push(e) }));
  assert.deepEqual(requests.map(body => [body.stream, body.reasoning_effort]), [[true, 'low'], [true, undefined]]);
  assert.equal(message.effortDefaulted, true);
  assert.deepEqual(events, [{ kind: 'text', text: '答复' }]);
});

test('API rejects truncated and erroneous streams without exposing error bodies', async () => {
  for (const wire of [frame({ content: '部分' }), 'data: invalid\n\n', 'data: {"error":"private"}\n\n' + end]) {
    const events = [];
    const result = await Array.fromAsync(chat('deepseek', async () => new Response(wire)).dispatch({
      mode: 'chat', prompt: 'test', onActivity: e => events.push(e),
    }));
    assert.equal(result.length, 1);
    assert.equal(result[0].code, 'ADAPTER_ERROR');
    assert.doesNotMatch(JSON.stringify([events, result]), /private/);
  }
});

test('API cancellation stops a stalled reader without emitting a final answer', { timeout: 3000 }, async () => {
  const controller = new AbortController();
  let cancelled = false;
  const result = await Array.fromAsync(chat('deepseek', async () => new Response(new ReadableStream({
    start(stream) { stream.enqueue(Buffer.from(frame({ content: '部分' }))); },
    cancel() { cancelled = true; },
  }))).dispatch({ mode: 'chat', prompt: 'test', signal: controller.signal, onActivity: () => controller.abort() }));
  assert.equal(result[0].code, 'CANCELLED');
  assert.equal(cancelled, true);
});

test('API preserves HTTP auth, rate and redirect errors with streaming enabled', async () => {
  for (const [status, code] of [[401, 'PROVIDER_AUTH'], [429, 'PROVIDER_RATE_LIMIT'], [307, 'ADAPTER_ERROR']]) {
    const events = [];
    const [result] = await Array.fromAsync(chat('gala', async () => new Response(fixture, { status })).dispatch({
      mode: 'chat', prompt: 'test', onActivity: event => events.push(event),
    }));
    assert.equal(result.code, code);
    assert.deepEqual(events, []);
    assert.ok(!result.message.includes(fixture));
  }
});

test('API stream deadline cancels the reader and reports a timeout', { timeout: 3000 }, async t => {
  const timeout = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => timeout.signal);
  let cancelled = false;
  const [event] = await Array.fromAsync(chat('glm', async () => new Response(new ReadableStream({
    start(stream) { stream.enqueue(Buffer.from(frame({ reasoning_content: 'private' }))); },
    cancel() { cancelled = true; },
  }))).dispatch({ mode: 'chat', prompt: 'test', onActivity: () => timeout.abort() }));
  assert.equal(event.code, 'PROVIDER_TIMEOUT');
  assert.equal(cancelled, true);
});
