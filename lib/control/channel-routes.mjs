import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { accessFields, channelClosed, pausedModel } from './channel-access.mjs';
import { ControlError, jsonBody, memberIdPattern } from './security.mjs';

const channelPath = /^\/api\/control\/members\/([^/]+)\/(access|install|connect)$/;
const modelRefreshPath = /^\/api\/control\/models\/([^/]+)\/refresh$/;
const unavailable = message => new ControlError(409, 'CHANNEL_CLOSED', message);

export function createChannelRoutes({ registry, gates, store, modelCatalog, now = Date.now }) {
  const pending = new Set();
  const last = new Map();

  function requireAccess(id, field) {
    const member = registry.catalog().get(id);
    if (!member) throw new ControlError(404, 'MEMBER_NOT_FOUND', '成员不存在');
    if (registry.paused(member)) throw unavailable('公司 Codex 通道已暂停');
    if (!member.enabled || channelClosed(member, gates.getState())) throw unavailable('渠道已停用或门禁关闭');
    if (!registry.channelAccess(id)[field]) {
      throw new ControlError(403, 'CHANNEL_ACCESS_DENIED', '该渠道未授权此操作，请在渠道授权中开启');
    }
    return member;
  }

  async function check(id, operation, res) {
    const member = requireAccess(id, operation);
    if (operation === 'connect' && id === 'galax') throw unavailable('多模态渠道不支持文字连通性测试');
    const entry = (await registry.members(gates.getState(), new Map([[id, member]]))).get(id);
    if (operation === 'install') return { ok: entry.publicMember.available, status: entry.probe };
    if (!entry.publicMember.available) throw unavailable('渠道尚未就绪，请检查安装、登录和模型配置');
    if (pending.has(id) || now() - (last.get(id) ?? -Infinity) < 5000) {
      throw new ControlError(429, 'CHANNEL_CHECK_BUSY', '检测过于频繁，请稍后再试');
    }
    pending.add(id);
    const start = now();
    last.set(id, start);
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]);
    const cancel = () => controller.abort();
    res.once('close', cancel);
    let project;
    let ok = false;
    try {
      project = await mkdtemp(join(tmpdir(), 'workbench-check-'));
      requireAccess(id, operation);
      if (signal.aborted || res.destroyed) return { ok: false };
      const prompt = '仅回复 OK，不使用任何工具。';
      const model = registry.savedModelOverride(id) || entry.publicMember.defaultModel || undefined;
      if (pausedModel(model)) throw unavailable('公司 Codex 通道已暂停');
      const request = { memberId: id, model, project, signal, mode: 'chat', permissionMode: 'read_only', guest: true,
        prompt, text: prompt, history: [], onPermissionRequest: async () => ({ decision: 'deny', reason: 'diagnostic' }) };
      try {
        for await (const event of entry.adapter.dispatch(request)) {
          if (event.type === 'error' || event.type === 'degraded') { ok = false; break; }
          if (event.type === 'message' && !event.partial && event.text?.trim()) ok = true;
        }
      } catch { ok = false; }
      return { ok: ok && !signal.aborted, latencyMs: now() - start };
    } finally {
      res.removeListener('close', cancel);
      pending.delete(id);
      if (project) await rm(project, { recursive: true, force: true, maxRetries: 3 });
      store.audit({ memberId: id, action: 'channel-check', result: ok && !signal.aborted ? 'success' : 'failed' });
    }
  }

  async function route(req, res, json, path, legacyId) {
    const channel = channelPath.exec(path);
    const id = channel?.[1] ?? modelRefreshPath.exec(path)?.[1] ?? legacyId;
    if (!id) return false;
    if (!memberIdPattern.test(id)) throw new ControlError(400, 'INVALID_PATH', '控制面路径无效');
    const operation = channel?.[2] ?? 'models';
    if (operation === 'access' && req.method === 'PATCH') {
      const patch = await jsonBody(req, accessFields);
      if (!registry.catalog().has(id)) throw new ControlError(404, 'MEMBER_NOT_FOUND', '成员不存在');
      const access = registry.updateAccess(id, patch);
      store.audit({ memberId: id, action: 'channel-access', result: patch });
      json(200, { access });
      return true;
    }
    if (req.method !== 'POST' || operation === 'access') return false;
    if (Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding']) await jsonBody(req, []);
    if (operation !== 'models') {
      json(200, await check(id, operation, res));
      return true;
    }
    if (registry.catalog().has(id)) requireAccess(id, 'models');
    try {
      const result = await modelCatalog.refresh(id, { legacy: Boolean(legacyId) });
      json(200, legacyId ? { provider: result.provider, fetchedCount: result.fetchedCount } : result);
      return true;
    } catch (error) {
      if (error?.code === 'PROVIDER_RATE_LIMIT' && error.retryAfter !== undefined) {
        res.setHeader('Retry-After', String(error.retryAfter));
      }
      throw error;
    }
  }
  // A user-initiated draft validation may check a new endpoint before it has an id.
  // Existing stored endpoints must still respect their gate and model-list policy.
  function validateDraft({ memberId, model }) {
    if (pausedModel(model)) throw unavailable('公司 Codex 通道已暂停');
    if (memberId) requireAccess(memberId, 'models');
  }
  return { route, validateDraft, busy: () => pending.size > 0 };
}
