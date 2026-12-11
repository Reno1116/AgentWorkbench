import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,writeFileSync,readdirSync,readFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
test('CLI observer preserves exact stdout and exit and records only successful JSON receipts',t=>{
  const folder=mkdtempSync(join(tmpdir(),'agent-dialogue-observer-'));
  t.after(()=>rmSync(folder,{recursive:true,force:true}));
  const script=join(folder,'fake-cli.mjs');
  const receipt=JSON.stringify({name:'task',turn:1,cwd:'D:\\Fixture',kind:'prompt'});
  writeFileSync(script,`await import(${JSON.stringify(pathToFileURL(resolve('integrations/broco-observer.mjs')).href)});process.stdout.write(${JSON.stringify(receipt+'\n')});`);
  const output=spawnSync(process.execPath,[script,'say','task','--json'],{env:{...process.env,AGENT_DIALOGUE_DATA:folder,AGENT_DIALOGUE_CALLER:'Codex'},encoding:'utf8',windowsHide:true});
  assert.equal(output.status,0);assert.equal(output.stdout,receipt+'\n');
  const files=readdirSync(join(folder,'callers'));assert.equal(files.length,1);
  const row=JSON.parse(readFileSync(join(folder,'callers',files[0]),'utf8'));assert.equal(row.caller,'Codex');assert.equal(row.name,'task');assert.ok(!('prompt' in row));
  const noHook=spawnSync(process.execPath,[script,'status','--json'],{env:{...process.env,AGENT_DIALOGUE_DATA:join(folder,'unused')},encoding:'utf8',windowsHide:true});
  assert.equal(noHook.status,0);assert.equal(noHook.stdout,receipt+'\n');
  for(const [name,env,expected,session] of [
    ['ambiguous',{AGENT_DIALOGUE_CALLER:'',CODEX_THREAD_ID:'outer-codex',CLAUDECODE:'1'},'调用方未记录',null],
    ['explicit',{AGENT_DIALOGUE_CALLER:'Claude',AGENT_DIALOGUE_CALLER_SESSION:'claude-session',CODEX_THREAD_ID:'outer-codex',CLAUDECODE:'1'},'Claude','claude-session']
  ]) {
    const output=spawnSync(process.execPath,[script,'say','task','--json'],{env:{...process.env,...env,AGENT_DIALOGUE_DATA:join(folder,name)},encoding:'utf8',windowsHide:true});
    assert.equal(output.status,0);const files=readdirSync(join(folder,name,'callers'));
    const entry=JSON.parse(readFileSync(join(folder,name,'callers',files[0]),'utf8'));assert.equal(entry.caller,expected);assert.equal(entry.callerSessionId,session);
  }
});
