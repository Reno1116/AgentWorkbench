import { randomBytes } from 'node:crypto';
import { lstat, open } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { ACCOUNT_META, fetchJson, normalizeCodex, readLocalQuotaAccounts } from '../quotas.mjs';
import { probeBroco } from './adapters/broco.mjs';
import { createCustomMembers } from './custom-members.mjs';
import { createRegistry } from './adapters/index.mjs';
import { pickFolder } from './folder-picker.mjs';
import { createModelCatalog } from './models/catalog.mjs';
import { createProviders, PROVIDER_SPECS } from './providers.mjs';
import { controlEvent, createRoomService } from './rooms.mjs';
import { ControlError, jsonBody, memberIdPattern, projectPath, requireControlToken, requireLocalOrigin, requireMutation, roomIdPattern, safePath } from './security.mjs';
import { snapshot } from '../records.mjs';
import { createFileRoutes } from './file-routes.mjs';
import { applyProfile } from './profiles.mjs';
import { createControlStore } from './store.mjs';

import { listTemplates, roomDefaults } from './templates.mjs';

const roomOptions = ['roster', 'allowMemberWrite', 'approvalTier', ...Object.keys(roomDefaults)];
const QUOTA_IDS = ['codex', 'claude-me', 'claude-gala', 'codex-gala'];
const settingsPath = '/api/control/settings';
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
  const customMembers = createCustomMembers(store, { now });
  const providers = injectedProviders ?? createProviders(store, { secretStore, secretDir, cipher, fetchImpl, now, customMembers });
  const registry = createRegistry(store, adapters ?? fixtures, { providers, fetchImpl, nativeOptions, customMembers });
  const modelCatalog = createModelCatalog({
    dataRoot: store.dataRoot, providers, registry, now, execImpl: catalogExecImpl, rosterFetchImpl: brocoFetchImpl,
  });
  const rooms = createRoomService({ store, registry, catalog: modelCatalog, getGates: gates.getState, repositoryRoot, now, relayDelayMs, worktreeRoot, approvalTimeoutMs });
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

  return async function route(req, res, json, port, path) {
    try {
      const method = req.method;
      requireLocalOrigin(req, port, { requireOrigin: method === 'POST' && (path === pickerPath || path === workspacesPath) });
      if (path === '/api/control/file/meta' || path === '/api/control/file/open') return await fileRoutes(req, json, path);
      const [, providerId, modelsRoute] = providerPath.exec(path) ?? [];
      const knownProvider = memberIdPattern.test(providerId ?? '') && Object.hasOwn(PROVIDER_SPECS, providerId);
      if (method === 'POST' || method === 'PATCH') requireMutation(req, token);
      else if (method === 'DELETE' || (method === 'GET' && (path === settingsPath || (knownProvider && !modelsRoute)))) requireControlToken(req, token);
      else if (method !== 'GET') {
        res.setHeader('Allow', 'GET, POST, PATCH, DELETE');
        throw new ControlError(405, 'METHOD_NOT_ALLOWED', '控制面不支持此请求方法');
      }
      if (/[%\\\x00-\x20]|(?:^|\/)\.{1,2}(?:\/|$)/.test(path)) throw badPath();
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
        const gateState = gates.getState();
        const configured = registry.catalog();
        const providerStates = Object.fromEntries(await Promise.all(
          modelCatalog.listProviderIds().map(async id => [id, await providers.publicState(id)]),
        ));
        const [members, quotaState, catalogSnapshot] = await Promise.all([
          registry.members(gateState, configured, providerStates), Promise.resolve().then(readQuotas).catch(() => ({ accounts: [] })),
          modelCatalog.snapshot(configured, providerStates),
        ]);
        const settings = rooms.settings(configured, providerStates);
        const roomList = store.list();
        return json(200, {
          token, members: [...members.values()].map(({ publicMember }) => {
            const entry = catalogSnapshot.members[publicMember.id];
            return applyProfile({
              ...publicMember,
              supportedModels: entry.source !== 'preset' && entry.models.length ? entry.models : configured.get(publicMember.id).supportedModels,
              supportedEfforts: entry.efforts.length && publicMember.accessType !== 'api' && publicMember.id !== 'claude-me'
                ? entry.efforts : publicMember.supportedEfforts,
              modelsSource: entry.source,
              modelsStale: entry.stale,
            }, settings.memberProfiles);
          }), projects: rooms.projects(),
          rooms: roomList, roomActivity: Object.fromEntries(roomList.map(room => [room.id, store.roomActivity(room.id)])),
          templates: listTemplates(members), settings, providers: providerStates, tombstones: customMembers.tombstones(),
          modelsUpdatedAt: catalogSnapshot.updatedAt,
          quotas: { accounts: quotaState?.accounts ?? [] }, gates: gateState, serverTime: store.at(),
        });
      }
      if (method === 'GET' && path === '/api/control/templates') {
        return json(200, { templates: listTemplates(registry.catalog()) });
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
        const body = await jsonBody(req, ['text', 'mentions', 'replyTo', 'mode'], 64 * 1024);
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
