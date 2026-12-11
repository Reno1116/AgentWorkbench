import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

export const QUOTA_INTERVAL_MS = 60_000;
export const ACCOUNT_META = [
  {id:'codex',label:'Codex·个人',source:'本机 Codex 订阅状态',kind:'subscription',fiveHourUnlimited:true},
  {id:'claude-gala',label:'Claude·公司（通用）',source:'公司预算查询',kind:'budget',budgetName:'通用额度',defaultLimit:300,reserveFloor:50,note:'公司通用自定义额度，按公司计费规则计算；此额度可能由多个模型共用，保留 50 作为保守底线。'},
  {id:'codex-gala',label:'Codex·公司（专享）',source:'公司专享额度快照',kind:'budget',budgetName:'专享额度',defaultLimit:500,note:'公司专享额度（仅 GPT / DeepSeek 优先扣除，500 为 100%）。当前通过本机只读快照读取；若公司后续开放 API Key 查专享额度可切换为自动查询。'},
  {id:'claude-me',label:'Claude·个人',source:'个人 Claude 订阅导出',kind:'subscription',note:'个人订阅，与公司预算分开计费。'},
  {id:'deepseek',label:'DeepSeek',source:'DeepSeek 官方余额查询',kind:'balance',balanceReference:{currency:'CNY',amount:100}}
];
const MESSAGES = {
  timeout:'查询超时，稍后会自动重试。',network:'暂时连不上额度来源，稍后会自动重试。',
  auth:'查询凭据失效，需要重新登录或配置。',format:'额度来源返回了无法识别的内容。',
  missing:'尚未接入额度查询。',unknown:'查询没有成功，稍后会自动重试。'
};
export class QuotaError extends Error {
  constructor(code,accountKey=null) { super(MESSAGES[code] || MESSAGES.unknown); this.code=code; this.accountKey=accountKey; }
}
const fingerprint=value=>createHash('sha256').update(value).digest('hex');
const number=value=>typeof value==='number'&&Number.isFinite(value)?value:null;
export function decimal(value) {
  if(typeof value==='number')return Number.isFinite(value)?String(value):null;
  return typeof value==='string'&&/^-?\d+(\.\d+)?$/.test(value)&&value.length<=40&&Number.isFinite(Number(value))?value:null;
}
function iso(value) {
  if(typeof value!=='string'||!value.trim())return null;
  const n=Date.parse(value); return Number.isFinite(n)?new Date(n).toISOString():null;
}
function labelFor(minutes) {
  if(minutes===300)return '5 小时';if(minutes===10080)return '每周';if(minutes===1440)return '每日';
  return minutes%1440===0?`${minutes/1440} 天`:minutes%60===0?`${minutes/60} 小时`:`${minutes} 分钟`;
}
function normalizeWindows(windows) {
  return (Array.isArray(windows)?windows:[]).slice(0,10).flatMap((w,i)=>{
    if(!w||typeof w!=='object')return [];
    const minutes=number(w.minutes),used=number(w.usedPercent);
    if(minutes===null||minutes<=0)return [];
    const valid=used!==null&&used>=0&&used<=100;
    return [{id:String(i),minutes,label:labelFor(minutes),usedPercent:valid?used:null,
      remainingPercent:valid?100-used:null,resetsAt:iso(w.resetsAt)}];
  }).sort((a,b)=>a.minutes-b.minutes);
}
export function normalizeCodex(roster) {
  const quota=roster?.workers?.find(w=>w.id==='codex')?.quota;
  if(quota?.source!=='native')throw new QuotaError('missing');
  const windows=normalizeWindows(quota.windows);
  if(!windows.length)throw new QuotaError('format');
  return {windows,updatedAt:iso(quota.at),reached:typeof quota.reached==='boolean'?quota.reached:null};
}
export function normalizeDeepSeek(raw) {
  if(!Array.isArray(raw?.balance_infos))throw new QuotaError('format');
  const balances=raw.balance_infos.slice(0,8).flatMap(b=>{
    if(!['CNY','USD'].includes(b?.currency))return [];
    return [{currency:b.currency,total:decimal(b.total_balance),granted:decimal(b.granted_balance),toppedUp:decimal(b.topped_up_balance)}];
  });
  if(!balances.length)throw new QuotaError('format');
  return {balances,available:typeof raw.is_available==='boolean'?raw.is_available:null};
}
export function normalizeCompany(raw) {
  // The top-level spend uses a different accounting window. Never subtract it from max_budget.
  const budgets=(Array.isArray(raw?.info?.budgets)?raw.info.budgets:[]).slice(0,8).flatMap((b,i)=>{
    if(!b||typeof b!=='object')return [];
    const names={hour:'小时',day:'天',week:'周',month:'月',year:'年'};
    const interval=number(b.interval),period=Object.hasOwn(names,b.period)?b.period:null;
    return [{id:String(i),label:period?`每${interval&&interval!==1?interval:''}${names[period]}`:'预算周期未提供',
      period,interval,limit:decimal(b.limit),remaining:decimal(b.remaining),spent:decimal(b.spent),reserved:decimal(b.reserved),
      unit:'公司额度',resetsAt:iso(b.reset_at)}];
  });
  if(!budgets.length)throw new QuotaError('format');
  return {budgets};
}
export function normalizeCompanyExclusive(raw) {
  if(!raw||typeof raw!=='object'||raw.schema!=='agent-dialogue.company-exclusive-quota.v1')throw new QuotaError('format');
  const remaining=decimal(raw.remaining);
  if(remaining===null)throw new QuotaError('format');
  const limit=decimal(raw.limit)||'500';
  return {
    budgets:[{id:'0',label:'每周',period:'week',interval:1,limit,remaining,spent:decimal(raw.spent),reserved:decimal(raw.reserved),unit:'公司专享额度',resetsAt:iso(raw.resetsAt)}],
    updatedAt:iso(raw.updatedAt)
  };
}
export function normalizePersonal(raw) {
  if(raw?.schema!=='agent-dialogue.personal-quota.v1')throw new QuotaError('format');
  const windows=normalizeWindows(raw.windows);
  if(!windows.length)throw new QuotaError('format');
  // Accept only the documented numeric fields, never account/profile/transcript metadata.
  return {windows,updatedAt:iso(raw.updatedAt),missing:['额外充值余额未提供；不影响订阅限额显示。']};
}

