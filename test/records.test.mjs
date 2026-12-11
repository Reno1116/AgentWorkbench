import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { readBroco,readDirect,groupCalls,directStatus,redact,brocoStatus,cleanSnippet } from '../lib/records.mjs';

const base=mkdtempSync(join(tmpdir(),'agent-dialogue-records-'));
after(()=>rmSync(base,{recursive:true,force:true}));
const taskPreamble = '以下决策已确认，不要再追问，直接执行。';

test('cleanSnippet removes an opening template and Markdown while preserving plain phrases',()=>{
  const text = `  ${taskPreamble}\r\n\r\n## 目标与验收标准\r\n### **整理 \`任务标题\`**\r\n  - 清洗摘要\r\n\t* 保留原文  `;
  assert.equal(cleanSnippet(text),'整理 任务标题 清洗摘要 保留原文');
  assert.equal(cleanSnippet('## 目标\n\n整理任务'),'整理任务');
  for (const phrase of ['fixture task','任务 direct:a','原文 a']) {
    assert.equal(cleanSnippet(phrase),phrase);
  }
});
test('cleanSnippet includes the ellipsis in its length limit',()=>{
  assert.equal(cleanSnippet('abcdef',6),'abcdef');
  assert.equal(cleanSnippet('abcdef',5),'abcd…');
  assert.equal(cleanSnippet('甲'.repeat(141)),'甲'.repeat(139)+'…');
  assert.equal(cleanSnippet('甲⚽😀乙',4),'甲⚽…');
  assert.equal(cleanSnippet('abcdef',0),'');
});

