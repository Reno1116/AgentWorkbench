import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { lstat, open } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { ACCOUNT_META, fetchJson, normalizeCodex, readLocalQuotaAccounts } from '../quotas.mjs';
import { probeBroco } from './adapters/broco.mjs';
import { createCustomMembers } from './custom-members.mjs';
import { createRegistry } from './adapters/index.mjs';
import { pickFolder } from './folder-picker.mjs';
import { fetchGalaxQuota, mediaMime, parseVideoRange, redactGalax, resolveArtifact, resolveGalaxJob } from './galax-core.mjs';
import { createGalaxCapabilities } from './galaxCapabilities.mjs';
import { createModelCatalog } from './models/catalog.mjs';
import { MEMBER_TEMPLATES } from './member-templates.mjs';
import { createProviders, echoesProviderKey, PROVIDER_SPECS, testProviderDraft } from './providers.mjs';
import { controlEvent, createRoomService } from './rooms.mjs';
import { ControlError, jsonBody, memberIdPattern, modelPattern, projectPath, providerBaseUrl, requireControlToken, requireLocalOrigin, requireMutation, roomIdPattern, safePath } from './security.mjs';
import { snapshot } from '../records.mjs';
import { createFileRoutes } from './file-routes.mjs';
import { applyProfile } from './profiles.mjs';
import { createControlStore } from './store.mjs';

import { listTemplates, roomDefaults } from './templates.mjs';

const roomOptions = ['roster', 'allowMemberWrite', 'approvalTier', ...Object.keys(roomDefaults)];
const QUOTA_IDS = ['codex', 'claude-me', 'claude-gala', 'codex-gala'];
const settingsPath = '/api/control/settings';

const membersPath = '/api/control/members';
const memberPath = /^\/api\/control\/members\/([^/]+)(\/key)?$/;
const builtinFields = ['enabled', 'model', 'effort', 'apiKey'];
const customFields = ['label', 'baseUrl', 'authMode', 'apiKey', 'apiKeyEnv', 'model', 'effort', 'enabled'];
const invalidField = () => new ControlError(400, 'INVALID_FIELD', '渠道字段无效');
const forbiddenField = () => new ControlError(400, 'FIELD_NOT_ALLOWED', '该成员不支持此字段或操作');
const keyRequired = () => new ControlError(400, 'KEY_REQUIRED', '请提供 API Key');
function channelUrl(value) {
  try { return providerBaseUrl(value, 'public'); }
  catch { throw new ControlError(422, 'BASEURL_REJECTED', '接口地址无效'); }
}
function validateChannelFields(body, allowEmptyModel = false) {
  if (body.protocol !== undefined && !['openai', 'anthropic'].includes(body.protocol)
    || body.authMode !== undefined && !['stored', 'env'].includes(body.authMode)
    || body.enabled !== undefined && typeof body.enabled !== 'boolean'
    || body.model !== undefined && !(typeof body.model === 'string' && (modelPattern.test(body.model) || (allowEmptyModel && body.model === '')))
    || body.effort !== undefined && typeof body.effort !== 'string'
    || body.memberId !== undefined && !(typeof body.memberId === 'string' && memberIdPattern.test(body.memberId))
    || body.apiKey !== undefined && !(typeof body.apiKey === 'string' && body.apiKey.length <= 512 && !/\p{Cc}/u.test(body.apiKey))
    || body.apiKeyEnv !== undefined && !(typeof body.apiKeyEnv === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(body.apiKeyEnv)
      && body.apiKeyEnv.endsWith('_KEY'))) throw invalidField();
}
async function memberBody(req, fields, fieldError = invalidField) {
  try { return await jsonBody(req, fields); }
  catch (error) { if (error.code === 'INVALID_INPUT') throw fieldError(); throw error; }
}
const workspacesPath = '/api/control/workspaces';
const pickerPath = `${workspacesPath}/pick-folder`;
const folderTokenTTL = 5 * 60_000;
const providerPath = /^\/api\/control\/providers\/([^/]+)(\/models)?$/;
const modelRefreshPath = /^\/api\/control\/models\/([^/]+)\/refresh$/;
const ASSET_TYPES = new Map([
  ['.js', 'text/javascript; charset=utf-8'], ['.css', 'text/css; charset=utf-8'], ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'], ['.ico', 'image/x-icon'], ['.woff2', 'font/woff2'], ['.json', 'application/json; charset=utf-8'], ['.map', 'application/json; charset=utf-8'],
]);
const notFound = () => new ControlError(404, 'NOT_FOUND', '控制面路由不存在');
const badPath = () => new ControlError(400, 'INVALID_PATH', '控制面路径无效');