export async function fetchJson(url,{fetchImpl=fetch,headers={},timeoutMs=8000}={}) {
  try {
    const response=await fetchImpl(url,{headers,redirect:'manual',signal:AbortSignal.timeout(timeoutMs)});
    if(!response.ok){await response.body?.cancel();throw new QuotaError([401,403].includes(response.status)?'auth':'network');}
    const chunks=[];let bytes=0;
    for await(const chunk of response.body){bytes+=chunk.length;if(bytes>256*1024)throw new QuotaError('format');chunks.push(chunk);}
    try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw new QuotaError('format');}
  } catch(error) {
    if(error instanceof QuotaError)throw error;
    throw new QuotaError(['TimeoutError','AbortError'].includes(error?.name)?'timeout':'network');
  }
}
async function limitedFile(path,read=readFile) {
  try {const value=await read(path,'utf8');if(value.length>256*1024)throw new QuotaError('format');return value;}
  catch(error){if(error instanceof QuotaError)throw error;throw new QuotaError(error.code==='ENOENT'?'missing':'auth');}
}
export function createAdapters({dataRoot,home=homedir(),fetchImpl=fetch,read=readFile}={}) {
  const query=(url,headers)=>fetchJson(url,{fetchImpl,headers});
  return {
    codex:async()=>normalizeCodex(await query('http://127.0.0.1:4517/api/roster/global')),
    deepseek:async()=>{
      const credentials=await limitedFile(join(home,'.dsh','.credentials.yaml'),read);
      const key=credentials.match(/^\s+DEEPSEEK_API_KEY:\s*['"]?([^'"\s]+)/m)?.[1];
      if(!key)throw new QuotaError('missing');
      const accountKey=fingerprint(key);
      try {return {...normalizeDeepSeek(await query('https://api.deepseek.com/user/balance',{Authorization:`Bearer ${key}`})),accountKey};}
      catch(error){throw new QuotaError(error.code||'unknown',accountKey);}
    },
    'claude-gala':async()=>{
      let config;try{config=JSON.parse(await limitedFile(join(home,'.claude','settings.json'),read));}
      catch(error){throw new QuotaError(error.code||'format');}
      const base=config?.env?.ANTHROPIC_BASE_URL,key=config?.env?.ANTHROPIC_AUTH_TOKEN||config?.env?.ANTHROPIC_API_KEY;
      if(typeof base!=='string'||typeof key!=='string'||!key)throw new QuotaError('missing');
      // Bind to the verified company origin. A changed CLI provider must not receive this request.
      if(!['http://litellm.wckj.com:4000','http://litellm.wckj.com:4000/'].includes(base))throw new QuotaError('missing');
      const accountKey=fingerprint(base.replace(/\/$/,'')+'\n'+key);
      try{return {...normalizeCompany(await query(new URL('/key/info',base),{Authorization:`Bearer ${key}`})),accountKey};}
      catch(error){throw new QuotaError(error.code||'unknown',accountKey);}
    },
    'codex-gala':async()=>{
      let raw;try{raw=JSON.parse(await limitedFile(join(dataRoot,'company-exclusive-quota.json'),read));}
      catch(error){throw new QuotaError(error.code||'format');}
      return normalizeCompanyExclusive(raw);
    },
    'claude-me':async()=>{
      let raw;try{raw=JSON.parse(await limitedFile(join(dataRoot,'personal-quota.json'),read));}
      catch(error){throw new QuotaError(error.code||'format');}
      return normalizePersonal(raw);
    }
  };
}
const missing = {
  codex:['本机未返回订阅额度，需要检查 Codex 登录状态。'],
  'claude-gala':['当前公司预算查询未配置，需要检查本机公司 API 配置。'],
  'codex-gala':['尚未写入本机专享额度快照（data/company-exclusive-quota.json）。','现有公司 /key/info 接口目前只返回通用额度（300），尚未返回专享额度（500）。'],
  'claude-me':['Linux 主机尚未导出个人订阅用量。','现有 claude-me 通道只接受模型任务。','需要在 Linux 端接入只读额度导出。'],
  deepseek:['本机尚未配置 DeepSeek 官方余额查询。']
};
function stateAt(value, timestamp) {
  const age = timestamp - Date.parse(value.updatedAt);
  const stale = !Number.isFinite(age) || age > value.maxAgeSeconds * 1000 || age < -60000;
  return { ...value, status: value.status === 'ready' && stale ? 'stale' : value.status };
}

// The overview may use these two disk snapshots before the regular quota service has refreshed.
export async function readLocalQuotaAccounts(adapters, now = Date.now) {
  const sources = ACCOUNT_META.filter(meta => meta.id === 'codex-gala' || meta.id === 'claude-me');
  return Promise.all(sources.map(async meta => {
    try {
      const result = await adapters[meta.id]();
      return stateAt({ ...meta, ...result, status: 'ready', maxAgeSeconds: 600 }, now());
    } catch {
      return { ...meta, status: 'unconfigured' };
    }
  }));
}

export function createQuotaService({adapters,now=()=>Date.now(),intervalMs=QUOTA_INTERVAL_MS,minRefreshMs=10000}={}) {
  const states=new Map(ACCOUNT_META.map(m=>[m.id,{...m,status:'loading',updatedAt:null,maxAgeSeconds:600}]));
  const identities=new Map();let pending=null,lastStarted=-Infinity;
  function snapshot() {
    const timestamp=now();
    return {updatedAt:new Date(timestamp).toISOString(),intervalSeconds:intervalMs/1000,
      accounts:ACCOUNT_META.map(m=>stateAt(states.get(m.id),timestamp))};
  }
  async function refresh() {
    await Promise.all(ACCOUNT_META.map(async meta=>{
      const old=states.get(meta.id);
      try {
        const result=await adapters[meta.id]();const {accountKey,...safe}=result;
        if(accountKey)identities.set(meta.id,accountKey);
        states.set(meta.id,{...meta,...safe,status:'ready',updatedAt:Object.hasOwn(safe,'updatedAt')?safe.updatedAt:new Date(now()).toISOString(),maxAgeSeconds:600});
      }catch(error){
        const code=Object.hasOwn(MESSAGES,error.code)?error.code:'unknown';
        const changed=error.accountKey&&identities.get(meta.id)&&error.accountKey!==identities.get(meta.id);
        // Missing config / changed account cannot inherit numbers from the previous account.
        const keep=code!=='missing'&&!changed;
        states.set(meta.id,{...(keep?old:meta),status:code==='missing'?'unconfigured':'error',
          updatedAt:keep?old.updatedAt:null,maxAgeSeconds:600,errorCode:code,message:MESSAGES[code],
          missing:code==='missing'?missing[meta.id]:[]});
        if(!keep)identities.delete(meta.id);
      }
    }));
  }
  return {
    peek: snapshot,
    async get({force=false}={}) {
      if(pending){await pending;return snapshot();}
      if(now()-lastStarted>=(force?minRefreshMs:intervalMs)) {
        lastStarted=now();pending=refresh();
        try{await pending;}finally{pending=null;}
      }
      return snapshot();
    }
  };
}