function fixture(title = 'fixture task') {
  const root=mkdtempSync(join(base,'broco-'));mkdirSync(join(root,'projects','p1'),{recursive:true});
  const registry=new DatabaseSync(join(root,'registry-v2.sqlite'));
  registry.exec('CREATE TABLE projects(id TEXT,name TEXT,repoPath TEXT)');
  registry.prepare('INSERT INTO projects VALUES(?,?,?)').run('p1','Test','D:\\Test');registry.close();
  const file=join(root,'projects','p1','tickets.sqlite'),db=new DatabaseSync(file);
  db.exec(`CREATE TABLE conversations(id TEXT,name TEXT,cwd TEXT,model TEXT,status TEXT,activity TEXT,turn INTEGER,provider TEXT,native_id TEXT);
    CREATE TABLE tickets(cid TEXT,title TEXT,stage TEXT,flag TEXT,created INTEGER,updated INTEGER,started INTEGER);
    CREATE TABLE collaboration(cid TEXT,parent TEXT);
    CREATE TABLE tasks(cid TEXT,number INTEGER,outcome TEXT);
    CREATE TABLE messages(id INTEGER,cid TEXT,turn INTEGER,number INTEGER,kind TEXT,content TEXT,error TEXT);
    CREATE TABLE turns(cid TEXT,turn INTEGER,status TEXT,started INTEGER,finished INTEGER,error TEXT);`);
  db.prepare('INSERT INTO conversations VALUES(?,?,?,?,?,?,?,?,?)').run('c1','fixture','D:\\Test','fixture-model','idle','done',7,'custom:deepseek','native');
  db.prepare('INSERT INTO tickets VALUES(?,?,?,?,?,?,?)').run('c1',title,'review',null,1000,15000,1000);
  for(let i=1;i<=7;i++) {
    db.prepare('INSERT INTO turns VALUES(?,?,?,?,?,?)').run('c1',i,'done',i*1000,i*1000+100,null);
    for(const [kind,content] of [['prompt',`请检查第${i}轮`],['reply',`第${i}轮回复 <script>bad()</script>`]])
      db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?)').run(i*2+(kind==='reply'?1:0),'c1',i,i,kind,content,null);
  }
  db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?)').run(999,'c1',7,9,'thinking','HIDDEN-REASONING',null);
  db.close();return {root,file};
}
test('complete broco history, original text, explicit unknown caller, no private reasoning; read-only database',()=>{
  const {root,file}=fixture();const before=createHash('sha256').update(readFileSync(file)).digest('hex');
  const result=readBroco(root,base),c=result.conversations[0];
  assert.equal(result.source.status,'ok');assert.equal(c.messageCount,14);assert.equal(c.rounds,7);
  assert.equal(c.caller,'调用方未记录');assert.equal(c.status,'returned');assert.equal(c.worker,'deepseek');
  assert.ok(c.messages[1].text.includes('<script>bad()</script>'));assert.ok(!c.searchText.includes('HIDDEN-REASONING'));
  assert.equal(c.messages[0].timeLabel,'轮次开始');
  assert.equal(c.callerSessionId,null);assert.equal(c.brocoStage,'review');assert.equal(c.outcome,null);assert.equal(c.outcomeReason,null);
  assert.equal(c.hasParent,false);assert.equal(c.parentTurn,null);
  assert.equal(createHash('sha256').update(readFileSync(file)).digest('hex'),before);
});
test('broco cleans generated titles and preserves other titles verbatim',()=>{
  const cases = [
    ['### **整理 \`摘要\`**','整理 摘要'],
    [`${taskPreamble}\n## 目标\n清理回复`,'清理回复'],
    [taskPreamble,'fixture'],
    ['', 'fixture'],
    ['保留  **原样**','保留  **原样**']
  ];
  for (const [title, expected] of cases) {
    const {root}=fixture(title);
    assert.equal(readBroco(root,base).conversations[0].title,expected);
  }
});
test('broco summarizes the latest reply even with later progress, and leaves it empty without a reply',()=>{
  const {root,file}=fixture();
  const db = new DatabaseSync(file);
  const reply = '### **第七轮回复**\n- <script>bad()</script>';
  try {
    db.prepare("UPDATE messages SET content=? WHERE turn=7 AND kind='reply'").run(reply);
    db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?)').run(1000,'c1',7,10,'assistant','更晚的进度',null);
    const [conversation] = readBroco(root,base).conversations;
    assert.equal(conversation.messages.at(-1).kind,'progress');
    assert.equal(conversation.messages.at(-2).text,reply);
    assert.equal(conversation.replyPreview,'第七轮回复 <script>bad()</script>');

    db.exec("DELETE FROM messages WHERE kind='reply'");
    const [withoutReply] = readBroco(root,base).conversations;
    assert.equal(withoutReply.messages.at(-1).kind,'progress');
    assert.equal(withoutReply.replyPreview,'');
  } finally { db.close(); }
});
test('broco exposes the caller session from the exact round, else the earliest recorded round, else null',()=>{
  const {root}=fixture();const row=(turn,extra)=>JSON.stringify({schema:1,cwd:'D:\\Test',name:'fixture',turn,caller:'Codex',...extra});
  const exact=mkdtempSync(join(base,'session-exact-'));mkdirSync(join(exact,'callers'));
  writeFileSync(join(exact,'callers','a.json'),row(3,{callerSessionId:'thread-early'}));
  writeFileSync(join(exact,'callers','b.json'),row(7,{callerSessionId:'thread-latest'}));
  assert.equal(readBroco(root,exact).conversations[0].callerSessionId,'thread-latest');
  const earlier=mkdtempSync(join(base,'session-earlier-'));mkdirSync(join(earlier,'callers'));
  writeFileSync(join(earlier,'callers','a.json'),row(3,{callerSessionId:'thread-early'}));
  writeFileSync(join(earlier,'callers','b.json'),row(5,{callerSessionId:'thread-later'}));
  writeFileSync(join(earlier,'callers','c.json'),row(7,{callerSessionId:null}));
  assert.equal(readBroco(root,earlier).conversations[0].callerSessionId,'thread-early');
  const none=mkdtempSync(join(base,'session-none-'));mkdirSync(join(none,'callers'));
  writeFileSync(join(none,'callers','a.json'),row(7,{}));
  writeFileSync(join(none,'callers','b.json'),JSON.stringify({schema:1,cwd:'D:\\Other',name:'fixture',turn:7,caller:'Codex',callerSessionId:'other-project'}));
  const c=readBroco(root,none).conversations[0];assert.equal(c.caller,'Codex');assert.equal(c.callerSessionId,null);
});
test('broco schemas with outcome reasons and parent turns are read when the columns exist',()=>{
  const {root,file}=fixture();const db=new DatabaseSync(file);
  db.exec(`ALTER TABLE tickets ADD COLUMN outcome TEXT;ALTER TABLE tickets ADD COLUMN outcome_reason TEXT;
    ALTER TABLE collaboration ADD COLUMN parent_turn INTEGER;ALTER TABLE tasks ADD COLUMN outcome_reason TEXT;`);
  db.prepare('UPDATE tickets SET outcome=?,outcome_reason=? WHERE cid=?').run('fail','ticket reason','c1');
  db.prepare('INSERT INTO collaboration VALUES(?,?,?)').run('c1','c0',3);
  db.prepare('INSERT INTO tasks VALUES(?,?,?,?)').run('c1',1,'fail','first attempt');
  db.prepare('INSERT INTO tasks VALUES(?,?,?,?)').run('c1',2,'pass','review passed');
  db.close();
  const result=readBroco(root,base),c=result.conversations[0];assert.equal(result.source.status,'ok');
  assert.equal(c.outcome,'pass');assert.equal(c.outcomeReason,'review passed');assert.equal(c.status,'accepted');
  assert.equal(c.hasParent,true);assert.equal(c.parentTurn,3);assert.equal(c.relatedId,'broco:p1:c0');assert.equal(c.brocoStage,'review');
});
test('ticket-level outcome is the fallback when no task outcome is recorded',()=>{
  const {root,file}=fixture();const db=new DatabaseSync(file);
  db.exec('ALTER TABLE tickets ADD COLUMN outcome TEXT;ALTER TABLE tickets ADD COLUMN outcome_reason TEXT;');
  db.prepare('UPDATE tickets SET outcome=?,outcome_reason=? WHERE cid=?').run('blocked','waiting for access','c1');db.close();
  const c=readBroco(root,base).conversations[0];
  assert.equal(c.outcome,'blocked');assert.equal(c.outcomeReason,'waiting for access');assert.equal(c.status,'returned','ticket outcome never changes the existing status mapping');
});
test('broco caller recorded only for the exact cwd, ticket and round',()=>{
  const {root}=fixture();const data=mkdtempSync(join(base,'identities-'));mkdirSync(join(data,'callers'));
  writeFileSync(join(data,'callers','x.json'),JSON.stringify({schema:1,cwd:'D:\\Test',name:'fixture',turn:7,caller:'Codex'}));
  const c=readBroco(root,data).conversations[0];assert.equal(c.caller,'Codex');assert.equal(c.messages[0].from,'调用方未记录');assert.equal(c.messages[12].from,'Codex');
});
test('missing or broken source is an error, never a healthy empty collection',()=>{
  assert.equal(readBroco(join(base,'missing'),base).source.status,'error');
  const bad=mkdtempSync(join(base,'bad-'));writeFileSync(join(bad,'registry-v2.sqlite'),'broken');assert.equal(readBroco(bad,base).source.status,'error');
});
test('state mapping separates returned, acceptance, error and blocked',()=>{
  assert.equal(brocoStatus({status:'idle',stage:'done'},{status:'done',finished:100}),'returned');
  assert.equal(brocoStatus({status:'idle',stage:'done'},{status:'running'}),'running');
  assert.equal(brocoStatus({status:'idle',stage:'done'},{status:'queued'}),'queued');
  assert.equal(brocoStatus({status:'idle',stage:'done'}),'unknown');
  assert.equal(brocoStatus({status:'idle',stage:'done',outcome:'pass'}),'accepted');
  assert.equal(brocoStatus({status:'idle',stage:'done',outcome:'blocked'}),'unknown');
  assert.equal(brocoStatus({status:'running',stage:'working'}),'running');
  assert.equal(brocoStatus({flag:'error'}),'error');
  assert.equal(brocoStatus({flag:'stopped'}),'stopped');
});
const call=(id,overrides={})=>({schema:1,id,worker:'claude-gala',caller:'Codex',project:'D:\\Project',prompt:'原文 '+id,startedAt:'2026-12-02T01:00:00.000Z',updatedAt:'2026-12-02T01:01:00.000Z',finishedAt:'2026-12-02T01:01:00.000Z',status:'returned',reply:'真实回复',pid:123,...overrides});
test('direct titles and previews are cleaned while the request and reply bodies stay verbatim',()=>{
  const data=mkdtempSync(join(base,'direct-'));mkdirSync(join(data,'calls'));
  const details = '甲'.repeat(150);
  const prompt = `${taskPreamble}\r\n## 目标\r\n### **整理 \`任务标题\`**\r\n* ${details}`;
  const replyLead = '已通过'.padEnd(120,'验');
  const reply = `### **${replyLead}**\r\n- password="fixture secret with spaces"`;
  writeFileSync(join(data,'calls','a.json'),JSON.stringify(call('a',{prompt,reply})));

  const [conversation] = readDirect(data).conversations;
  const requestPreview = `整理 任务标题 ${details}`;
  assert.equal(conversation.title,requestPreview.slice(0,55)+'…');
  assert.equal(conversation.preview,requestPreview.slice(0,139)+'…');
  assert.equal(conversation.replyPreview,`${replyLead} password="[已遮盖]"`);
  assert.deepEqual(conversation.messages.map(message=>message.text),[prompt,reply]);
});
test('a direct record with a non-text reply remains readable with an empty reply preview',()=>{
  const data=mkdtempSync(join(base,'direct-'));mkdirSync(join(data,'calls'));
  writeFileSync(join(data,'calls','a.json'),JSON.stringify(call('a',{reply:42})));
  const [conversation] = readDirect(data).conversations;
  assert.equal(conversation.status,'unknown');
  assert.equal(conversation.replyPreview,'');
  assert.equal(conversation.messages.at(-1).text,42);
});
test('resume grouping is scoped to account, project, exact session; unknown calls stay independent',()=>{
  const records=[call('a',{sessionId:'s1'}),call('b',{resume:'s1'}),call('c',{resume:'s1',worker:'claude-me'}),call('d',{resume:'s1',project:'D:\\Other'}),call('e'),call('f')];
  const groups=groupCalls(records);assert.equal(groups.length,5);assert.equal(groups.find(g=>g[0].id==='a').length,2);
});
test('dead recorder produces unknown result; duration does not imply failure',()=>{
  assert.equal(directStatus(call('a',{status:'running'}),()=>false),'unknown');
  assert.equal(directStatus(call('a',{status:'running'}),()=>true),'running');
  assert.equal(directStatus(call('a',{status:'interrupted'})),'unknown');
  assert.equal(directStatus(call('a',{status:'returned',reply:''})),'unknown');
  assert.equal(directStatus(call('a',{status:'returned',reply:'  '})),'unknown');
});
test('BOM record accepted, corrupt file visible without dropping other conversations',()=>{
  const data=mkdtempSync(join(base,'direct-'));mkdirSync(join(data,'calls'));
  writeFileSync(join(data,'calls','one.json'),'\uFEFF'+JSON.stringify(call('one')));
  writeFileSync(join(data,'calls','two.json'),'broken');
  const result=readDirect(data);assert.equal(result.conversations.length,1);assert.equal(result.sources[0].status,'error');assert.match(result.sources[0].detail,/two.json/);
});
test('installed-but-unused worker accurately waits without invented history',()=>{
  const data=mkdtempSync(join(base,'waiting-'));writeFileSync(join(data,'integrations.json'),JSON.stringify({schema:1,workers:{'claude-gala':true,'claude-me':true}}));
  const result=readDirect(data);assert.equal(result.conversations.length,0);assert.equal(result.sources[1].status,'waiting');
});
test('codex-me direct discussion is recorded under its own account and keeps the Antigravity caller',()=>{
  const data=mkdtempSync(join(base,'codex-me-'));mkdirSync(join(data,'calls'));
  writeFileSync(join(data,'calls','x.json'),JSON.stringify(call('x',{worker:'codex-me',caller:'Antigravity',sessionId:'t1'})));
  writeFileSync(join(data,'calls','y.json'),JSON.stringify(call('y',{worker:'codex-me',caller:'Antigravity',resume:'t1'})));
  writeFileSync(join(data,'calls','z.json'),JSON.stringify(call('z',{resume:'t1'})));
  const result=readDirect(data);assert.equal(result.conversations.length,2);
  const c=result.conversations.find(v=>v.worker==='codex-me');assert.equal(c.caller,'Antigravity');assert.equal(c.messages.filter(m=>m.kind==='request').length,2);
  assert.equal(c.messages[0].from,'Antigravity');assert.equal(c.messages[0].to,'Codex · 个人（直接讨论）');
  const source=result.sources.find(s=>s.id==='codex-me');assert.equal(source.status,'ok');
  assert.equal(readDirect(mkdtempSync(join(base,'codex-me-empty-'))).sources.find(s=>s.id==='codex-me').status,'waiting');
});
test('codex-gala direct discussion is separated from codex-me',()=>{
  const data=mkdtempSync(join(base,'codex-gala-'));mkdirSync(join(data,'calls'));
  writeFileSync(join(data,'calls','g1.json'),JSON.stringify(call('g1',{worker:'codex-gala',caller:'Antigravity',sessionId:'tg1'})));
  const result=readDirect(data);assert.equal(result.conversations.length,1);
  assert.equal(result.conversations[0].worker,'codex-gala');
  assert.equal(result.conversations[0].messages[0].to,'Codex · 公司（直接讨论）');
  assert.equal(result.sources.find(s=>s.id==='codex-gala').status,'ok');
});
test('direct calls expose the recorded caller session, or null when none was saved',()=>{
  const data=mkdtempSync(join(base,'direct-session-'));mkdirSync(join(data,'calls'));
  writeFileSync(join(data,'calls','a.json'),JSON.stringify(call('a',{sessionId:'s1',callerSessionId:'thread-1'})));
  writeFileSync(join(data,'calls','b.json'),JSON.stringify(call('b',{resume:'s1',startedAt:'2026-12-02T02:00:00.000Z'})));
  writeFileSync(join(data,'calls','c.json'),JSON.stringify(call('c')));
  const result=readDirect(data),find=id=>result.conversations.find(c=>c.id===id);
  assert.equal(result.conversations.length,2);
  assert.equal(find('direct:a').callerSessionId,'thread-1','falls back to the first call of the same native session');
  assert.equal(find('direct:c').callerSessionId,null);
});
test('credentials masked recursively without losing task text',()=>{
  const value=redact({text:'Bearer top-secret api_key="private-key" password=private-pass; 普通任务',nested:['sk-proj-12345678901234567890']});
  assert.ok(!JSON.stringify(value).match(/top-secret|private-key|private-pass|12345678901234567890/));assert.match(value.text,/普通任务/);
});
