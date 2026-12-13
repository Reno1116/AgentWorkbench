import test from 'node:test';
import assert from 'node:assert/strict';
import {ACCOUNT_META,QuotaError,createQuotaService,createAdapters,normalizeCodex,normalizeCompany,normalizeCompanyExclusive,normalizeDeepSeek,normalizePersonal,fetchJson} from '../lib/quotas.mjs';

test('monetary and company fields retain zero, missing, currencies and reserved accounting',()=>{
  const ds=normalizeDeepSeek({is_available:false,balance_infos:[{currency:'CNY',total_balance:'0.00'},{currency:'USD',total_balance:'12.345',granted_balance:'',topped_up_balance:null}],secret:'DO_NOT_RETURN'});
  assert.equal(ds.balances[0].total,'0.00');assert.equal(ds.balances[0].granted,null);assert.equal(ds.balances[1].total,'12.345');assert.equal(ds.available,false);
  const co=normalizeCompany({key:'DO_NOT_RETURN',info:{spend:3,max_budget:300,budgets:[{interval:1,period:'week',limit:300,spent:20,reserved:4,remaining:276}]}});
  assert.equal(co.budgets[0].remaining,'276');assert.equal(co.budgets[0].reserved,'4');assert.equal(co.budgets[0].unit,'公司额度');assert.equal(co.budgets[0].resetsAt,null);
  assert.ok(!JSON.stringify([ds,co]).includes('DO_NOT_RETURN'));
  assert.throws(()=>normalizeCompany({info:{max_budget:300,spend:3}}),QuotaError,'never invent a weekly balance from unrelated totals');
});
test('subscription values reject unknown, string, boolean and out-of-range percentages',()=>{
  const result=normalizeCodex({workers:[{id:'codex',quota:{source:'native',at:'2026-12-01T00:00:00Z',windows:[{minutes:300,usedPercent:0},{minutes:10080,usedPercent:101},{minutes:1440,usedPercent:'0'}]}}]});
  assert.equal(result.windows[0].remainingPercent,100);assert.equal(result.windows[1].remainingPercent,null);assert.equal(result.windows[2].remainingPercent,null);
  assert.throws(()=>normalizeCodex({workers:[{id:'codex',quota:{source:'observed',windows:[]}}]}),QuotaError);
  assert.throws(()=>normalizePersonal({schema:'other',windows:[]}),QuotaError);
  const personal=normalizePersonal({schema:'agent-dialogue.personal-quota.v1',updatedAt:'invalid',windows:[{minutes:300,usedPercent:50}],email:'DO_NOT_RETURN'});
  assert.equal(personal.updatedAt,null);assert.ok(!JSON.stringify(personal).includes('DO_NOT_RETURN'));
});
test('cache shares in-flight requests, marks stale timestamps and preserves old values on a single-source failure',async()=>{
  let now=Date.parse('2026-12-02T01:00:00Z'),calls=0,fail=false,release;
  const gate=new Promise(r=>release=r);
  const adapters=Object.fromEntries(ACCOUNT_META.map(m=>[m.id,async()=>{calls++;await gate;if(fail&&m.id==='deepseek')throw new QuotaError('network');return {balances:[{currency:'CNY',total:'5.00'}],updatedAt:new Date(now).toISOString()};}]));
  const service=createQuotaService({adapters,now:()=>now});
  const a=service.get(),b=service.get({force:true});release();assert.deepEqual(await a,await b);assert.equal(calls,5);
  await service.get({force:true});assert.equal(calls,5);
  now+=301000;fail=true;let state=await service.get();assert.equal(calls,10);
  const deepseek=value=>value.accounts.find(a=>a.id==='deepseek');
  assert.equal(deepseek(state).status,'error');assert.equal(deepseek(state).balances[0].total,'5.00');assert.equal(state.accounts.find(a=>a.id==='codex').status,'ready');
  now+=610000;state=await service.get();assert.equal(deepseek(state).status,'error');
  const stale=createQuotaService({adapters:Object.fromEntries(ACCOUNT_META.map(m=>[m.id,async()=>({updatedAt:'2020-01-01T00:00:00Z'})])),now:()=>now});
  assert.ok((await stale.get()).accounts.every(a=>a.status==='stale'));
});
test('changed account and removed configuration cannot inherit previous account amounts',async()=>{
  let now=0,mode='good';const adapters=Object.fromEntries(ACCOUNT_META.map(m=>[m.id,async()=>{
    if(mode==='switched')throw new QuotaError('auth','new-key');if(mode==='missing')throw new QuotaError('missing');
    return {accountKey:'old-key',balances:[{currency:'CNY',total:'50'}]};
  }]));
  const service=createQuotaService({adapters,now:()=>now});let data=await service.get();assert.ok(!JSON.stringify(data).includes('old-key'));
  now+=60001;mode='switched';data=await service.get();assert.equal(data.accounts[0].balances,undefined);
  now+=60001;mode='missing';data=await service.get();assert.equal(data.accounts[0].status,'unconfigured');assert.equal(data.accounts[0].updatedAt,null);
});
test('a newly present but broken source does not keep the old not-configured instructions',async()=>{
  let now=0,code='missing';
  const service=createQuotaService({now:()=>now,adapters:Object.fromEntries(ACCOUNT_META.map(m=>[m.id,async()=>{throw new QuotaError(code);}]))});
  const personal=value=>value.accounts.find(a=>a.id==='claude-me');
  assert.ok(personal(await service.get()).missing.length>0);
  now+=300001;code='format';const value=personal(await service.get());
  assert.equal(value.status,'error');assert.deepEqual(value.missing,[]);
});
test('five accounts in fixed order; dedicated company quota stays unconfigured with an explanation, never an invented number',async()=>{
  assert.deepEqual(ACCOUNT_META.map(m=>m.id),['codex','claude-gala','codex-gala','claude-me','deepseek']);
  const absent=Object.assign(new Error('absent'),{code:'ENOENT'});
  const adapters=createAdapters({dataRoot:'fixture',home:'fixture',read:async()=>{throw absent;},fetchImpl:async()=>{throw new Error('offline');}});
  await assert.rejects(adapters['codex-gala'](),{code:'missing'});
  const data=await createQuotaService({adapters,now:()=>0}).get();
  assert.equal(data.accounts.length,5);
  const find=id=>data.accounts.find(a=>a.id===id),dedicated=find('codex-gala');
  assert.equal(dedicated.status,'unconfigured');assert.equal(dedicated.errorCode,'missing');assert.equal(dedicated.updatedAt,null);
  assert.equal(dedicated.missing.length,2);assert.match(dedicated.missing[0],/专享额度/);assert.match(dedicated.missing[1],/500/);
  assert.equal(dedicated.defaultLimit,500);assert.equal(dedicated.budgets,undefined);assert.equal(dedicated.kind,'budget');
  assert.equal(find('codex').fiveHourUnlimited,true);
  assert.equal(find('claude-gala').defaultLimit,300);assert.equal(find('claude-gala').reserveFloor,50);
  assert.deepEqual(find('deepseek').balanceReference,{currency:'CNY',amount:100});assert.equal(find('deepseek').balanceReference.amount,100);
});
test('upstream requests never follow redirects and never expose response bodies in errors',async()=>{
  let opts;await assert.rejects(fetchJson('https://example.invalid',{fetchImpl:async(url,options)=>{opts=options;return new Response('DO_NOT_RETURN',{status:302,headers:{location:'https://another.invalid'}});}}),{code:'network'});
  assert.equal(opts.redirect,'manual');
  await assert.rejects(fetchJson('https://example.invalid',{fetchImpl:async()=>new Response('DO_NOT_RETURN',{status:401})}),error=>error.code==='auth'&&!error.message.includes('DO_NOT_RETURN'));
  await assert.rejects(fetchJson('https://example.invalid',{fetchImpl:async()=>new Response('x'.repeat(270000))}),{code:'format'});
  await assert.rejects(fetchJson('https://example.invalid',{fetchImpl:async()=>{throw new DOMException('DO_NOT_RETURN','TimeoutError');}}),{code:'timeout'});
});
test('adapters send each credential only to its approved origin and return no secrets',async()=>{
  const calls=[];const adapters=createAdapters({dataRoot:'fixture',home:'fixture',read:async path=>String(path).endsWith('.yaml')?'  DEEPSEEK_API_KEY: ds-fixture-secret':JSON.stringify({env:{ANTHROPIC_BASE_URL:'http://litellm.wckj.com:4000',ANTHROPIC_AUTH_TOKEN:'company-fixture-secret'}}),fetchImpl:async(url,opts)=>{
    calls.push({url:String(url),authorization:opts.headers.Authorization});return new Response(JSON.stringify(String(url).includes('deepseek')?{balance_infos:[{currency:'CNY',total_balance:'1'}]}:{key:'private-response-key',info:{budgets:[{period:'week',remaining:8}]}}));
  }});
  const company=await adapters['claude-gala'](),ds=await adapters.deepseek();
  assert.deepEqual(calls,[{url:'http://litellm.wckj.com:4000/key/info',authorization:'Bearer company-fixture-secret'},{url:'https://api.deepseek.com/user/balance',authorization:'Bearer ds-fixture-secret'}]);
  assert.ok(!JSON.stringify([company,ds]).includes('secret'));assert.ok(!JSON.stringify(company).includes('private-response-key'));
  const switched=createAdapters({home:'fixture',read:async()=>JSON.stringify({env:{ANTHROPIC_BASE_URL:'https://different.invalid',ANTHROPIC_AUTH_TOKEN:'secret'}}),fetchImpl:async()=>{throw new Error('must not run');}});
  await assert.rejects(switched['claude-gala'](),{code:'missing'});
});
test('dedicated company exclusive snapshot validates schema, preserves decimals and strips extra fields',async()=>{
  assert.throws(()=>normalizeCompanyExclusive({schema:'other',remaining:'10'}),QuotaError);
  assert.throws(()=>normalizeCompanyExclusive({schema:'agent-dialogue.company-exclusive-quota.v1',remaining:'bad'}),QuotaError);
  const parsed=normalizeCompanyExclusive({schema:'agent-dialogue.company-exclusive-quota.v1',limit:'500',remaining:'489.738384296',spent:'10.261615704',reserved:'0',resetsAt:'2026-12-07T00:00:00+08:00',updatedAt:'2026-12-02T12:03:09Z',cookie:'DO_NOT_RETURN'});
  assert.equal(parsed.budgets[0].remaining,'489.738384296');assert.equal(parsed.budgets[0].limit,'500');assert.equal(parsed.budgets[0].unit,'公司专享额度');
  assert.ok(!JSON.stringify(parsed).includes('DO_NOT_RETURN'));
  const adapters=createAdapters({dataRoot:'fixture',read:async p=>{
    if(String(p).endsWith('company-exclusive-quota.json'))return JSON.stringify({schema:'agent-dialogue.company-exclusive-quota.v1',remaining:'450'});
    throw Object.assign(new Error('absent'),{code:'ENOENT'});
  }});
  const snap=await adapters['codex-gala']();
  assert.equal(snap.budgets[0].remaining,'450');assert.equal(snap.budgets[0].limit,'500');
});
