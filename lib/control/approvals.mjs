import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve as resolvePath } from 'node:path';
import { ControlError, safePath } from './security.mjs';

const manualDecisions = new Set(['allow', 'deny', 'allow_session', 'superseded']);
const kinds = new Set(['tool_call', 'changeset_merge']);
const tiers = new Set(['auto', 'full']);
const roomPattern = /^[a-z0-9][a-z0-9_-]{0,127}$/;
const hash = json => createHash('sha256').update(json).digest('hex');
const dateKey = ts => new Date(ts).toISOString().slice(0, 10).replaceAll('-', '');
const storageUnavailable = () => failure(409, 'approval_storage_unavailable', '审批存储路径必须是目录');

function failure(status, code, message) {
  return Object.assign(new ControlError(status, code, message), { status });
}

function requireRegularFile(file) {
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink !== 1)) throw new Error('审批日志必须是独立的普通文件');
  return Boolean(info);
}

function validRecord(record, roomId, day) {
  return record?.v === 1 && record.roomId === roomId && /^apr_[a-f0-9]{32}$/.test(record.id)
    && Number.isSafeInteger(record.seq) && record.seq >= 1 && Number.isSafeInteger(record.ts)
    && dateKey(record.ts) === day && kinds.has(record.kind) && tiers.has(record.tier)
    && ['once', 'session'].includes(record.scope) && typeof record.tool?.name === 'string'
    && Number.isSafeInteger(record.deadlineAt) && Number.isSafeInteger(record.expiresInMs)
    && record.expiresInMs >= 0;
}

function validLink(current, previous) {
  const { record } = current;
  if (!previous) return record.seq === 1 && record.decision === 'pending' && record.prevHash === null;
  const before = previous.record;
  const validTransition = (before.decision === 'pending' && (manualDecisions.has(record.decision) || record.decision === 'expired'))
    || (before.decision === 'expired' && record.decision === 'replayed');
  return validTransition && record.seq === before.seq + 1 && record.prevHash === hash(previous.json);
}

