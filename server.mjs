import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { createGateStore, GateError } from './lib/gates.mjs';
import { createIntelligence, readNightshiftRuns } from './lib/intelligence.mjs';
import { snapshot } from './lib/records.mjs';
import { ACCOUNT_META, createAdapters, createQuotaService, readLocalQuotaAccounts } from './lib/quotas.mjs';
import { buildWorkflows } from './lib/workflows.mjs';
import { createControlRouter, serveWorkbench } from './lib/control/router.mjs';
import { desktopLifecycle } from './lib/desktop-lifecycle.mjs';

const root=dirname(fileURLToPath(import.meta.url));
const APP_VERSION = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
const MAX_GATE_BODY_BYTES = 4096;

function singleHeader(req, name, expected) {
  const values = req.headersDistinct[name];
  return values?.length === 1 && values[0] === expected;
}

async function gateBody(req, fields) {
  const contentType = req.headersDistinct['content-type'];
  if (contentType?.length !== 1 || !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(contentType[0])) {
    throw new GateError(415, 'invalid_content_type', '需要 application/json 请求体');
  }
  const tooLarge = () => new GateError(413, 'body_too_large', '请求体超过大小限制');
  if (Number(req.headers['content-length']) > MAX_GATE_BODY_BYTES) throw tooLarge();
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_GATE_BODY_BYTES) throw tooLarge();
    chunks.push(chunk);
  }
  let body;
  try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
  catch { throw new GateError(400, 'invalid_json', '请求体必须是有效 JSON'); }
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !fields.includes(key))) {
    throw new GateError(400, 'invalid_input', '请求体字段无效');
  }
  return body;
}

