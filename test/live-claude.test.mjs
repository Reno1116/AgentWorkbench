import test from 'node:test';
import assert from 'node:assert/strict';
import { claudeMe } from '../lib/control/adapters/claude-me.mjs';
import { claudeGala } from '../lib/control/adapters/claude-gala.mjs';

const mock = body => ({ command: process.execPath, args: ['-e', `
  const assert = require('node:assert/strict');
  const send = x => console.log(JSON.stringify(x));
  const rl = require('node:readline').createInterface({input: process.stdin});
  rl.once('line', line => {
    const req = JSON.parse(line);
    ${body}
  });
`] });
const fakeGate = body => claudeMe({
  sshHost: 'fixture.invalid', sshCommand: 'fixture-ssh',
  gateFixture(args) {
    assert.equal(args.at(-1), 'fixture.invalid');
    assert.ok(args.includes('StrictHostKeyChecking=yes'));
    return mock(body);
  },
});
const run = async (adapter, extra = {}) => {
  const events = [];
  const input = { mode: 'chat', project: process.cwd(), permissionMode: 'read_only', prompt: '测试',
    onActivity(e) { events.push(e); }, ...extra };
  for await (const event of adapter.dispatch(input)) events.push(event);
  return events;
};

test('SSH gate streams only public deltas, tracks parallel tools, and resumes a chat once', async () => {
  const events = await run(fakeGate(`
    assert.equal(req.mode, 'read');
    assert.equal(req.stream, true);
    assert.equal(req.resume, 'session-a');
    assert.equal(req.model, 'opus');
    let seq = 0;
    const emit = (type, fields) => send({seq: ++seq, type, ...fields});
    emit('queued'); emit('stream_start'); emit('message_start');
    emit('thinking_start', {text:'private'}); emit('thinking_end');
    emit('text_delta', {text:'查'}); emit('text_delta', {delta:'看'});
    for(const id of ['a','b']){
      emit('tool_use_start',{tool_use_id:id,name:'mcp__winhands__read_file'});
      emit('tool_use_input',{tool_use_id:id,input:{path:'file.txt',content:'private'}});
    }
    emit('message_end');
    for(const id of ['b','a']) emit('tool_result',{tool_use_id:id,result:'private',is_error:id==='b'});
    emit('message_start'); emit('text_delta',{text:'完成'}); emit('message_end');
    emit('result',{session_id:'session-b',is_error:false,result:'完成'});
  `), { session: { nativeSessionId: 'session-a' }, model: 'opus' });
  assert.deepEqual(events.map(e => e.kind ?? e.type), ['break','thinking','thoughtEnd','text','text',
    'tool','tool','tool','tool','toolEnd','toolEnd','break','text','message','session']);
  assert.deepEqual(events.filter(e => e.kind === 'toolEnd').map(e => [e.id,e.failed]), [['b',true],['a',false]]);
  assert.equal(events.at(-2).text, '完成');
  assert.equal(events.at(-1).nativeSessionId, 'session-b');
  assert.ok(!JSON.stringify(events).includes('private'));
});

test('SSH gate write stays in the approved worktree and never resumes or saves a chat', async () => {
  const adapter = fakeGate(`
    assert.equal(req.cwd, process.cwd());
    assert.equal(Object.hasOwn(req, 'mode'), false);
    assert.equal(req.stream, true);
    assert.equal(req.resume,undefined);
    send({seq:1,type:'result',result:'完成',session_id:'ignored'});
  `);
  const events = await run(adapter, { mode: 'write', permissionMode: 'write', project: 'unused', worktreePath: process.cwd(),
    session: { nativeSessionId: 'chat-one' } });
  assert.deepEqual(events.map(e => e.type), ['message']);
  const interactive = claudeMe({ remoteStreamCommand:'fixture', gateFixture(){assert.fail();}, streamFixture(){
    return mock("send({type:'result',result:'approved'});");
  } });
  assert.equal((await run(interactive, {mode:'write', permissionMode:'write', worktreePath:process.cwd()}))[0].text, 'approved');
});

test('SSH gate identifies mode rejection without exposing unknown plain text', async () => {
  const reject = line => run(fakeGate(`console.log(${JSON.stringify(line)}); process.exitCode = 2;`),
    { mode: 'write', permissionMode: 'write', worktreePath: process.cwd() });
  const unknown = await reject('claude-gate: private');
  assert.equal(unknown[0].code, 'ADAPTER_ERROR');
  assert.doesNotMatch(JSON.stringify(unknown), /private/);
  const events = await reject('claude-gate: mode 只能是 read 或省略');
  assert.deepEqual(events.map(e => e.type), ['error']);
  assert.equal(events[0].code, 'ADAPTER_ERROR');
  assert.match(events[0].message, /mode/);
});

test('SSH gate rejects malformed, missing, non-sequential, duplicate, failed and interrupted terminals', async () => {
  const result = "send({seq:1,type:'result',result:'private'});";
  for (const script of [
    "console.log('bad input');", "send({seq:1,type:'queued'});", result.replace('seq:1','seq:2'),
    result + result, result + 'process.exitCode=1;', "send({seq:1,type:'error',message:'private'});",
    "send({seq:1,type:'result',is_error:true,result:'private'});",
  ]) {
    const events = await run(fakeGate(script));
    assert.deepEqual(events.map(e => e.type), ['error']);
    assert.ok(!JSON.stringify(events).includes('private'));
  }
});

test('SSH gate cancellation after a delta closes a hanging child before result', {timeout: 8000}, async () => {
  const controller = new AbortController();
  const events = await run(fakeGate("send({seq:1,type:'text_delta',text:'ok'}); setInterval(()=>{},500);"), {
    signal: controller.signal, onActivity() { controller.abort(); },
  });
  assert.equal(events.at(-1).code, 'CANCELLED');
});

test('Gala read mode limits available tools and streams deltas without duplicating assistant text or leaking secrets', async () => {
  const adapter = claudeGala({
    command: 'fixture', apiKey: 'fake-unit-value',
    streamFixture(args) {
      assert.equal(args[args.indexOf('--tools') + 1], 'Read,Glob,Grep');
      assert.ok(args.includes('--include-partial-messages') && args.includes('--strict-mcp-config'));
      return mock(`
        assert.equal(process.env.AGENT_CROSS_CALL, '1');
        send({type:'system',subtype:'init'});
        const emit = (type, extras) => send({type:'stream_event',event:{type,...extras}});
        emit('message_start');
        emit('content_block_start',{content_block:{type:'thinking'}});
        emit('content_block_delta',{delta:{type:'thinking_delta',thinking:'private'}});
        emit('content_block_stop');
        for(const text of ['答','复','fake-unit','-value'])emit('content_block_delta',{delta:{type:'text_delta',text}});
        emit('content_block_stop');
        send({type:'assistant',message:{content:[{type:'text',text:'答复fake-unit-value'}, {type:'tool_use',id:'abc',name:'Read'}]}});
        send({type:'user',message:{content:[{type:'tool_result',tool_use_id:'abc',content:'private'}]}});
        send({type:'result',result:'答复fake-unit-value'});
      `);
    },
  });
  const events = await run(adapter);
  assert.deepEqual(events.map(e => e.kind ?? e.type), ['break','thinking','thoughtEnd','text','text','text','tool','toolEnd','message']);
  assert.equal(events.filter(e => e.kind === 'text').map(e => e.text).join(''), events.at(-1).text);
  assert.doesNotMatch(JSON.stringify(events), /private|fake-unit/);
});
