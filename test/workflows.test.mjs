import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,mkdirSync,writeFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WORKFLOW_STAGES,readCheckpoints,buildWorkflows } from '../lib/workflows.mjs';

const base=mkdtempSync(join(tmpdir(),'agent-dialogue-workflows-'));
after(()=>rmSync(base,{recursive:true,force:true}));
const at=clock=>`2026-12-02T${clock}:00.000Z`;
const clockAt=clock=>()=>Date.parse(at(clock));
const conv=(id,overrides={})=>({id,title:'任务 '+id,project:'D:\\Project',worker:'claude-gala',workerLabel:'Claude · 公司',caller:'Codex',
  status:'returned',statusLabel:'回复已返回，待验收',origin:'wrapper',startedAt:at('01:00'),updatedAt:at('01:05'),rounds:1,messageCount:2,
  preview:'摘要 '+id,relatedId:null,hasParent:false,outcome:null,outcomeReason:null,callerSessionId:null,
  model:'fixture-model',sessionId:'native-'+id,messages:[{round:1,kind:'request',text:'MESSAGE-BODY '+id}],...overrides});
const checkpoint=(sessionId,overrides={})=>({schema:1,sessionId,caller:'Antigravity',title:'大任务',project:'D:\\Checkpoint',stage:1,stageStatus:'active',
  summary:null,startedAt:at('00:00'),updatedAt:at('00:00'),history:[{stage:1,status:'active',summary:null,at:at('00:00')}],...overrides});
function dataWith(files={}) {
  const data=mkdtempSync(join(base,'data-'));mkdirSync(join(data,'workflows'));
  for(const [name,value] of Object.entries(files)) writeFileSync(join(data,'workflows',name),typeof value==='string'?value:JSON.stringify(value));
  return data;
}