export function makeServer({ dataRoot = process.env.AGENT_DIALOGUE_DATA || join(root, 'data'), brocoHome = process.env.BROCO_HOME,
  getSnapshot, quotaService, runsDir, publicRoot = join(root, 'public'), now = Date.now, control, lifecycle } = {}) {
  const adapters = quotaService ? null : createAdapters({ dataRoot });
  const quotas = quotaService || createQuotaService({ adapters, now });
  const gates = createGateStore({ dataRoot, now });
  const controlRouter = createControlRouter({ ...control, lifecycle, dataRoot, repositoryRoot: lifecycle?.source || root, gates, quotas, quotaAdapters: adapters, now });
  const overview = createIntelligence({ now });
  let cached=null,at=0;
  const read=()=>{if(!cached||Date.now()-at>1200){cached=getSnapshot?getSnapshot():snapshot({dataRoot,brocoHome});at=Date.now();}return cached;};
  const workflows = () => buildWorkflows({ conversations: read().conversations, dataRoot, now });
  const server=createServer(async(req,res)=>{
    const json=(code,value)=>{res.writeHead(code,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(value));};
    const write = !['GET', 'HEAD'].includes(req.method);
    if (write && lifecycle && !lifecycle.begin()) return json(503, {error:'工作台正在切换版本，请稍后重试'});
    try {
      const port=server.address().port;
      const allowed=[`127.0.0.1:${port}`,`localhost:${port}`];
      res.setHeader('X-Content-Type-Options','nosniff');
      res.setHeader('Referrer-Policy','no-referrer');
      res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
      const requestPath = req.url.split('?', 1)[0];
      if (requestPath === '/api/control' || requestPath.startsWith('/api/control/')) return await controlRouter(req, res, json, port, requestPath);
      if(!allowed.includes(req.headers.host)) return json(403,{error:'只允许本机窗口访问'});
      if(req.headers.origin && !allowed.map(h=>'http://'+h).includes(req.headers.origin)) return json(403,{error:'拒绝跨站访问'});
      if(['cross-site','same-site'].includes(req.headers['sec-fetch-site'])) return json(403,{error:'拒绝跨站访问'});
      const oldWorkbench = requestPath === '/workbench' || requestPath.startsWith('/workbench/');
      const isIcon = requestPath === '/favicon.ico' || requestPath === '/icon-192.png' || requestPath === '/icon-512.png' || requestPath === '/manifest.json';
      if (oldWorkbench) {
        if (!['GET', 'HEAD'].includes(req.method)) {
          res.setHeader('Allow', 'GET, HEAD');
          return json(405, { error: '此路径仅供读取' });
        }
        const target = requestPath.slice('/workbench'.length) || '/';
        // Keep Location root-relative even when the legacy path starts with extra separators.
        if (target.startsWith('//') || target.startsWith('/\\')) return json(404, { error: '不存在此页面' });
        res.writeHead(308, { Location: target + req.url.slice(requestPath.length), 'Cache-Control': 'no-cache' });
        return res.end();
      }
      if (requestPath === '/favicon.ico' && !existsSync(join(publicRoot, 'workbench', 'favicon.ico'))) {
        if (!['GET', 'HEAD'].includes(req.method)) {
          res.setHeader('Allow', 'GET, HEAD');
          return json(405, { error: '此路径仅供读取' });
        }
        res.writeHead(204, { 'Cache-Control': 'public, max-age=86400' });
        return res.end();
      }
      if (requestPath === '/' || requestPath === '/index.html' || requestPath === '/appearance-boot.js' || requestPath.startsWith('/assets/') || isIcon) {
        return await serveWorkbench(req, res, json, publicRoot, requestPath === '/index.html' ? '/' : requestPath);
      }
      if (req.method !== 'GET') {
        const route = /^\/api\/model-gates\/([a-z-]+)(\/temp-allow)?$/.exec(req.url);
        if (!route || req.method !== (route[2] ? 'POST' : 'PUT')) return json(405, { error: '本窗口只用于读取对话' });
        const host = `127.0.0.1:${port}`;
        if (req.socket.remoteAddress !== '127.0.0.1' || !singleHeader(req, 'host', host)
          || !singleHeader(req, 'origin', `http://${host}`) || !singleHeader(req, 'sec-fetch-site', 'same-origin')) {
          return json(403, { error: '门禁写入仅接受本机同源请求' });
        }
        const [, channel, temporary] = route;
        if (temporary) {
          const body = await gateBody(req, ['scope', 'project', 'task', 'ttlSeconds', 'expectedRevision']);
          return json(201, gates.issueOverride(channel, body));
        }
        return json(200, gates.setChannel(channel, await gateBody(req, ['enabled', 'expectedRevision'])));
      }
      const url=new URL(req.url,'http://'+req.headers.host),path=url.pathname;
      if(path==='/api/health') return json(200,{app:'agent-dialogue',version:APP_VERSION,...lifecycle?.identity});
      if (path === '/api/quotas') {
        const ids = url.searchParams.getAll('id');
        if (ids.length > 1 || (ids.length && !ACCOUNT_META.some(meta => meta.id === ids[0]))) {
          return json(400, { error: '无效的额度账号' });
        }
        const options = { force: url.searchParams.get('refresh') === '1' };
        if (ids.length) options.id = ids[0];
        return json(200, await quotas.get(options));
      }
      if(path==='/api/workflows') return json(200,workflows());
      if (path === '/api/model-gates') return json(200, gates.getState());
      if (path === '/api/overview') {
        const [runs, localAccounts] = await Promise.all([readNightshiftRuns(runsDir), adapters ? readLocalQuotaAccounts(adapters, now) : []]);
        const localIds = new Set(localAccounts.map(account => account.id));
        const cachedAccounts = quotas.peek?.()?.accounts ?? [];
        return json(200, overview({ workflowSnapshot: workflows(), runs,
          quotas: { accounts: [...cachedAccounts.filter(account => !localIds.has(account.id)), ...localAccounts] } }));
      }
      if(path==='/api/conversations') {
        const state=read();return json(200,{...state,conversations:state.conversations.map(({messages,model,sessionId,sourceLabel,warning,relatedTitle,...item})=>item)});
      }
      if(path.startsWith('/api/conversations/')) {
        let id;try{id=decodeURIComponent(path.slice('/api/conversations/'.length));}catch{return json(400,{error:'无效会话标识'});}
        const item=read().conversations.find(c=>c.id===id);return json(item?200:404,item||{error:'对话不存在或已不可读取'});
      }
      return json(404, { error: '不存在此页面' });
    } catch(error) {
      if (res.headersSent || res.destroyed) return res.destroy();
      if (error instanceof GateError) {
        if (error.statusCode === 413) {
          res.setHeader('Connection', 'close');
          req.resume();
        }
        return json(error.statusCode, { code: error.code, error: error.message });
      }
      json(500,{error:'读取对话失败，请稍后重试'});
    } finally {
      if (write) lifecycle?.end();
    }
  });
  return server;
}
if(process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  const port=Number(process.env.AGENT_DIALOGUE_PORT||4520);
  if(!Number.isInteger(port)||port<1||port>65535)throw new Error('Invalid port');
  const lifecycle=desktopLifecycle();
  const server=makeServer({lifecycle});
  server.on('error',error=>{console.error(`协作对话启动失败：${error.message}`);process.exitCode=1;});
  server.listen(port,'127.0.0.1',()=>{
    lifecycle?.connect(server);
    console.log(`协作对话：http://127.0.0.1:${port}`);
  });
}