export function createApprovalBus({ dataRoot, defaultTimeoutMs = 120_000, now = () => Date.now(), onEvent } = {}) {
  const root = resolvePath(dataRoot);
  const records = new Map();
  const hashes = new Map();
  const pending = new Map();
  const taintedRooms = new Set();
  let initialized = false;
  let disposed = false;
  let storageBlocked = false;

  function ensureActive() {
    if (disposed) throw failure(409, 'approval_bus_disposed', '审批总线已关闭');
  }

  function markTainted(roomId) {
    taintedRooms.add(roomId);
    for (const record of records.values()) {
      if (record.roomId !== roomId) continue;
      const tainted = Object.freeze({ ...record, tainted: true });
      records.set(record.id, tainted);
      settle(record.id, { decision: 'deny', tainted: true, record: tainted });
    }
  }

  function ensureClean(roomId) {
    if (storageBlocked) throw storageUnavailable();
    if (taintedRooms.has(roomId)) throw failure(409, 'approval_log_tainted', '房间审批日志校验失败');
  }

  function notify(record) {
    try {
      Promise.resolve(onEvent?.(record)).catch(() => {});
    } catch {
      // A subscriber cannot roll back a durable decision or stall a waiter.
    }
  }

  function storeEntries(entries) {
    for (const { record, json } of entries) {
      Object.freeze(record.tool);
      records.set(record.id, Object.freeze(record));
      hashes.set(record.id, hash(json));
    }
  }

  function persist(...newRecords) {
    const entries = newRecords.map(record => ({ record, json: JSON.stringify(record) }));
    const roomId = entries[0].record.roomId;
    ensureClean(roomId);
    try {
      const file = safePath(root, 'approvals', roomId, dateKey(entries[0].record.ts) + '.jsonl');
      mkdirSync(dirname(file), { recursive: true });
      requireRegularFile(safePath(root, 'approvals', roomId, dateKey(entries[0].record.ts) + '.jsonl'));
      const fd = openSync(file, 'a', 0o600);
      try {
        appendFileSync(fd, entries.map(entry => entry.json + '\n').join(''), 'utf8');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      markTainted(roomId);
      throw error;
    }
    storeEntries(entries);
  }

  function makePending(input, ts = now()) {
    const { roomId, kind = 'tool_call', tier = 'auto', scope = 'once', tool = {} } = input;
    const expiresInMs = input.expiresInMs ?? defaultTimeoutMs;
    if (typeof roomId !== 'string' || !roomPattern.test(roomId) || !kinds.has(kind) || !tiers.has(tier)
      || !['once', 'session'].includes(scope) || !Number.isSafeInteger(ts)
      || !Number.isSafeInteger(expiresInMs) || expiresInMs < 0 || !Number.isSafeInteger(ts + expiresInMs)
      || typeof tool.name !== 'string' || !tool.name) {
      throw failure(400, 'invalid_approval', '审批参数无效');
    }
    const toolRecord = Object.fromEntries(['name', 'target', 'command', 'inputDigest', 'risk', 'commandKey']
      .map(key => [key, tool[key] ?? null]));
    if (tool.fileFingerprint != null) toolRecord.fileFingerprint = tool.fileFingerprint;
    if (Object.values(toolRecord).some(value => value !== null && typeof value !== 'string')) {
      throw failure(400, 'invalid_approval', '审批工具字段必须为文本');
    }
    return {
      v: 1, id: 'apr_' + randomUUID().replaceAll('-', ''), seq: 1, ts,
      roomId, runId: input.runId ?? null, sessionId: input.sessionId ?? null, memberId: input.memberId ?? null,
      kind, tier, scope, tool: toolRecord, decision: 'pending', reason: input.reason ?? null,
      rule: input.rule ?? null, actor: input.actor ?? null, deadlineAt: ts + expiresInMs,
      expiresInMs, replayOf: input.replayOf ?? null, diffRef: input.diffRef ?? null, prevHash: null,
    };
  }

  function transition(record, fields, ts = now()) {
    return { ...record, ...fields, seq: record.seq + 1, ts, prevHash: hashes.get(record.id) };
  }

  function settle(id, result) {
    const waiter = pending.get(id);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    pending.delete(id);
    waiter.complete(result);
  }

  function expire(record) {
    const expired = transition(record, { decision: 'expired', actor: 'policy:timeout' });
    persist(expired);
    settle(record.id, { decision: 'deny', expired: true, record: expired });
    notify(expired);
    return expired;
  }

  function waitFor(record) {
    if (pending.has(record.id)) return pending.get(record.id).promise;
    let complete;
    const promise = new Promise(resolve => { complete = resolve; });
    const waiter = { promise, complete, timer: undefined };
    pending.set(record.id, waiter);
    function schedule() {
      const remaining = record.deadlineAt - now();
      waiter.timer = setTimeout(() => {
        if (record.deadlineAt > now()) {
          schedule();
          return;
        }
        try {
          expire(record);
        } catch {
          markTainted(record.roomId);
        }
      }, Math.max(0, Math.min(remaining, 2_147_483_647)));
    }
    schedule();
    return promise;
  }

  function recoverRoom(roomId) {
    const chains = new Map();
    try {
      const directory = safePath(root, 'approvals', roomId);
      for (const dayFile of readdirSync(directory).filter(name => /^\d{8}\.jsonl$/.test(name)).sort()) {
        const file = safePath(root, 'approvals', roomId, dayFile);
        if (!requireRegularFile(file)) continue;
        const content = readFileSync(file, 'utf8');
        if (content && !content.endsWith('\n')) taintedRooms.add(roomId);
        const lastSeq = new Map();
        for (const json of content.split('\n').slice(0, -1)) {
          try {
            const record = JSON.parse(json);
            if (!validRecord(record, roomId, dayFile.slice(0, 8)) || record.seq <= (lastSeq.get(record.id) ?? 0)) {
              throw new Error('Invalid approval record');
            }
            lastSeq.set(record.id, record.seq);
            if (!chains.has(record.id)) chains.set(record.id, []);
            chains.get(record.id).push({ record, json });
          } catch {
            taintedRooms.add(roomId);
          }
        }
      }
    } catch {
      taintedRooms.add(roomId);
    }
    for (const entries of chains.values()) {
      entries.sort((left, right) => left.record.seq - right.record.seq);
      const id = entries[0].record.id;
      if (records.has(id)) {
        markTainted(records.get(id).roomId);
        taintedRooms.add(roomId);
        continue;
      }
      if (entries.some((entry, index) => !validLink(entry, entries[index - 1]))) taintedRooms.add(roomId);
      storeEntries([entries.at(-1)]);
    }
    if (taintedRooms.has(roomId)) markTainted(roomId);
  }

  function loadPending() {
    ensureActive();
    if (!initialized) {
      try {
        const rootInfo = lstatSync(root, { throwIfNoEntry: false });
        const directory = rootInfo && !rootInfo.isDirectory() ? root : safePath(root, 'approvals');
        const info = lstatSync(directory, { throwIfNoEntry: false });
        if (info && !info.isDirectory()) {
          storageBlocked = true;
        } else if (info) {
          for (const entry of readdirSync(directory, { withFileTypes: true })) {
            if (!roomPattern.test(entry.name)) continue;
            if (entry.isDirectory()) recoverRoom(entry.name);
            else taintedRooms.add(entry.name);
          }
        }
      } catch (error) {
        if (error.code !== 'ENOTDIR') throw error;
        storageBlocked = true;
      }
      initialized = true;
      for (const record of [...records.values()]) {
        if (record.decision !== 'pending' || taintedRooms.has(record.roomId)) continue;
        if (record.deadlineAt <= now()) expire(record);
        else waitFor(record);
      }
    }
    return list({ decision: 'pending' });
  }

  function get(id) {
    return records.get(id);
  }

  function list({ roomId, decision } = {}) {
    return [...records.values()].filter(record =>
      (roomId === undefined || roomId === record.roomId) && (decision === undefined || decision === record.decision));
  }

  function requireDecision(id, expected) {
    ensureActive();
    const record = get(id);
    if (!record) throw failure(404, 'approval_not_found', '找不到审批');
    ensureClean(record.roomId);
    if (record.decision !== expected) throw failure(409, 'approval_state_conflict', '审批状态已变更');
    return record;
  }

  function request(input) {
    ensureActive();
    const record = makePending(input);
    persist(record);
    const promise = waitFor(record);
    notify(record);
    return { record, promise };
  }

  function resolve(id, { decision, actor = 'web:user', tier, reason, rule } = {}) {
    const current = requireDecision(id, 'pending');
    if (current.deadlineAt <= now()) {
      expire(current);
      throw failure(409, 'approval_state_conflict', '审批已经超时');
    }
    if (!manualDecisions.has(decision) || (tier !== undefined && !tiers.has(tier))) {
      throw failure(400, 'invalid_approval_decision', '无效的审批决定');
    }
    const record = transition(current, {
      decision, actor, tier: tier ?? current.tier, reason: reason ?? current.reason, rule: rule ?? current.rule,
      scope: decision === 'allow_session' ? 'session' : current.scope,
    });
    persist(record);
    settle(id, { decision: decision === 'superseded' ? 'deny' : decision, record });
    notify(record);
    return record;
  }

  function replay(id, { currentFingerprint } = {}) {
    const current = requireDecision(id, 'expired');
    if (current.tool.fileFingerprint !== undefined && current.tool.fileFingerprint !== currentFingerprint) {
      throw failure(409, 'fingerprint_changed', '工作区指纹已变更');
    }
    const ts = now();
    const replayed = transition(current, { decision: 'replayed', actor: 'web:user' }, ts);
    const record = makePending({ ...current, scope: 'once', actor: 'web:user', expiresInMs: defaultTimeoutMs, replayOf: id }, ts);
    persist(replayed, record);
    const promise = waitFor(record);
    notify(replayed);
    notify(record);
    return { record, promise };
  }

  function dispose() {
    disposed = true;
    for (const id of pending.keys()) settle(id, { decision: 'deny', disposed: true, record: get(id) });
  }

  loadPending();
  return { request, resolve, replay, list, get, loadPending, dispose };
}