test('six fixed stages are exported in order',()=>{
  assert.deepEqual(WORKFLOW_STAGES.map(s=>[s.id,s.key]),[[1,'requirements'],[2,'design'],[3,'approval'],[4,'execute'],[5,'review'],[6,'deliver']]);
  assert.deepEqual(WORKFLOW_STAGES.map(s=>s.shortTitle),['1理需求','2搭框架','3等拍板','4执行','5终审','6交付']);
});
test('broco and direct calls of one caller session form a single call chain; other sessions stay separate',()=>{
  const data=mkdtempSync(join(base,'empty-'));
  const result=buildWorkflows({dataRoot:data,now:clockAt('02:00'),conversations:[
    conv('broco:p1:c1',{origin:'broco',worker:'deepseek',workerLabel:'DeepSeek',callerSessionId:'thread-1',startedAt:at('01:00'),updatedAt:at('01:30'),replyPreview:'已完成验收'}),
    conv('direct:a',{callerSessionId:'thread-1',startedAt:at('00:30'),updatedAt:at('00:40')}),
    conv('direct:b',{callerSessionId:'thread-2',caller:'Antigravity',startedAt:at('00:10'),updatedAt:at('00:20')})]});
  assert.equal(result.app,'agent-dialogue');assert.equal(result.updatedAt,at('02:00'));assert.equal(result.stages.length,6);
  assert.deepEqual(result.workflows.map(w=>w.id),['session:thread-1','session:thread-2'],'most recently updated first');
  const flow=result.workflows[0];
  assert.equal(flow.sessionId,'thread-1');assert.equal(flow.mode,'call-chain');assert.equal(flow.stages,null);assert.equal(flow.caller,'Codex');
  assert.deepEqual(flow.nodes.map(n=>n.id),['direct:a','broco:p1:c1'],'nodes ordered by start time');
  assert.deepEqual(flow.nodes.map(n=>n.origin),['wrapper','broco']);
  assert.equal(flow.title,'任务 direct:a');assert.equal(flow.project,'D:\\Project');
  assert.equal(flow.startedAt,at('00:30'));assert.equal(flow.updatedAt,at('01:30'));
  assert.deepEqual(flow.participants,['Codex','claude-gala','deepseek']);
  assert.equal(flow.checkpointUpdatedAt,null);assert.equal(flow.checkpointStale,false);
  assert.equal(flow.currentState.code,'returned');assert.equal(flow.currentState.label,'回复待验收');assert.ok(flow.currentState.detail);
  const node=flow.nodes[1];
  assert.equal(node.conversationId,'broco:p1:c1');assert.equal(node.workerLabel,'DeepSeek');assert.equal(node.stageId,null);
  assert.equal(node.messageCount,2);assert.equal(node.preview,'摘要 broco:p1:c1');
  assert.equal(node.replyPreview,'已完成验收');assert.equal(flow.nodes[0].replyPreview,'');
  assert.deepEqual(flow.edges,[{from:'session:thread-1',to:'direct:a',kind:'dispatch',label:'派单'},{from:'session:thread-1',to:'broco:p1:c1',kind:'dispatch',label:'派单'}]);
  assert.equal(result.workflows[1].caller,'Antigravity');assert.deepEqual(result.standalone,[]);
  assert.equal(result.checkpointSource.status,'ok');
  assert.ok(!JSON.stringify(result).match(/MESSAGE-BODY|fixture-model|native-direct/),'message bodies and native session ids are never copied');
});
test('calls without a caller session stay standalone and are never merged by time, title or project',()=>{
  const same={startedAt:at('01:00'),updatedAt:at('01:05'),title:'同名任务'};
  const result=buildWorkflows({dataRoot:mkdtempSync(join(base,'empty-')),now:clockAt('02:00'),conversations:[
    conv('direct:a',same),conv('direct:b',same),conv('direct:c',{callerSessionId:'',updatedAt:at('01:50')}),conv('direct:d',{callerSessionId:'   ',updatedAt:at('00:10')}),
    conv('direct:e',{callerSessionId:'thread-1',...same})]});
  assert.equal(result.workflows.length,1);assert.deepEqual(result.workflows[0].nodes.map(n=>n.id),['direct:e']);
  assert.deepEqual(result.standalone.map(n=>n.id),['direct:c','direct:a','direct:b','direct:d'],'one summary per record, most recently updated first');
  assert.equal(result.standalone[1].title,'同名任务');assert.equal(result.standalone[1].stageId,null);assert.equal(result.standalone[0].messages,undefined);
  assert.deepEqual(buildWorkflows().workflows,[]);assert.deepEqual(buildWorkflows().standalone,[]);
});
test('stage checkpoints light six stages, show sessions without any call, and survive corrupt files',()=>{
  const data=dataWith({
    'thread-1.json':'\uFEFF'+JSON.stringify(checkpoint('thread-1',{stage:4,summary:'分流中',updatedAt:at('00:50'),history:[
      {stage:1,status:'done',summary:'需求已理清',at:at('00:00')},{stage:2,status:'done',summary:null,at:at('00:10')},
      {stage:3,status:'waiting_user',summary:'等确认方案',at:at('00:20')},{stage:4,status:'active',summary:'分流中',at:at('00:50')},
      {stage:9,status:'active',at:at('00:55')},{stage:4,status:'active',at:'not-a-date'}]})),
    'fresh.json':checkpoint('fresh-session',{title:'刚开始的任务',startedAt:at('01:00'),updatedAt:at('01:00'),history:[{stage:1,status:'active',summary:null,at:at('01:00')}]}),
    'broken.json':'{broken',
    'bad-stage.json':checkpoint('bad-stage',{stage:7}),
    'bad-status.json':checkpoint('bad-status',{stageStatus:'paused'}),
    'bad-session.json':checkpoint('  '),
    'bad-schema.json':checkpoint('bad-schema',{schema:2}),
    'notes.txt':'ignored'});
  const read=readCheckpoints(data);
  assert.deepEqual(read.checkpoints.map(c=>c.sessionId).sort(),['fresh-session','thread-1']);
  assert.equal(read.errors.length,5);for(const name of ['broken.json','bad-stage.json','bad-status.json','bad-session.json','bad-schema.json'])assert.ok(read.error.includes(name));
  assert.equal(read.checkpoints.find(c=>c.sessionId==='thread-1').history.length,4,'malformed history entries are skipped');
  const missing=readCheckpoints(join(base,'missing'));assert.deepEqual(missing.checkpoints,[]);assert.equal(missing.error,null);

  const result=buildWorkflows({dataRoot:data,now:clockAt('01:10'),conversations:[
    conv('direct:early',{callerSessionId:'thread-1',startedAt:'2026-12-01T23:00:00.000Z',updatedAt:'2026-12-01T23:05:00.000Z'}),
    conv('direct:plan',{callerSessionId:'thread-1',startedAt:at('00:30'),updatedAt:at('00:35')}),
    conv('broco:p1:work',{origin:'broco',worker:'deepseek',workerLabel:'DeepSeek',callerSessionId:'thread-1',startedAt:at('01:00'),updatedAt:at('01:05')})]});
  assert.equal(result.checkpointSource.status,'error');assert.match(result.checkpointSource.detail,/broken\.json/);assert.match(result.checkpointSource.detail,/bad-stage\.json/);
  assert.deepEqual(result.workflows.map(w=>w.sessionId),['thread-1','fresh-session']);
  const flow=result.workflows[0];
  assert.equal(flow.mode,'6-stage');assert.equal(flow.title,'大任务');assert.equal(flow.project,'D:\\Checkpoint');assert.equal(flow.caller,'Antigravity');
  assert.equal(flow.startedAt,'2026-12-01T23:00:00.000Z');assert.equal(flow.updatedAt,at('01:05'));assert.equal(flow.checkpointUpdatedAt,at('00:50'));
  assert.deepEqual(flow.participants,['Antigravity','claude-gala','deepseek']);
  assert.deepEqual(flow.stages.map(s=>s.status),['done','done','done','active','pending','pending']);
  assert.deepEqual(flow.stages.map(s=>s.id),[1,2,3,4,5,6]);assert.equal(flow.stages[3].title,'分流执行');
  assert.equal(flow.stages[0].summary,'需求已理清');assert.equal(flow.stages[2].summary,'等确认方案');assert.equal(flow.stages[2].updatedAt,at('00:20'));
  assert.equal(flow.stages[3].summary,'分流中');assert.equal(flow.stages[3].updatedAt,at('00:50'));assert.equal(flow.stages[4].updatedAt,null);
  assert.deepEqual(flow.nodes.map(n=>[n.id,n.stageId]),[['direct:early',null],['direct:plan',3],['broco:p1:work',4]],'stage link only from checkpoint time windows');
  assert.equal(flow.checkpointStale,false);assert.deepEqual(flow.currentState,{code:'active',label:'阶段 4 · 分流执行',detail:'分流中'});
  const fresh=result.workflows[1];
  assert.equal(fresh.id,'session:fresh-session');assert.equal(fresh.mode,'6-stage');assert.equal(fresh.title,'刚开始的任务');
  assert.deepEqual(fresh.nodes,[]);assert.deepEqual(fresh.edges,[]);assert.deepEqual(fresh.participants,['Antigravity']);
  assert.deepEqual(fresh.stages.map(s=>s.status),['active','pending','pending','pending','pending','pending']);
  assert.equal(fresh.currentState.code,'active');assert.equal(fresh.currentState.label,'阶段 1 · 理需求');
});
test('an active checkpoint goes stale after 30 minutes only when no call is running or queued',()=>{
  const data=dataWith({'t.json':checkpoint('thread-1',{stage:4,history:[{stage:4,status:'active',summary:null,at:at('00:00')}]})});
  const flow=(clock,conversations=[])=>buildWorkflows({dataRoot:data,now:clockAt(clock),conversations}).workflows[0];
  assert.equal(flow('00:29').checkpointStale,false);assert.equal(flow('00:30').checkpointStale,false,'exactly 30 minutes is not yet stale');
  const stale=flow('00:31',[conv('direct:a',{callerSessionId:'thread-1',startedAt:at('00:05'),updatedAt:at('00:06'),status:'accepted'})]);
  assert.equal(stale.checkpointStale,true);assert.equal(stale.currentState.code,'active');assert.match(stale.currentState.detail,/30 分钟/);
  const running=flow('00:31',[conv('direct:a',{callerSessionId:'thread-1',status:'running'})]);
  assert.equal(running.checkpointStale,false);assert.equal(running.currentState.code,'running');assert.equal(running.currentState.label,'模型执行中');
  assert.equal(flow('00:31',[conv('direct:a',{callerSessionId:'thread-1',status:'queued'})]).checkpointStale,false);
  for(const stageStatus of ['waiting_user','done','blocked']) {
    const other=dataWith({'t.json':checkpoint('thread-1',{stage:3,stageStatus})});
    assert.equal(buildWorkflows({dataRoot:other,now:clockAt('05:00')}).workflows[0].checkpointStale,false,stageStatus);
  }
});
test('current state follows the documented priority',()=>{
  const state=(stageStatus,statuses,stage=3)=>{
    const data=stageStatus?dataWith({'t.json':checkpoint('thread-1',{stage,stageStatus,summary:'说明'})}):mkdtempSync(join(base,'empty-'));
    return buildWorkflows({dataRoot:data,now:clockAt('00:05'),conversations:statuses.map((status,i)=>conv('direct:'+i,{callerSessionId:'thread-1',status}))}).workflows[0].currentState;
  };
  assert.equal(state('blocked',['running','error']).code,'running');
  assert.equal(state('waiting_user',['error','returned']).code,'blocked');assert.equal(state('blocked',[]).label,'异常 / 阻塞');assert.equal(state('blocked',[]).detail,'说明');
  assert.deepEqual(state('waiting_user',['returned']),{code:'waiting_user',label:'等待你拍板',detail:'说明'});
  assert.equal(state('active',['returned']).code,'active');
  assert.equal(state(null,['returned','accepted']).code,'replied');
  assert.equal(buildWorkflows({dataRoot:mkdtempSync(join(base,'empty-')),now:clockAt('00:05'),conversations:[conv('broco:p1:r1',{origin:'broco',callerSessionId:'thread-1',status:'returned'}),conv('direct:0',{callerSessionId:'thread-1',status:'accepted'})]}).workflows[0].currentState.code,'returned');
  assert.deepEqual(state('done',['returned'],6),{code:'done',label:'已完成',detail:'说明'});
  assert.deepEqual(state('done',['accepted'],6),{code:'done',label:'已完成',detail:'说明'});
  assert.equal(state(null,['accepted','accepted']).code,'done');
  assert.deepEqual([state(null,['accepted','unknown']).code,state(null,['stopped']).label],['idle','已记录']);
  const doneAfterError=buildWorkflows({dataRoot:dataWith({'t.json':checkpoint('thread-1',{stage:6,stageStatus:'done',summary:'已交付',updatedAt:at('02:00')})}),now:clockAt('02:05'),conversations:[conv('direct:old-err',{callerSessionId:'thread-1',status:'error',startedAt:at('01:00'),updatedAt:at('01:10')})]}).workflows[0].currentState;
  assert.deepEqual(doneAfterError,{code:'done',label:'已完成',detail:'已交付'});
});
test('standalone records without callerSessionId are grouped into projectArchives by project directory',()=>{
  const result=buildWorkflows({dataRoot:mkdtempSync(join(base,'empty-')),now:clockAt('03:00'),conversations:[
    conv('broco:p1:a',{origin:'broco',project:'D:\\UGit\\NightShift',status:'accepted',startedAt:at('01:00'),updatedAt:at('01:05')}),
    conv('broco:p1:b',{origin:'broco',project:'d:\\ugit\\nightshift',relatedId:'broco:p1:a',hasParent:true,status:'accepted',startedAt:at('01:10'),updatedAt:at('01:15')}),
    conv('direct:c',{project:'D:\\UGit\\GameX',caller:'Claude',status:'returned',startedAt:at('02:00'),updatedAt:at('02:10')})]});
  assert.equal(result.projectArchives.length,2);
  assert.equal(result.projectArchives[0].mode,'project-archive');
  assert.equal(result.projectArchives[0].title,'GameX');
  assert.equal(result.projectArchives[0].currentState.code,'replied');
  assert.equal(result.projectArchives[1].title,'NightShift');
  assert.equal(result.projectArchives[1].nodes.length,2);
  assert.equal(result.projectArchives[1].currentState.code,'done');
  assert.ok(result.projectArchives[1].edges.some(e=>e.kind==='review'&&e.from==='broco:p1:a'&&e.to==='broco:p1:b'));
});
test('review edges link a parent to its child inside the same workflow, and credentials are masked',()=>{
  const data=dataWith({'t.json':checkpoint('thread-1',{title:'发布 password=private-pass 之前的检查',summary:'Bearer top-secret-token 继续推进'})});
  const result=buildWorkflows({dataRoot:data,now:clockAt('00:10'),conversations:[
    conv('broco:p1:a',{origin:'broco',callerSessionId:'thread-1',startedAt:at('00:01'),title:'实现 api_key="private-key" 调整',preview:'sk-proj-12345678901234567890 摘要',
      replyPreview:'验证通过 password="private-reply password" 已清理'}),
    conv('broco:p1:b',{origin:'broco',worker:'deepseek',workerLabel:'DeepSeek',callerSessionId:'thread-1',startedAt:at('00:02'),relatedId:'broco:p1:a',hasParent:true,outcome:'pass',outcomeReason:'secret=private-reason 通过'}),
    conv('broco:p1:c',{origin:'broco',callerSessionId:'thread-1',startedAt:at('00:03'),relatedId:'broco:p1:outside',hasParent:true}),
    conv('broco:p1:d',{origin:'broco',callerSessionId:'thread-2',startedAt:at('00:04'),relatedId:'broco:p1:a',hasParent:true})]});
  const flow=result.workflows.find(w=>w.sessionId==='thread-1');
  assert.deepEqual(flow.edges.filter(e=>e.kind==='dispatch').map(e=>[e.from,e.to]),[['session:thread-1','broco:p1:a'],['session:thread-1','broco:p1:b'],['session:thread-1','broco:p1:c']]);
  assert.deepEqual(flow.edges.filter(e=>e.kind==='review'),[{from:'broco:p1:a',to:'broco:p1:b',kind:'review',label:'审查'}]);
  assert.deepEqual(flow.nodes.map(n=>n.hasParent),[false,true,true]);assert.equal(flow.nodes[1].outcome,'pass');assert.equal(flow.nodes[2].relatedId,'broco:p1:outside');
  assert.deepEqual(result.workflows.find(w=>w.sessionId==='thread-2').edges.map(e=>e.kind),['dispatch'],'a parent in another workflow produces no edge');
  const body=JSON.stringify(result);
  assert.ok(!body.match(/private-pass|top-secret-token|private-key|12345678901234567890|private-reason|private-reply/));
  assert.equal(flow.nodes[0].replyPreview,'验证通过 password="[已遮盖]" 已清理');
  assert.match(flow.title,/之前的检查/);assert.match(flow.nodes[0].title,/调整/);assert.match(flow.currentState.detail,/继续推进/);assert.match(flow.nodes[1].outcomeReason,/通过/);
});
