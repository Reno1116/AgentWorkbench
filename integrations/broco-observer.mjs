// Loaded only by the broco CLI. No models, network, task mutation, or prompt capture.
import { writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';

const command=process.argv.slice(2).find(a=>['say','review','retry','map'].includes(a));
if(command && process.argv.includes('--json')) {
  let captured='',over=false;
  const original=process.stdout.write;
  process.stdout.write=function(chunk,...args){
    try {if(!over){captured+=Buffer.isBuffer(chunk)?chunk.toString('utf8'):String(chunk);if(captured.length>2*1024*1024){over=true;captured='';}}}catch{}
    return original.call(this,chunk,...args);
  };
  process.on('exit',code=>{
    if(code!==0 || over)return;
    try {
      const root=process.env.AGENT_DIALOGUE_DATA||join(dirname(fileURLToPath(import.meta.url)),'..','data');
      const value=JSON.parse(captured.trim());
      const entries=Array.isArray(value)?value:[value];
      const explicit=['Codex','Claude','DeepSeek','Antigravity','用户'].includes(process.env.AGENT_DIALOGUE_CALLER)?process.env.AGENT_DIALOGUE_CALLER:null;
      // Flags may be inherited by nested processes; with more than one, do not guess the sender.
      const marks=[process.env.CLAUDECODE==='1'&&'Claude',process.env.CODEX_THREAD_ID&&'Codex',process.env.ANTIGRAVITY_CONVERSATION_ID&&'Antigravity'].filter(Boolean);
      const caller=explicit || (marks.length===1?marks[0]:'调用方未记录');
      const callerSessionId=explicit?(process.env.AGENT_DIALOGUE_CALLER_SESSION||null):caller==='Codex'?(process.env.CODEX_THREAD_ID||null):caller==='Antigravity'?(process.env.ANTIGRAVITY_CONVERSATION_ID||null):caller==='Claude'?(process.env.CLAUDE_SESSION_ID||process.env.CLAUDE_CODE_SESSION_ID||null):null;
      for(const entry of entries) {
        const name=entry.name||entry.id,turn=entry.turn,cwd=entry.cwd;
        if(typeof name!=='string'||!Number.isInteger(turn)||typeof cwd!=='string')continue;
        const record={schema:1,name,turn,cwd,caller,callerSessionId,recordedAt:new Date().toISOString()};
        const dir=join(root,'callers');mkdirSync(dir,{recursive:true});
        const key=createHash('sha256').update(`${cwd.toLowerCase()}|${name}|${turn}`).digest('hex');
        const temp=join(dir,key+'.'+randomUUID()+'.tmp');
        writeFileSync(temp,JSON.stringify(record),'utf8');renameSync(temp,join(dir,key+'.json'));
      }
    }catch{/* Observation must never affect broco. */}
  });
}
