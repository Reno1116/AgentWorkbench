import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, basename } from 'node:path';
import { execFileSync } from 'node:child_process';

export const names = {codex:'Codex',deepseek:'DeepSeek','claude-gala':'Claude · 公司','claude-me':'Claude · 个人','codex-me':'Codex · 个人（直接讨论）','codex-gala':'Codex · 公司（直接讨论）',claude:'Claude · broco（账号未标识）'};
const labels = {running:'执行中',queued:'排队中',returned:'回复已返回，待验收',accepted:'已验收',error:'异常',stopped:'已停止',unknown:'结果未知'};
const iso = value => value == null ? null : new Date(value).toISOString();
const readJson = file => JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''));
export function redact(value) {
  if (typeof value === 'string') return value
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi,'Bearer [已遮盖]')
    .replace(/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/g,'[已遮盖]')
    .replace(/(["']?(?:api[_-]?key|access[_-]?token|auth[_-]?token|password|secret)["']?\s*[:=]\s*)(["'])([^\r\n]*?)\2/gi,'$1$2[已遮盖]$2')
    .replace(/(\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|password|secret)\s*[:=]\s*)(?!["'])([^\s,;}]+)/gi,'$1[已遮盖]');
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,redact(v)]));
  return value;
}
function database(file, fn) {
  const db = new DatabaseSync(file,{readOnly:true});
  try { db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=800'); return fn(db); }
  finally { db.close(); }
}
export function brocoStatus(row, turn) {
  if (row.flag === 'error' || turn?.status === 'error') return 'error';
  if (row.flag === 'stopped' || turn?.status === 'stopped') return 'stopped';
  if (turn?.status === 'running' || row.status === 'running' || row.stage === 'working') return 'running';
  if (turn?.status === 'queued' || row.status === 'queued' || row.stage === 'queued') return 'queued';
  if (row.outcome === 'pass') return 'accepted';
  if (row.outcome === 'fail') return 'error';
  if (row.outcome === 'blocked') return 'unknown';
  if (row.status === 'idle' && ['review','done'].includes(row.stage) && turn?.finished != null) return 'returned';
  return 'unknown';
}
export function cleanSnippet(text, maxLen = 140) {
  if (typeof text !== 'string' || maxLen <= 0) return '';
  const snippet = text
    .replace(/\*\*|`/g, '')
    .trimStart()
    .replace(/^(?:#+[ \t]+)?以下决策已确认(?:[，,][^\r\n：。:]*)?[：。:]\s*/, '')
    .replace(/^#+[ \t]+目标(?:与验收标准)?[ \t]*(?:\r?\n|$)/, '')
    .replace(/^[ \t]*(?:(?:#+|[-*])[ \t]+)+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (snippet.length <= maxLen) return snippet;
  return snippet.slice(0, maxLen - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd() + '…';
}
function finalize(conversation) {
  conversation.statusLabel = labels[conversation.status] ?? labels.unknown;
  conversation.workerLabel = names[conversation.worker] ?? conversation.worker;
  conversation.rounds = Math.max(0,...conversation.messages.map(m=>m.round));
  conversation.messageCount = conversation.messages.length;
  const request = conversation.messages.find(m=>m.kind === 'request');
  const reply = conversation.messages.findLast(m=>m.kind === 'reply');
  conversation.preview = cleanSnippet(request?.text ?? conversation.messages[0]?.text ?? '', 140);
  conversation.replyPreview = cleanSnippet(redact(reply?.text ?? ''), 140);
  conversation.searchText = [conversation.title,conversation.project,...conversation.messages.map(m=>m.text)].join('\n');
  return conversation;
}
function callerMetadata(dataRoot) {
  const map = new Map();
  const folder = join(dataRoot,'callers');
  if (!existsSync(folder)) return map;
  for (const file of readdirSync(folder).filter(n=>n.endsWith('.json'))) {
    try {
      const row = readJson(join(folder,file));
      if (row.schema === 1 && row.name && row.cwd && row.turn) map.set(`${row.cwd.toLowerCase()}|${row.name}|${row.turn}`,row);
    } catch { /* Optional identity hints never determine task success. */ }
  }
  return map;
}
export function readBroco(brocoHome,dataRoot) {
  const conversations = [], errors = [], identities = callerMetadata(dataRoot);
  const registry = join(brocoHome,'registry-v2.sqlite');
  if (!existsSync(registry)) return {conversations,source:{id:'broco',name:'broco 对话',status:'error',detail:'未找到 broco 的本机记录'}};
  try {
    const projects = database(registry,db=>db.prepare('SELECT id,name,repoPath FROM projects').all());
    for (const project of projects) {
      try {
        database(join(brocoHome,'projects',project.id,'tickets.sqlite'),db=>{
          // Older or lighter broco schemas may lack these columns; only select what exists.
          const has = (table,column)=>db.prepare(`PRAGMA table_info(${table})`).all().some(info=>info.name===column);
          const optional = [
            has('tickets','outcome') ? 't.outcome AS ticketOutcome' : 'NULL AS ticketOutcome',
            has('tickets','outcome_reason') ? 't.outcome_reason AS ticketOutcomeReason' : 'NULL AS ticketOutcomeReason',
            has('collaboration','parent_turn') ? 'm.parent_turn AS parentTurn' : 'NULL AS parentTurn',
            has('tasks','outcome_reason') ? '(SELECT outcome_reason FROM tasks WHERE cid=c.id ORDER BY number DESC LIMIT 1) AS taskOutcomeReason' : 'NULL AS taskOutcomeReason'
          ].join(',');
          const rows = db.prepare(`SELECT c.*,t.title,t.stage,t.flag,t.created,t.updated,t.started,
            m.parent,p.name AS parentName,${optional},
            (SELECT outcome FROM tasks WHERE cid=c.id ORDER BY number DESC LIMIT 1) AS outcome
            FROM conversations c JOIN tickets t ON t.cid=c.id
            LEFT JOIN collaboration m ON m.cid=c.id LEFT JOIN conversations p ON p.id=m.parent`).all();
          const allMessages = db.prepare('SELECT id,cid,turn,number,kind,content,error FROM messages ORDER BY id').all();
          const allTurns = db.prepare('SELECT cid,turn,status,started,finished,error FROM turns').all();
          for (const row of rows) {
            const worker = row.provider === 'custom:deepseek' ? 'deepseek'
              : row.provider === 'codex' && typeof row.model === 'string' && row.model.startsWith('ccs-gala/') ? 'codex-gala'
              : row.provider;
            const turns = new Map(allTurns.filter(t=>t.cid===row.id).map(t=>[t.turn,t]));
            const latest = turns.get(row.turn);
            const id = `broco:${project.id}:${row.id}`;
            const identityFor = round => identities.get(`${row.cwd.toLowerCase()}|${row.name}|${round}`);
            const caller = identityFor(row.turn)?.caller ?? '调用方未记录';
            const sessionOf = round => { const value = identityFor(round)?.callerSessionId; return typeof value === 'string' && value.trim() ? value : null; };
            let callerSessionId = sessionOf(row.turn);
            for (let round = 1; callerSessionId === null && round <= row.turn; round++) callerSessionId = sessionOf(round);
            const messages = [];
            for (const m of allMessages.filter(m=>m.cid===row.id)) {
              let kind;
              if (['prompt','next','steer','interjection'].includes(m.kind)) kind='request';
              else if (m.kind === 'reply') kind='reply';
              else if (m.kind === 'assistant') kind='progress';
              else if (m.kind === 'pending') kind='pending';
              else continue;
              const sourceCaller = identityFor(m.turn)?.caller ?? '调用方未记录';
              const response = ['reply','progress'].includes(kind);
              const t = turns.get(m.turn);
              messages.push({id:`${id}:${m.id}`,round:m.turn,kind,from:response ? names[worker] ?? worker : sourceCaller,
                to:response ? sourceCaller : names[worker] ?? worker,text:m.content,
                at:kind==='reply' ? iso(t?.finished) : kind==='request' ? iso(t?.started) : null,
                timeLabel:kind==='reply'?'轮次结束':kind==='request'?'轮次开始':'未记录逐条时间'});
              if (m.error) messages.push({id:`${id}:${m.id}:error`,round:m.turn,kind:'error',from:'记录提示',to:'',text:m.error,at:null,timeLabel:'发送异常'});
            }
            if (latest?.error) messages.push({id:`${id}:turn-error:${row.turn}`,round:row.turn,kind:'error',from:'记录提示',to:'',text:latest.error,at:iso(latest.finished),timeLabel:'轮次结束'});
            const title = !row.title?.trim() || /^(?:#|以下决策已确认)/.test(row.title)
              ? cleanSnippet(row.title, 56) || cleanSnippet(row.name, 56)
              : row.title;
            conversations.push(finalize({id,title,project:project.repoPath,worker,caller,
              status:brocoStatus(row,latest),startedAt:iso(row.created),updatedAt:iso(row.updated),model:row.model,sessionId:row.native_id,
              origin:'broco',sourceLabel:'broco 已保存的交接原文',relatedId:row.parent?`broco:${project.id}:${row.parent}`:null,
              relatedTitle:row.parentName??null,messages,
              callerSessionId,brocoStage:row.stage??null,outcome:row.outcome??row.ticketOutcome??null,
              outcomeReason:row.taskOutcomeReason??row.ticketOutcomeReason??null,hasParent:Boolean(row.parent),parentTurn:row.parentTurn??null,
              warning:caller==='调用方未记录'?'这份记录未保存发起模型的身份。消息正文为实际保存的交接内容。':null}));
          }
        });
      } catch(error) { errors.push(`${project.name}：${error.message}`); }
    }
    return {conversations,source:{id:'broco',name:'broco 对话',status:errors.length?'error':'ok',detail:errors.length?errors.join('；'):`已读取 ${conversations.length} 段真实对话`}};
  } catch(error) { return {conversations,source:{id:'broco',name:'broco 对话',status:'error',detail:`读取失败：${error.message}`}}; }
}
const processCache = new Map();
function processMatches(pid,startedAt) {
  if(!Number.isInteger(pid)||pid<=0)return null;
  try{process.kill(pid,0);}catch(error){return error.code==='ESRCH'?false:null;}
  if(process.platform!=='win32'||!startedAt)return true;
  const key=`${pid}|${startedAt}`,cached=processCache.get(key);
  if(cached && Date.now()-cached.at<2000)return cached.value;
  let value=null;
  try {
    const actual=execFileSync(join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe'),
      ['-NoProfile','-NonInteractive','-Command',`try { (Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o') } catch { exit 3 }`],
      {encoding:'utf8',windowsHide:true,timeout:1500,stdio:['ignore','pipe','ignore']}).trim();
    value=Math.abs(Date.parse(actual)-Date.parse(startedAt))<1000;
  } catch(error) {if(error.status===3)value=false;}
  processCache.set(key,{at:Date.now(),value});return value;
}
export function directStatus(record, isAlive = processMatches) {
  if (record.status === 'running') return typeof record.pid === 'number' && isAlive(record.pid,record.processStartedAt)===true ? 'running' : 'unknown';
  if (record.status === 'returned' && (typeof record.reply!=='string'||!record.reply.trim())) return 'unknown';
  return {returned:'returned',error:'error',interrupted:'unknown'}[record.status] ?? 'unknown';
}
export function groupCalls(records) {
  // Only join records with evidence of the same account, project and native session.
  const groups = new Map();
  for (const record of records) {
    const session = record.sessionId || record.resume;
    const key = session ? `${record.worker}|${record.project.toLowerCase()}|${session}` : `${record.worker}|call:${record.id}`;
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key).push(record);
  }
  return [...groups.values()].map(group=>group.sort((a,b)=>a.startedAt.localeCompare(b.startedAt)));
}
export function readDirect(dataRoot,options={}) {
  let installation={workers:{}};
  const records=[], errors=[];
  if (existsSync(join(dataRoot,'integrations.json'))) {
    try { installation=readJson(join(dataRoot,'integrations.json')); } catch { errors.push('接入状态文件损坏'); }
  }
  const folder=join(dataRoot,'calls');
  if (existsSync(folder)) {
    for (const file of readdirSync(folder).filter(f=>f.endsWith('.json'))) {
      try {
        const r=readJson(join(folder,file));
        if (r.schema!==1 || !['claude-gala','claude-me','codex-me','codex-gala'].includes(r.worker) || !r.id || typeof r.project!=='string' || typeof r.prompt!=='string' || !Number.isFinite(Date.parse(r.startedAt))) throw new Error('不支持的记录格式');
        records.push(r);
      } catch(error) { errors.push(`${file}：${error.message}`); }
    }
  }
  const conversations = groupCalls(records).map(group=>{
    const first=group[0],last=group.at(-1),id=`direct:${first.id}`;
    const messages=[];
    group.forEach((record,index)=>{
      const round=index+1,caller=record.caller||'调用方未记录',worker=names[record.worker];
      messages.push({id:record.id+':request',round,kind:'request',from:caller,to:worker,text:record.prompt,at:record.startedAt,timeLabel:'实际发送时间'});
      if(record.reply) messages.push({id:record.id+':reply',round,kind:'reply',from:worker,to:caller,text:record.reply,at:record.finishedAt,timeLabel:'实际返回时间'});
      if(record.error) messages.push({id:record.id+':error',round,kind:'error',from:'记录提示',to:'',text:record.error,at:record.finishedAt,timeLabel:'记录结束时间'});
    });
    const state=directStatus(last,options.isAlive);
    const title = cleanSnippet(first.prompt, 56);
    return finalize({id,title:title||'直接调用',project:first.project,worker:last.worker,caller:last.caller||'调用方未记录',
      status:state,startedAt:first.startedAt,updatedAt:last.updatedAt||last.finishedAt||last.startedAt,model:last.model||'入口默认模型',sessionId:last.sessionId||last.resume,
      origin:first.origin||'wrapper',sourceLabel:first.origin==='historical'?'从已保存的 Claude 会话恢复':'调用入口保存的交接原文',relatedId:null,relatedTitle:null,messages,
      callerSessionId:last.callerSessionId||first.callerSessionId||null,
      warning:state==='unknown'?(last.status==='running'||last.status==='interrupted'?'记录已中断，无法据此判断远端是否仍在执行。':'调用结果未确认，尚未保存有效回复或退出状态。'):last.worker==='claude-me'?'个人 Claude 的远端执行过程尚未逐步接入；这里显示实际派单及返回。':null});
  });
  const sources=['claude-gala','claude-me','codex-me','codex-gala'].map(worker=>{
    // codex-me 与 codex-gala 自带记录点，无需安装器接入。
    const count=records.filter(r=>r.worker===worker).length,installed=installation.workers?.[worker]===true||worker==='codex-me'||worker==='codex-gala';
    return {id:worker,name:names[worker],status:errors.length?'error':count?'ok':installed?'waiting':'not-installed',
      detail:errors.length?errors.join('；'):count?`${count} 次调用已保存${installed?'，后续自动记录':''}`:installed?'已接入，等待下一次调用':'尚未接入直接调用记录'};
  });
  return {conversations,sources};
}
export function snapshot({brocoHome=join(homedir(),'.broco'),dataRoot,isAlive}={}) {
  const broco=readBroco(brocoHome,dataRoot),direct=readDirect(dataRoot,{isAlive});
  return redact({app:'agent-dialogue',updatedAt:new Date().toISOString(),sources:[broco.source,...direct.sources],
    conversations:[...broco.conversations,...direct.conversations].sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt))});
}