export async function serveWorkbench(req, res, json, publicRoot, requestPath) {
  if (!['GET', 'HEAD'].includes(req.method)) {
    res.setHeader('Allow', 'GET, HEAD');
    return json(405, { error: '工作台静态资源仅供读取' });
  }
  const missing = () => json(404, { error: '工作台资源不存在' });
  let handle;
  try {
    const index = requestPath === '/' || requestPath === '/index.html';
    const name = index ? 'index.html' : decodeURIComponent(requestPath.slice(1));
    const parts = name.split('/');
    const mime = index ? 'text/html; charset=utf-8' : ASSET_TYPES.get(extname(name).toLowerCase());
    if (!mime) return missing();
    const file = safePath(join(publicRoot, 'workbench'), ...parts);
    const entry = await lstat(file);
    if (!entry.isFile() || entry.nlink > 1) return missing();
    handle = await open(file, 'r');
    const info = await handle.stat();
    if (!info.isFile() || info.ino !== entry.ino || info.dev !== entry.dev) return missing();
    const hashed = parts[0] === 'assets' && /-[a-z0-9_-]{8}\.[a-z0-9]+$/i.test(parts.at(-1));
    const body = req.method === 'GET' ? await handle.readFile() : null;
    res.writeHead(200, {
      'Content-Type': mime, 'Content-Length': body?.length ?? info.size,
      'Cache-Control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache',
    });
    return res.end(body);
  } catch (error) {
    if (error instanceof URIError || ['INVALID_PATH', 'ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return missing();
    throw error;
  } finally {
    await handle?.close();
  }
}

function eventCursor(req, params) {
  const headers = req.headersDistinct['last-event-id'] ?? [];
  const query = params.getAll('after');
  if (headers.length > 1 || query.length > 1) throw new ControlError(400, 'INVALID_CURSOR', '事件游标无效');
  const cursor = headers[0] ?? query[0] ?? '0';
  if (!/^\d{1,16}$/.test(cursor) || !Number.isSafeInteger(Number(cursor))) {
    throw new ControlError(400, 'INVALID_CURSOR', '事件游标无效');
  }
  return Number(cursor);
}

function streamEvents(res, { events, subscribers }, cursor, now) {
  if (cursor > events.length) throw new ControlError(400, 'INVALID_CURSOR', '事件游标超出当前房间');
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no',
  });
  const write = (type, data, seq) => {
    if (res.destroyed || res.writableEnded) return false;
    const ready = res.write(`${seq === undefined ? '' : `id: ${seq}\n`}event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    if (!ready && res.writableLength > 1024 * 1024) {
      res.end();
      return false;
    }
    return true;
  };
  const send = event => write(event.type, controlEvent(event), event.seq);
  write('hello', { seq: events.length, serverTime: new Date(now()).toISOString() });
  for (let index = cursor; index < events.length; index++) if (!send(events[index])) return;
  const subscriber = { send, close(id) { write('deleted', { id }); res.end(); } };
  subscribers.add(subscriber);
  const timer = setInterval(() => write('ping', { t: now() }), 15_000);
  timer.unref();
  res.once('close', () => {
    clearInterval(timer);
    subscribers.delete(subscriber);
  });
}

async function localCodexQuota() {
  return normalizeCodex(await fetchJson('http://127.0.0.1:4517/api/roster/global', { timeoutMs: 700 }));
}

function createQuotaReader({ quotaAdapters, quotas, now, getCodexQuota = localCodexQuota }) {
  let codex;
  let updated = -Infinity;
  let pending;
  return async () => {
    const cached = new Map((quotas.peek?.()?.accounts ?? []).map(account => [account.id, account]));
    const local = quotaAdapters ? await readLocalQuotaAccounts(quotaAdapters, now) : [];
    if (now() - updated >= 60_000 && !pending && cached.get('codex')?.status !== 'ready') {
      updated = now();
      // Reuse the normalized local roster without triggering authentication in the legacy quota service.
      pending = Promise.resolve().then(getCodexQuota).then(value => {
        const age = now() - Date.parse(value?.updatedAt);
        codex = { ...value, status: Number.isFinite(age) && age >= -60_000 && age < 600_000 ? 'ready' : 'stale' };
      }).catch(() => { codex = undefined; }).finally(() => { pending = undefined; });
    }
    await pending;
    for (const account of local) cached.set(account.id, account);
    if (codex && cached.get('codex')?.status !== 'ready') cached.set('codex', codex);
    return { accounts: QUOTA_IDS.map(id => ({ ...ACCOUNT_META.find(account => account.id === id), ...cached.get(id), id })) };
  };
}

export function createControlRouter({ dataRoot, repositoryRoot, gates, quotas, quotaAdapters, now, fixtures, adapters, relayDelayMs, worktreeRoot, getQuotas, getCodexQuota,
  providers: injectedProviders, secretStore, secretDir, cipher, fetchImpl, brocoExecImpl, catalogExecImpl, brocoFetchImpl, nativeOptions, approvalTimeoutMs, folderPicker }) {
  const token = randomBytes(32).toString('base64url');
  const folderTokens = new Map();
  const store = createControlStore(dataRoot, now);
  const galaxCapabilities = createGalaxCapabilities({ dataRoot, spawnImpl: nativeOptions?.galax?.spawnImpl, now });
  const customMembers = createCustomMembers(store, { now });
  const providers = injectedProviders ?? createProviders(store, { secretStore, secretDir, cipher, fetchImpl, now, customMembers });
  const registry = createRegistry(store, adapters ?? fixtures, { providers, fetchImpl, nativeOptions, customMembers, galaxDataRoot: dataRoot });
  const modelCatalog = createModelCatalog({
    dataRoot: store.dataRoot, providers, registry, now, execImpl: catalogExecImpl, rosterFetchImpl: brocoFetchImpl,
  });
  const rooms = createRoomService({ store, registry, catalog: modelCatalog, getGates: gates.getState, repositoryRoot, now, relayDelayMs, worktreeRoot, approvalTimeoutMs, customMembers, providers });
  const fileRoutes = createFileRoutes({ token, workspace(kind, id) {
    if (kind === 'room') {
      const room = store.room(id);
      return room.projectPath ?? room.project;
    }
    const project = rooms.projects().find(entry => entry.id === id);
    return project?.root ?? snapshot({ dataRoot, brocoHome: process.env.BROCO_HOME })
      .conversations.find(record => record.id === id)?.project;
  } });
  const readQuotas = getQuotas ?? createQuotaReader({ quotaAdapters, quotas, now, getCodexQuota });

  let brocoStatus = 'offline';
  let brocoCheckedAt = -Infinity;
  let brocoPending;
  async function getBrocoStatus() {
    if (now() - brocoCheckedAt >= 5000) {
      brocoPending ??= probeBroco({ execImpl: brocoExecImpl }).then(status => {
        brocoStatus = status === 'online' ? 'online' : 'offline';
        brocoCheckedAt = now();
      }).finally(() => { brocoPending = undefined; });
      await brocoPending;
    }
    return brocoStatus;
  }


  const memberView = async () => {
    const gateState = gates.getState();
    const configured = registry.catalog();
    const providerStates = Object.fromEntries(await Promise.all(
      modelCatalog.listProviderIds().map(async id => [id, await providers.publicState(id)]),
    ));
    const [members, catalogSnapshot] = await Promise.all([
      registry.members(gateState, configured, providerStates), modelCatalog.snapshot(configured, providerStates),
    ]);
    const settings = rooms.settings(configured, providerStates);
    const publicMembers = [...members.values()].map(({ publicMember }) => {
      const entry = catalogSnapshot.members[publicMember.id];
      return applyProfile({
        ...publicMember,
        supportedModels: entry.source !== 'preset' && entry.models.length ? entry.models : configured.get(publicMember.id).supportedModels,
        supportedEfforts: entry.efforts.length && publicMember.accessType !== 'api' && publicMember.id !== 'claude-me'
          ? entry.efforts : publicMember.supportedEfforts,
        modelsSource: entry.source, modelsStale: entry.stale,
      }, settings.memberProfiles);
    });
    return { members, publicMembers, settings, providerStates, catalogSnapshot, gateState };
  };
  const memberResponse = async id => ({ member: (await memberView()).publicMembers.find(member => member.id === id) });
  let pendingMemberChange = Promise.resolve();
  function changeMember(action) {
    const result = pendingMemberChange.then(action);
    pendingMemberChange = result.catch(() => {});
    return result;
  }

  function validateLabel(label, members, id) {
    if (typeof label !== 'string' || !label.trim() || Array.from(label.trim()).length > 32 || /\p{Cc}/u.test(label)) throw invalidField();
    if ([...members.values()].some(member => member.id !== id && member.label.trim().toLowerCase() === label.trim().toLowerCase())) {
      throw new ControlError(409, 'LABEL_CONFLICT', '已有同名成员');
    }
  }

  function checkKeyFields(key, fields) {
    if (key && fields.some(value => typeof value === 'string' && echoesProviderKey(value, key))) throw invalidField();
  }

  let testPending = false;
  let lastTest = -Infinity;
  async function testMember(body) {
    validateChannelFields(body);
    if (!['openai', 'anthropic'].includes(body.protocol)) throw invalidField();
    const baseUrl = channelUrl(body.baseUrl);
    const time = (now ?? Date.now)();
    if (testPending || time - lastTest < 1000) throw new ControlError(429, 'PROVIDER_RATE_LIMIT', '测试过于频繁，请稍后再试');
    testPending = true;
    try {
      const apiKey = body.apiKey?.trim() || (body.apiKeyEnv && process.env[body.apiKeyEnv])
        || (body.memberId && await providers.savedKey(body.memberId, baseUrl, body.protocol));
      if (!apiKey) throw keyRequired();
      if (/\p{Cc}/u.test(apiKey) || apiKey.length > 512) throw invalidField();
      checkKeyFields(apiKey, [baseUrl, body.model]);
      lastTest = time;
      return await testProviderDraft(fetchImpl, { ...body, baseUrl, apiKey }, now);
    } finally { testPending = false; }
  }

  async function addMember(body) {
    validateChannelFields(body);
    const configured = registry.catalog();
    const baseUrl = channelUrl(body.baseUrl);
    validateLabel(body.label, configured);
    const template = MEMBER_TEMPLATES.find(entry => entry.id === body.templateId);
    if (body.templateId != null && (!template || template.protocol !== body.protocol)) throw invalidField();
    if (body.authMode === 'stored' && !body.apiKey?.trim()) throw keyRequired();
    if (body.authMode === 'env' ? (!body.apiKeyEnv || body.apiKey !== undefined) : body.apiKeyEnv !== undefined) throw invalidField();
    checkKeyFields(body.apiKey?.trim() || (body.apiKeyEnv && process.env[body.apiKeyEnv]), [baseUrl, body.label, body.model]);
    const previous = { schema: 1, members: customMembers.list(), tombstones: customMembers.tombstones() };
    const id = customMembers.generateId(body.label, configured.keys());
    try {
      customMembers.add({
        id, label: body.label, protocol: body.protocol, templateId: template?.id ?? null, vendor: template?.vendor ?? 'custom',
        baseUrl, authMode: body.authMode, apiKeyEnv: body.apiKeyEnv ?? null, model: body.model,
        effort: body.effort || null, enabled: true,
      });
    } catch (error) { if (error.code === 'INVALID_INPUT') throw invalidField(); throw error; }
    try {
      if (body.authMode === 'stored') await providers.update(id, { baseUrl, model: body.model, apiKey: body.apiKey });
    } catch (error) {
      customMembers.saveAll(previous);
      throw error;
    }
    if (body.effort) rooms.saveMemberOverride(id, { effort: body.effort });
    return memberResponse(id);
  }

  async function patchMember(member, body) {
    const { id } = member;
    validateChannelFields(body, member.origin === 'builtin');
    if (body.apiKey !== undefined && !body.apiKey.trim()) throw invalidField();
    if (member.accessType !== 'api' && body.apiKey !== undefined) throw forbiddenField();
    const overrides = {};
    if (body.model !== undefined) overrides.model = body.model;
    if (body.effort !== undefined) overrides.effort = body.effort;
    if (member.origin === 'builtin') {
      const provider = member.accessType === 'api' && providers.getProviderSpec?.(id);
      const state = provider ? await providers.publicState(id) : undefined;
      rooms.validateMemberOverride(id, overrides, state);
      if (provider && (body.apiKey !== undefined || body.model !== undefined)) {
        checkKeyFields(body.apiKey?.trim(), [body.model, state.baseUrl]);
        if (body.model !== undefined && state.baseUrl) {
          checkKeyFields(await providers.savedKey(id, state.baseUrl, member.protocol), [body.model]);
        }
        try { await providers.update(id, { apiKey: body.apiKey, model: body.model }); }
        catch (error) { if (error.code === 'INVALID_INPUT') throw invalidField(); throw error; }
      } else if (!provider && body.apiKey !== undefined) throw forbiddenField();
      if (body.enabled !== undefined) registry.setBuiltinEnabled(id, body.enabled);
      if (Object.keys(overrides).length) rooms.saveMemberOverride(id, overrides);
      return memberResponse(id);
    }
    const { apiKey, ...patch } = body;
    const next = { ...customMembers.get(id), ...patch };
    if (patch.baseUrl !== undefined) next.baseUrl = channelUrl(patch.baseUrl);
    if (patch.label !== undefined) validateLabel(patch.label, registry.catalog(), id);
    if (next.authMode === 'stored') {
      if ((member.authMode === 'env' || next.baseUrl !== member.baseUrl) && !apiKey?.trim()) throw keyRequired();
      if (patch.apiKeyEnv !== undefined) throw invalidField();
      next.apiKeyEnv = null;
    } else if (apiKey !== undefined) throw invalidField();
    if (next.effort === '') next.effort = null;
    const key = apiKey?.trim() || (next.authMode === 'env' && process.env[next.apiKeyEnv]);
    checkKeyFields(key, [next.label, next.baseUrl, next.model]);
    const changedFields = [patch.label, patch.baseUrl, patch.model];
    if (member.authMode === 'stored' && changedFields.some(value => value !== undefined)) {
      const oldKey = await providers.savedKey(id, member.baseUrl, member.protocol).catch(error => {
        if (!key || error.code !== 'PROVIDER_STORAGE') throw error;
      });
      checkKeyFields(oldKey, changedFields);
    } else if (member.authMode === 'env') {
      checkKeyFields(process.env[member.apiKeyEnv], changedFields);
    }
    try { customMembers.validateRecord(next); }
    catch (error) { if (error.code === 'INVALID_INPUT') throw invalidField(); throw error; }
    const previous = { schema: 1, members: customMembers.list(), tombstones: customMembers.tombstones() };
    const { id: ignored, createdAt, updatedAt, ...record } = next;
    customMembers.update(id, record);
    try {
      if (next.authMode === 'stored' && (apiKey !== undefined || patch.model !== undefined)) {
        await providers.update(id, { apiKey, baseUrl: next.baseUrl, model: next.model });
      } else if (next.authMode === 'env') {
        if (member.authMode === 'stored') await providers.clearSecretAndMeta(id);
        else if (patch.apiKeyEnv !== undefined) await providers.update(id, { resumeEnvKey: true });
      }
    } catch (error) {
      customMembers.saveAll(previous);
      throw error;
    }
    if (Object.keys(overrides).length) rooms.saveMemberOverride(id, overrides);
    return memberResponse(id);
  }
  return async function route(req, res, json, port, path) {
    try {
      const method = req.method;
      requireLocalOrigin(req, port, { requireOrigin: method === 'POST' && (path === pickerPath || path === workspacesPath) });
      if (path === '/api/control/file/meta' || path === '/api/control/file/open') return await fileRoutes(req, json, path);
      const [, providerId, modelsRoute] = providerPath.exec(path) ?? [];
      const knownProvider = memberIdPattern.test(providerId ?? '') && Object.hasOwn(PROVIDER_SPECS, providerId);
      if (method === 'POST' || method === 'PATCH' || (method === 'DELETE' && memberPath.test(path))) requireMutation(req, token);
      else if (method === 'DELETE' || (method === 'GET' && (path === settingsPath || (knownProvider && !modelsRoute)))) requireControlToken(req, token);
      else if (method !== 'GET') {
        res.setHeader('Allow', 'GET, POST, PATCH, DELETE');
        throw new ControlError(405, 'METHOD_NOT_ALLOWED', '控制面不支持此请求方法');
      }
      if (/[%\\\x00-\x20]|(?:^|\/)\.{1,2}(?:\/|$)/.test(path)) throw badPath();
      // The HTTP entry point mounts /api/control; both forms share the same handlers.
      const galaxPath = path.startsWith('/api/control/galax/') ? path.replace('/api/control/', '/api/') : path;
      if (method === 'GET' && galaxPath === '/api/galax/quota') {
        const refresh = new URLSearchParams(req.url.split('?')[1]).get('refresh') === '1';
        return json(200, await fetchGalaxQuota({ refresh, spawnImpl: nativeOptions?.galax?.spawnImpl, now }));
      }
      if (method === 'GET' && galaxPath === '/api/galax/capabilities') {
        const refresh = new URLSearchParams(req.url.split('?')[1]).get('refresh') === '1';
        return json(200, await galaxCapabilities(refresh));
      }
      const artifact = /^\/api\/galax\/artifacts\/([^/]+)\/([^/]+)$/.exec(galaxPath);
      if (artifact && method === 'GET') {
        const [, jobId, filename] = artifact;
        if (redactGalax(filename) !== filename) throw badPath();
        const path = await resolveArtifact(dataRoot, jobId, filename);
        const entry = await lstat(path);
        if (!entry.isFile() || entry.nlink !== 1) throw badPath();
        const handle = await open(path, 'r');
        try {
          const info = await handle.stat();
          if (!info.isFile() || info.nlink !== 1 || info.ino !== entry.ino || info.dev !== entry.dev) throw badPath();
          const download = new URLSearchParams(req.url.split('?')[1]).get('download') === '1';
          const mime = mediaMime(filename);
          const disposition = !download && mime ? 'inline' : 'attachment';
          const video = mime?.startsWith('video/');
          const range = video ? parseVideoRange(req.headers.range, info.size) : null;
          if (range === false) {
            res.writeHead(416, { 'Accept-Ranges': 'bytes', 'Content-Range': 'bytes */' + info.size, 'Content-Length': 0 });
            res.end();
            return;
          }
          res.writeHead(range ? 206 : 200, { 'Content-Type': mime || 'application/octet-stream',
            'Content-Length': range ? range.end - range.start + 1 : info.size,
            ...(video && { 'Accept-Ranges': 'bytes' }),
            ...(range && { 'Content-Range': `bytes ${range.start}-${range.end}/${info.size}` }),
            'Content-Disposition': disposition + '; filename="' + filename + '"', 'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff' });
          await pipeline(handle.createReadStream({ ...range, autoClose: false }), res);
          return;
        } finally { await handle.close(); }
      }
      if (artifact && method === 'POST' && artifact[2] === 'reveal') {
        // requireMutation above checks the control token before reading the body.
        const { filename } = await jsonBody(req, ['filename']);
        const target = filename === undefined ? await resolveGalaxJob(dataRoot, artifact[1])
          : await resolveArtifact(dataRoot, artifact[1], filename);
        const [command, args] = process.platform === 'win32'
          ? ['explorer.exe', [filename === undefined ? target : '/select,' + target]]
          : process.platform === 'darwin' ? ['open', filename === undefined ? [target] : ['-R', target]]
            : ['xdg-open', [filename === undefined ? target : dirname(target)]];
        await new Promise((resolve, reject) => {
          const child = (nativeOptions?.galax?.revealSpawnImpl ?? spawn)(command, args, {
            shell: false, windowsHide: true, detached: true, stdio: 'ignore',
          });
          child.once('error', reject);
          child.once('spawn', () => { child.unref(); resolve(); });
        });
        return json(200, { ok: true });
      }
      const catalog = () => registry.members(gates.getState());
      const effortStates = async () => Object.fromEntries(await Promise.all(
        modelCatalog.listProviderIds().map(async id => [id, await providers.publicState(id).catch(() => undefined)]),
      ));

      if (method === 'POST' && path === pickerPath) {
        await jsonBody(req, []);
        const selected = await pickFolder(folderPicker);
        if (selected === null) return json(200, { ok: true, cancelled: true });
        const root = projectPath(selected);
        const token = randomBytes(32).toString('base64url');
        const timer = setTimeout(() => folderTokens.delete(token), folderTokenTTL);
        timer.unref();
        folderTokens.set(token, { root, expires: now() + folderTokenTTL, timer });
        return json(200, { ok: true, cancelled: false, path: root, token });
      }
      if (method === 'POST' && path === workspacesPath) {
        const { token, label } = await jsonBody(req, ['token', 'label']);
        const selection = folderTokens.get(token);
        if (selection) {
          folderTokens.delete(token);
          clearTimeout(selection.timer);
        }
        if (!selection || selection.expires <= now()) {
          throw new ControlError(400, 'INVALID_FOLDER_TOKEN', '文件夹选择已失效，请重新选择');
        }
        const result = rooms.createWorkspace(selection.root, label);
        return json(result.duplicate ? 200 : 201, result);
      }

      if (method === 'GET' && path === '/api/control/bootstrap') {
        const [{ members, publicMembers, settings, providerStates, catalogSnapshot, gateState }, quotaState] = await Promise.all([
          memberView(), Promise.resolve().then(readQuotas).catch(() => ({ accounts: [] })),
        ]);
        const roomList = store.list();
        return json(200, {
          token, members: publicMembers, memberTemplates: MEMBER_TEMPLATES, projects: rooms.projects(),
          rooms: roomList, roomActivity: Object.fromEntries(roomList.map(room => [room.id, store.roomActivity(room.id)])),
          templates: listTemplates(members), settings, providers: providerStates, tombstones: customMembers.tombstones(),
          modelsUpdatedAt: catalogSnapshot.updatedAt,
          quotas: { accounts: quotaState?.accounts ?? [] }, gates: gateState, serverTime: store.at(),
        });
      }
      if (method === 'GET' && path === '/api/control/templates') {
        return json(200, { templates: listTemplates(registry.catalog()) });
      }

      if (method === 'GET' && path === '/api/control/member-templates') return json(200, { templates: MEMBER_TEMPLATES });
      if (method === 'GET' && path === membersPath) {
        const { publicMembers } = await memberView();
        return json(200, { members: publicMembers, tombstones: customMembers.tombstones() });
      }
      if (method === 'POST' && path === membersPath + '/test') {
        const body = await memberBody(req, ['protocol', 'baseUrl', 'apiKey', 'apiKeyEnv', 'memberId', 'model']);
        return json(200, await testMember(body));
      }
      if (method === 'POST' && path === membersPath) {
        const body = await memberBody(req, [...customFields.filter(field => field !== 'enabled'), 'protocol', 'templateId']);
        return json(201, await changeMember(() => addMember(body)));
      }
      const memberMatch = memberPath.exec(path);
      if (memberMatch && (method === 'DELETE' || (method === 'PATCH' && !memberMatch[2]))) {
        const [, id, keyRoute] = memberMatch;
        return await changeMember(async () => {
          const member = registry.catalog().get(id);
          if (!member) throw new ControlError(404, 'MEMBER_NOT_FOUND', '成员不存在');
          if (method === 'PATCH') {
            const builtin = member.origin === 'builtin';
            const body = await memberBody(req, builtin ? builtinFields : customFields, builtin ? forbiddenField : invalidField);
            return json(200, await patchMember(member, body));
          }
          if (Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding']) await memberBody(req, []);
          if (keyRoute) {
            if (member.accessType !== 'api') throw forbiddenField();
            if (!providers.getProviderSpec?.(id)) throw forbiddenField();
            await providers.update(id, { clearKey: true, suppressFallback: true });
            return json(200, await memberResponse(id));
          }
          if (member.origin !== 'custom') throw new ControlError(409, 'BUILTIN_NOT_DELETABLE', '内置成员不能删除');
          return json(200, { removed: id, tombstone: await rooms.removeMember(id) });
        });
      }
      if (knownProvider && !modelsRoute) {
        if (method === 'GET') return json(200, { provider: await providers.publicState(providerId) });
        if (method === 'PATCH') {
          const patch = await jsonBody(req, ['apiKey', 'baseUrl', 'model', 'clearKey']);
          const provider = await providers.update(providerId, patch);
          store.audit({ memberId: providerId, action: 'provider-config', result: 'saved' });
          return json(200, { provider });
        }
      }
      const refreshMatch = method === 'POST' && modelRefreshPath.exec(path);
      const legacyRefresh = method === 'POST' && knownProvider && modelsRoute;
      if (refreshMatch || legacyRefresh) {
        const id = refreshMatch ? refreshMatch[1] : providerId;
        if (!memberIdPattern.test(id)) throw badPath();
        if (Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding']) await jsonBody(req, []);
        try {
          const result = await modelCatalog.refresh(id, { legacy: Boolean(legacyRefresh) });
          return json(200, legacyRefresh ? { provider: result.provider, fetchedCount: result.fetchedCount } : result);
        } catch (error) {
          if (error?.code === 'PROVIDER_RATE_LIMIT' && error.retryAfter !== undefined) {
            res.setHeader('Retry-After', String(error.retryAfter));
          }
          throw error;
        }
      }
      if (path === settingsPath) {
        if (method === 'GET') return json(200, { settings: rooms.settings(undefined, await effortStates()) });
        if (method === 'PATCH') {
          const patch = await jsonBody(req, ['defaultMemberIds', 'defaultChair', 'memberOverrides', 'autoStart', 'onlyChairReads', 'dailyBudget', 'memberProfiles', 'showUnconfiguredMembers'], 1024 * 1024);
          return json(200, { settings: rooms.updateSettings(patch, await effortStates()) });
        }
      }
      if (method === 'GET' && path === '/api/control/health') {
        const [members, broco] = await Promise.all([catalog(), getBrocoStatus()]);
        return json(200, {
          ok: true, adapters: [...members].map(([id, member]) => ({ id, status: member.probe })), broco,
        });
      }
      if (method === 'POST' && path === '/api/control/rooms') {
        const body = await jsonBody(req, ['title', 'project', 'memberIds', 'chair', 'templateId', 'memberModels', ...roomOptions]);
        const [members, snapshot] = await Promise.all([catalog(), rooms.modelSnapshot(body)]);
        return json(201, { room: rooms.create(body, members, snapshot) });
      }
      const approvalPath = /^\/api\/control\/rooms\/([^/]+)\/approvals(?:\/(apr_[a-f0-9]{32})\/(resolve|replay))?$/.exec(path);
      if (approvalPath) {
        const [, roomId, approvalId, action] = approvalPath;
        if (!roomIdPattern.test(roomId)) throw badPath();
        if (method === 'GET' && !action) {
          requireControlToken(req, token);
          return json(200, { approvals: rooms.listApprovals(roomId) });
        }
        if (method === 'POST' && action === 'resolve') {
          const body = await jsonBody(req, ['decision', 'tier', 'ackR6']);
          return json(200, { approval: rooms.resolveApproval(roomId, approvalId, body) });
        }
        if (method === 'POST' && action === 'replay') {
          if (Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding']) await jsonBody(req, []);
          return json(200, { approval: rooms.replayApproval(roomId, approvalId) });
        }
        throw notFound();
      }
      const match = /^\/api\/control\/rooms\/([^/]+)(?:\/(actions)\/([a-z0-9-]+)|\/changes\/([^/]+)\/(diff|decide|revert)|\/([a-z]+))?$/.exec(path);
      if (!match) throw notFound();
      const [, roomId, actions, actionId, changeId, changeAction, action] = match;
      if (!roomIdPattern.test(roomId)) throw badPath();
      if (changeAction === 'diff' && method === 'GET') return json(200, rooms.readDiff(roomId, changeId));
      if (changeAction === 'decide' && method === 'POST') {
        const { decision } = await jsonBody(req, ['decision']);
        return json(200, { change: await rooms.decideChange(roomId, changeId, decision) });
      }
      if (changeAction === 'revert' && method === 'POST') {
        await jsonBody(req, []);
        return json(200, { change: await rooms.revertChange(roomId, changeId) });
      }
      if (changeAction) throw notFound();
      if (actions) {
        if (method !== 'POST') throw notFound();
        const { decision } = await jsonBody(req, ['decision']);
        return json(200, await rooms.decideAction(roomId, actionId, decision, await catalog()));
      }
      if (method === 'POST' && action === 'relay') {
        const body = await jsonBody(req, ['action']);
        return json(200, await rooms.controlRelay(roomId, body.action, body.action === 'continue' ? await catalog() : undefined));
      }
      if (method === 'GET' && action === 'events') {
        const offset = req.url.indexOf('?');
        const params = new URLSearchParams(offset === -1 ? '' : req.url.slice(offset + 1));
        return streamEvents(res, rooms.events(roomId), eventCursor(req, params), now);
      }
      if (method === 'GET' && !action) return json(200, await rooms.detail(roomId, await catalog()));
      if (method === 'DELETE' && !action) return json(200, await rooms.remove(roomId));
      if (method === 'PATCH' && !action) {
        const body = await jsonBody(req, ['memberIds', 'chair', 'archived', 'memberModels', ...roomOptions]);
        const [members, snapshot] = await Promise.all([catalog(), rooms.modelSnapshot(body)]);
        return json(200, { room: rooms.update(roomId, body, members, snapshot) });
      }
      if (method === 'POST' && action === 'messages') {
        const body = await jsonBody(req, ['text', 'mentions', 'replyTo', 'mode', 'galax'], 64 * 1024);
        return json(202, await rooms.send(roomId, body, await catalog()));
      }
      if (method === 'POST' && action === 'interject') {
        const body = await jsonBody(req, ['text', 'memberId'], 64 * 1024);
        return json(202, await rooms.interject(roomId, body, await catalog()));
      }
      if (method === 'POST' && action === 'stop') {
        const { memberId } = await jsonBody(req, ['memberId']);
        return json(200, rooms.stop(roomId, memberId));
      }
      throw notFound();
    } catch (error) {
      if (res.headersSent || res.destroyed) return res.destroy();
      if (req.method === 'POST' || req.method === 'PATCH' || req.method === 'DELETE') req.resume();
      if (error instanceof ControlError) {
        if (error.statusCode === 413) res.setHeader('Connection', 'close');
        return json(error.statusCode, { code: error.code, error: error.message });
      }
      return json(500, { code: 'CONTROL_ERROR', error: '控制面暂不可用，请稍后重试' });
    }
  };
}
