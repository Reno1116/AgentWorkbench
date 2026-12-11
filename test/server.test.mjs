import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeServer } from '../server.mjs';
import { createGateStore } from '../lib/gates.mjs';

test('existing API routes keep their behavior',async()=>{
  let quotaCalls=0;
  const dataRoot=mkdtempSync(join(tmpdir(),'agent-dialogue-legacy-server-'));mkdirSync(join(dataRoot,'workflows'));
  writeFileSync(join(dataRoot,'workflows','thread-1.json'),JSON.stringify({schema:1,sessionId:'thread-1',caller:'Codex',title:'fixture workflow',project:'D:\\Fixture',stage:3,stageStatus:'waiting_user',summary:'等确认',
    startedAt:'2026-12-02T01:00:00.000Z',updatedAt:'2026-12-02T01:10:00.000Z',history:[{stage:3,status:'waiting_user',summary:'等确认',at:'2026-12-02T01:10:00.000Z'}]}));
  const server=makeServer({dataRoot,quotaService:{get:async({force})=>{quotaCalls++;return {accounts:[],force};}},getSnapshot:()=>({app:'agent-dialogue',sources:[],conversations:[
    {id:'fixture:one',title:'fixture',worker:'claude-gala',caller:'Codex',status:'returned',callerSessionId:'thread-1',hasParent:false,outcome:'pass',sessionId:'NATIVE-SESSION',model:'fixture-model',messages:[{text:'原文'}]},
    {id:'fixture:two',title:'unattributed',worker:'deepseek',status:'unknown',callerSessionId:null,hasParent:true,outcome:null,messages:[{text:'原文'}]}]})});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const port=server.address().port;
  const get=(path,headers={},method='GET')=>new Promise((resolve,reject)=>{
    const req=request({host:'127.0.0.1',port,path,headers,method},res=>{let body='';res.setEncoding('utf8');res.on('data',x=>body+=x);res.on('end',()=>resolve({status:res.statusCode,body,headers:res.headers}));});req.on('error',reject);req.end();
  });
  try {
    assert.equal((await get('/api/health')).status,200);
    assert.equal(JSON.parse((await get('/api/quotas?refresh=1')).body).force,true);
    assert.equal((await get('/api/quotas',{Origin:'https://evil.example'})).status,403);
    assert.equal((await get('/api/quotas',{},'POST')).status,405);
    assert.equal(quotaCalls,1,'rejected requests never reach the quota providers');
    const list=await get('/api/conversations');assert.equal(list.status,200);assert.ok(!JSON.parse(list.body).conversations[0].messages);
    const listed=JSON.parse(list.body).conversations;
    assert.equal(listed[0].callerSessionId,'thread-1');assert.equal(listed[0].hasParent,false);assert.equal(listed[0].outcome,'pass');
    assert.equal(listed[1].callerSessionId,null);assert.equal(listed[1].hasParent,true);assert.ok(!list.body.includes('NATIVE-SESSION'));
    const flows=await get('/api/workflows');assert.equal(flows.status,200);assert.equal(flows.headers['cache-control'],'no-store');
    assert.ok(flows.headers['content-security-policy'].includes("frame-ancestors 'none'"));assert.equal(flows.headers['x-content-type-options'],'nosniff');
    const data=JSON.parse(flows.body);
    assert.equal(data.app,'agent-dialogue');assert.equal(data.stages.length,6);assert.equal(data.checkpointSource.status,'ok');
    assert.equal(data.workflows.length,1);assert.equal(data.workflows[0].id,'session:thread-1');assert.equal(data.workflows[0].mode,'6-stage');
    assert.equal(data.workflows[0].title,'fixture workflow');assert.equal(data.workflows[0].currentState.code,'waiting_user');
    assert.equal(data.workflows[0].stages.length,6);assert.equal(data.workflows[0].stages[2].status,'waiting_user');
    assert.deepEqual(data.workflows[0].nodes.map(n=>n.conversationId),['fixture:one']);
    assert.deepEqual(data.workflows[0].edges,[{from:'session:thread-1',to:'fixture:one',kind:'dispatch',label:'派单'}]);
    assert.deepEqual(data.standalone.map(n=>n.id),['fixture:two']);
    assert.ok(!flows.body.match(/原文|NATIVE-SESSION|fixture-model/),'workflow summaries carry no message bodies or native session ids');
    assert.equal((await get('/api/workflows',{},'POST')).status,405);
    assert.equal((await get('/api/workflows',{Host:'evil.example'})).status,403);
    assert.equal((await get('/api/workflows',{Origin:'https://evil.example'})).status,403);
    assert.equal((await get('/api/workflows',{'Sec-Fetch-Site':'cross-site'})).status,403);
    assert.equal((await get('/api/workflows/extra')).status,404);
    assert.equal((await get('/api/conversations/fixture%3Aone')).status,200);
    assert.equal((await get('/api/conversations/not-found')).status,404);
    assert.equal((await get('/api/conversations',{Host:'evil.example'})).status,403);
    assert.equal((await get('/api/conversations',{Origin:'https://evil.example'})).status,403);
    assert.equal((await get('/api/conversations',{'Sec-Fetch-Site':'cross-site'})).status,403);
    assert.equal((await get('/api/conversations',{'Sec-Fetch-Site':'same-site'})).status,403);
    assert.equal((await get('/api/conversations',{},'POST')).status,405);
    for(const path of ['/data/calls/one.json','/../README.md','/%2e%2e/README.md','/api/conversations/%GG']) assert.ok([400,404].includes((await get(path)).status));
    assert.ok((await get('/api/health')).headers['content-security-policy'].includes("frame-ancestors 'none'"));
  } finally {
    await new Promise(r=>server.close(r));
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

async function testServer(t, options = {}) {
  const base = mkdtempSync(join(tmpdir(), 'agent-dialogue-server-'));
  const dataRoot = join(base, 'data'), publicRoot = join(base, 'public'), runsDir = join(base, 'runs');
  mkdirSync(dataRoot);
  mkdirSync(publicRoot);
  const server = makeServer({ dataRoot, publicRoot, runsDir, getSnapshot: () => ({ conversations: [] }), ...options });
  t.after(async () => {
    try { await new Promise(resolve => server.close(resolve)); }
    finally { rmSync(base, { recursive: true, force: true }); }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = server.address().port, host = `127.0.0.1:${port}`;
  const send = (path, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    if (Array.isArray(body)) {
      for (const chunk of body) req.write(chunk);
      req.end();
    } else {
      req.end(body);
    }
  });
  return { base, dataRoot, publicRoot, runsDir, host, send };
}

test('only exact loopback same-origin JSON writes can update gates or issue a one-shot ticket', async t => {
  const { dataRoot, host, send } = await testServer(t);
  const headers = { Host: host, Origin: `http://${host}`, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' };
  const get = async () => JSON.parse((await send('/api/model-gates')).body);
  const initial = await get();
  assert.equal(initial.channels.codex, true);
  assert.equal(initial.channels['codex-gala'], true);
  const togglePath = '/api/model-gates/codex', permitPath = '/api/model-gates/codex/temp-allow';
  const body = JSON.stringify({ enabled: false, expectedRevision: initial.revision });
  for (const path of [togglePath, permitPath]) {
    const method = path === togglePath ? 'PUT' : 'POST';
    const payload = method === 'PUT' ? body : '{}';
    for (const change of [
      { Host: 'rebound.invalid' }, { Host: host.replace('127.0.0.1', 'localhost') },
      { Origin: 'http://evil.invalid' }, { Origin: `http://${host}/` }, { Origin: undefined },
      { Origin: `http://${host.replace('127.0.0.1', 'localhost')}` },
      { 'Sec-Fetch-Site': undefined }, { 'Sec-Fetch-Site': 'none' }, { 'Sec-Fetch-Site': 'same-site' }
    ]) {
      const supplied = Object.fromEntries(Object.entries({ ...headers, ...change }).filter(([, value]) => value !== undefined));
      assert.equal((await send(path, { method, headers: supplied, body: payload })).status, 403);
    }
  }
  assert.equal((await send(togglePath, { method: 'PUT', headers: { ...headers, 'Content-Type': 'text/plain' }, body })).status, 415);
  assert.equal((await send(togglePath, { method: 'PUT', headers: { ...headers, 'Content-Type': ['application/json', 'text/plain'] }, body })).status, 415);
  assert.equal((await send(togglePath, { method: 'PUT', headers, body: '{' })).status, 400);
  assert.equal((await send(togglePath, { method: 'PUT', headers, body: JSON.stringify({ enabled: false }) })).status, 400);
  assert.equal((await send(togglePath, { method: 'PUT', headers: { ...headers, 'Content-Length': 4100 }, body: 'x'.repeat(4100) })).status, 413);
  assert.equal((await send(togglePath, { method: 'PUT', headers, body: ['x'.repeat(2100), 'x'.repeat(2100)] })).status, 413);
  assert.equal((await send('/api/model-gates/claude-me/../codex', { method: 'PUT', headers, body })).status, 405);
  assert.equal((await send(togglePath, { method: 'POST', headers, body })).status, 405);
  assert.equal((await send(permitPath, { method: 'PUT', headers, body })).status, 405);
  assert.equal((await send('/api/model-gates/unknown', { method: 'PUT', headers, body })).status, 404);
  assert.deepEqual(await get(), initial);

  const updated = await send(togglePath, { method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8' }, body });
  assert.equal(updated.status, 200);
  const off = JSON.parse(updated.body);
  assert.equal(off.channels.codex, false);
  assert.equal(off.revision, initial.revision + 1);
  const conflict = await send(togglePath, { method: 'PUT', headers, body });
  assert.equal(conflict.status, 409);
  assert.equal(JSON.parse(conflict.body).code, 'revision_conflict');
  const permit = await send(permitPath, { method: 'POST', headers, body: '{}' });
  assert.equal(permit.status, 201);
  assert.equal(JSON.parse(permit.body).scope, 'next');
  assert.deepEqual(await get(), off);
  const gates = createGateStore({ dataRoot });
  const launch = { channel: 'codex', entrypoint: 'server-test' };
  assert.equal((await gates.launch(launch, () => 'started')).result, 'started');
  assert.equal((await gates.launch(launch, () => assert.fail('reused ticket'))).allowed, false);

  writeFileSync(join(dataRoot, 'model-gates.json'), '{corrupt');
  assert.equal((await get()).status, 'corrupted');
  assert.equal((await send(permitPath, { method: 'POST', headers, body: '{}' })).status, 503);
});

test('overview uses cache and local quota files without starting a provider refresh', async t => {
  const time = Date.parse('2026-12-03T00:00:00Z'), now = () => time;
  const updatedAt = new Date(time).toISOString();
  const provider = t.mock.method(globalThis, 'fetch', () => assert.fail('Overview tried to refresh a quota provider'));
  const { dataRoot, runsDir, send } = await testServer(t, { now });
  writeFileSync(join(dataRoot, 'company-exclusive-quota.json'), JSON.stringify({
    schema: 'agent-dialogue.company-exclusive-quota.v1', remaining: '75', limit: '500', updatedAt
  }));
  mkdirSync(join(runsDir, 'run-1'), { recursive: true });
  writeFileSync(join(runsDir, 'run-1', 'state.json'), JSON.stringify({ updated_at: updatedAt, debug: 'not-exposed' }));
  const response = await send('/api/overview');
  assert.equal(response.status, 200);
  assert.equal(response.headers['cache-control'], 'no-store');
  const overview = JSON.parse(response.body);
  assert.deepEqual(Object.keys(overview), ['summary', 'alerts', 'runs', 'quotaAlerts', 'spaceWeather']);
  assert.equal(overview.runs[0].runId, 'run-1');
  assert.doesNotMatch(response.body.toString(), /not-exposed/);
  assert.equal(overview.quotaAlerts.find(quota => quota.channel === 'codex-gala').remainingPercent, 15);
  assert.equal(overview.quotaAlerts.find(quota => quota.channel === 'claude-gala').message, '未获取');
  assert.equal(overview.spaceWeather.status, 'unavailable');
  assert.deepEqual(overview.spaceWeather.history, []);
  assert.equal(provider.mock.callCount(), 0);
  assert.deepEqual(readdirSync(dataRoot), ['company-exclusive-quota.json'], 'the overview never changes model gates');

  const cached = await testServer(t, { now, quotaService: {
    get: () => assert.fail('Only /api/quotas may refresh providers'),
    peek: () => ({ accounts: [{ id: 'deepseek', status: 'ready', balances: [{ currency: 'CNY', total: '14' }] }] })
  } });
  const fromCache = JSON.parse((await cached.send('/api/overview')).body);
  assert.equal(fromCache.quotaAlerts.find(quota => quota.channel === 'deepseek').status, 'low');
});

test('overview reports a queued launch and terminal reasons from the latest NightShift state', async t => {
  const now = () => Date.parse('2026-12-03T00:00:00Z');
  const { runsDir, send } = await testServer(t, { now, quotaService: { get: async () => ({ accounts: [] }) } });
  const runDir = join(runsDir, 'run-1');
  mkdirSync(runDir, { recursive: true });
  const state = {
    plan: { run_id: 'run-1', deadline: '2026-12-03T01:00:00Z' },
    tasks: { task1: { status: 'pending' } }
  };
  const cases = [
    [{}, ['queued', 'launch', 'active', '未设置']],
    [{ interrupted_at: '2026-12-03T00:00:00Z' }, ['interrupted', null, 'blocked', '已中断']],
    [{ live_unknown: true }, ['blocked', null, 'blocked', '已隔离']]
  ];
  for (const [patch, expected] of cases) {
    writeFileSync(join(runDir, 'state.json'), JSON.stringify({ ...state, ...patch }));
    const response = await send('/api/overview');
    assert.equal(response.status, 200);
    const { runs, summary } = JSON.parse(response.body);
    const [{ status, stage, stageStatus, eta }] = runs;
    assert.deepEqual([status, stage, stageStatus, eta], expected);
    assert.deepEqual(summary.runs, runs);
    assert.doesNotMatch(summary.text, /执行状态待核实/);
  }
});

test('workbench serves the root entry and hashed assets, and retires legacy static routes', async t => {
  const { publicRoot, send } = await testServer(t);
  const workbench = join(publicRoot, 'workbench');
  const html = '<!doctype html><title>Workbench fixture</title>';
  const asset = '/assets/index-aB12_cd9.js';
  const script = 'console.log("fixture");';
  mkdirSync(join(workbench, 'assets'), { recursive: true });
  writeFileSync(join(workbench, 'index.html'), html);
  writeFileSync(join(workbench, asset.slice(1)), script);

  const csp = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
  for (const [method, path] of [['GET', '/'], ['HEAD', '/'], ['GET', '/index.html']]) {
    const response = await send(path, { method });
    assert.equal(response.status, 200);
    assert.equal(response.headers['content-type'], 'text/html; charset=utf-8');
    assert.equal(response.headers['cache-control'], 'no-cache');
    assert.equal(response.headers['content-security-policy'], csp);
    assert.equal(response.headers['content-length'], String(Buffer.byteLength(html)));
    assert.equal(response.body.toString(), method === 'HEAD' ? '' : html);
  }
  const hashed = await send(asset);
  assert.equal(hashed.status, 200);
  assert.equal(hashed.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.equal(hashed.body.toString(), script);

  for (const [method, path, location] of [
    ['GET', '/workbench', '/'],
    ['GET', '/workbench/', '/'],
    ['GET', '/workbench?from=old', '/?from=old'],
    ['HEAD', '/workbench/?from=old', '/?from=old'],
    ['GET', '/workbench' + asset, asset],
    ['GET', '/workbench' + asset + '?x=%2F&x=1', asset + '?x=%2F&x=1'],
  ]) {
    const response = await send(path, { method });
    assert.equal(response.status, 308);
    assert.equal(response.headers.location, location);
    assert.equal(response.headers['cache-control'], 'no-cache');
    assert.equal(response.body.length, 0);
  }
  for (const method of ['GET', 'HEAD']) {
    const favicon = await send('/favicon.ico', { method });
    assert.equal(favicon.status, 204);
    assert.equal(favicon.headers['cache-control'], 'public, max-age=86400');
    assert.equal(favicon.body.length, 0);
  }
  for (const path of ['/', '/index.html', asset, '/workbench', '/workbench/', '/workbench' + asset, '/favicon.ico']) {
    const response = await send(path, { method: 'POST' });
    assert.equal(response.status, 405, path);
    assert.equal(response.headers.allow, 'GET, HEAD');
  }

  // Leftover files under public must not bring back the retired routes.
  mkdirSync(join(publicRoot, 'media'));
  for (const name of [
    'app.js', 'rover.js', 'rover.css', 'dust.js', 'panel.js', 'style.css',
    'quotas.js', 'quotas.css', 'workflow.js', 'workflow.css', 'media/driving-loop.mp4',
  ]) {
    writeFileSync(join(publicRoot, name), 'leftover fixture');
    assert.equal((await send('/' + name)).status, 404, name);
  }
});
