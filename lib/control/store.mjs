import { randomUUID } from 'node:crypto';
import {
  appendFileSync, closeSync, fstatSync, fsyncSync, ftruncateSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, renameSync, rmSync, truncateSync, writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ControlError, memberIdPattern, roomIdPattern, safePath } from './security.mjs';
import { defaultRoster, roomDefaults } from './templates.mjs';
import { removeRoomUploads } from './uploads.mjs';

function regularFile(path) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink > 1)) {
    throw new ControlError(400, 'INVALID_PATH', '存储路径必须是独立的普通文件');
  }
  return Boolean(info);
}

export function readControlFile(path) {
  return regularFile(path) ? readFileSync(path) : undefined;
}

function readJSON(path) {
  const bytes = readControlFile(path);
  if (bytes) return JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  return undefined;
}

export function writeAtomic(path, content, initialize = false) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (initialize) {
      try { linkSync(temporary, path); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    } else {
      regularFile(path);
      renameSync(temporary, path);
    }
  } finally {
    rmSync(temporary, { force: true });
  }
}

function writeJSON(path, value, initialize = false) {
  writeAtomic(path, `${JSON.stringify(value, null, 2)}\n`, initialize);
}

function appendLines(path, rows) {
  regularFile(path);
  const fd = openSync(path, 'a', 0o600);
  try {
    const start = fstatSync(fd).size;
    try {
      appendFileSync(fd, rows.map(value => `${JSON.stringify(value)}\n`).join(''), 'utf8');
      fsyncSync(fd);
    } catch (error) {
      ftruncateSync(fd, start);
      throw error;
    }
  } finally {
    closeSync(fd);
  }
}

function readEvents(path) {
  if (!regularFile(path)) return [];
  const bytes = readFileSync(path);
  // An interrupted append can leave a fragment. Keep all complete lines and discard only the tail.
  const end = bytes.lastIndexOf(10) + 1;
  const events = bytes.subarray(0, end).toString('utf8').trimEnd().split('\n').filter(Boolean).map((line, index) => {
    const event = JSON.parse(line);
    if (event?.seq !== index + 1) {
      throw new Error('Invalid control event log');
    }
    return event;
  });
  if (end < bytes.length) truncateSync(path, end);
  return events;
}

function toMessage({ type, channelEpoch, ...event }) {
  return { ...event, id: `m_${event.seq}` };
}

function applyEvent(state, event) {
  state.events.push(event);
  if (event.type === 'message') {
    state.messages.push(toMessage(event));
    if (event.role === 'user' && event.queued === true) state.interjectQueue = event;
  }
  if (event.type === 'interject-queue' && state.interjectQueue?.seq === event.refSeq) state.interjectQueue = undefined;
  if (event.type === 'status') {
    state.statuses.set(event.memberId, event);
    if (event.status === 'awaiting') {
      const day = event.at.slice(0, 10);
      state.dispatches.set(day, (state.dispatches.get(day) ?? 0) + 1);
    }
  }
  if (event.type === 'receipt') {
    const reads = state.receipts.get(event.refSeq) ?? new Map();
    if (reads.get(event.memberId) !== 'silent') reads.set(event.memberId, event.state);
    state.receipts.set(event.refSeq, reads);
  }
  if (event.type === 'relay') state.relay = event;
  if (event.type === 'action') state.actions.set(event.actionId, event);
  if (event.type === 'change') state.changes.set(event.changeId, event);
}

export function createControlStore(dataRoot, now) {
  const root = resolve(dataRoot, 'control');
  const states = new Map();
  let recoverChange;
  const at = () => new Date(now()).toISOString();
  const path = (...parts) => safePath(root, ...parts);
  const changePath = (id, extension) => path('changes', `${id}.${extension}`);
  const change = id => readJSON(changePath(id, 'json'));
  const saveChange = record => writeJSON(changePath(record.changeId, 'json'), record);
  const uploadDatabase = () => path('uploads.sqlite');

  function withUploads(action, create = false) {
    const file = uploadDatabase();
    if (!regularFile(file) && !create) return undefined;
    mkdirSync(root, { recursive: true });
    const db = new DatabaseSync(file);
    try {
      if (create) db.exec(`CREATE TABLE IF NOT EXISTS room_uploads (
        id TEXT PRIMARY KEY, room_id TEXT NOT NULL, filename TEXT NOT NULL,
        mime TEXT NOT NULL, bytes INTEGER NOT NULL, rel_path TEXT NOT NULL, created_at TEXT NOT NULL
      )`);
      return action(db);
    } finally { db.close(); }
  }

  function saveUpload({ id, room_id, filename, mime, bytes, rel_path, created_at }) {
    withUploads(db => db.prepare('INSERT INTO room_uploads VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, room_id, filename, mime, bytes, rel_path, created_at), true);
  }

  const upload = id => withUploads(db => db.prepare('SELECT * FROM room_uploads WHERE id = ?').get(id));

  function roomChanges(id) {
    const directory = path('changes');
    if (!lstatSync(directory, { throwIfNoEntry: false })) return [];
    return readdirSync(directory).filter(name => /^c_[a-f0-9-]+\.json$/.test(name))
      .map(name => change(name.slice(0, -5))).filter(record => record?.roomId === id);
  }

  function initializedConfig(location, defaults) {
    const file = location();
    let current = readJSON(file);
    if (current === undefined) {
      writeJSON(file, defaults, true);
      current = readJSON(location());
    }
    return current;
  }

  const config = (name, defaults, { initialize = true } = {}) => {
    if (initialize) return initializedConfig(() => path(name), defaults);
    const current = readJSON(path(name));
    return current === undefined ? defaults : current;
  };
  const provider = (id, defaults) => initializedConfig(() => path('providers', `${id}.json`), defaults);
  const saveProvider = (id, value) => writeJSON(path('providers', `${id}.json`), value);

  function saveSettings(settings) {
    writeJSON(path('settings.json'), settings);
  }

  function room(id) {
    if (!roomIdPattern.test(id)) throw new ControlError(400, 'INVALID_PATH', '房间标识无效');
    const meta = readJSON(path('rooms', id, 'meta.json'));
    if (!meta) throw new ControlError(404, 'ROOM_NOT_FOUND', '房间不存在');
    if (![1, 2].includes(meta.schema) || meta.id !== id || !Array.isArray(meta.memberIds)) throw new Error('Invalid room metadata');
    const defaults = { ...roomDefaults, roster: defaultRoster(meta.memberIds, meta.chair), guests: [] };
    return {
      ...(meta.schema === 1 ? { ...meta, ...defaults } : { ...defaults, ...meta }),
      allowMemberWrite: meta.allowMemberWrite !== false,
      approvalTier: meta.approvalTier === 'full' ? 'full' : 'auto',
      autoReview: meta.autoReview === true, autoMerge: meta.autoMerge === true,
      discussion: meta.schema === 2 && meta.discussion === true,
      discussionMaxRounds: meta.discussionMaxRounds ?? roomDefaults.discussionMaxRounds,
    };
  }

  function list() {
    const directory = path('rooms');
    if (!lstatSync(directory, { throwIfNoEntry: false })) return [];
    return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
      if (!roomIdPattern.test(entry.name) || !entry.isDirectory()) return [];
      try { return [room(entry.name)]; }
      catch (error) { if (error.code === 'ROOM_NOT_FOUND' || error.code === 'INVALID_PATH') return []; throw error; }
    }).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
  }

  function roomActivity(id) {
    try {
      const info = lstatSync(path('rooms', id, 'events.jsonl'), { throwIfNoEntry: false });
      return info?.isFile() && info.nlink === 1 ? info.mtimeMs : undefined;
    } catch (error) {
      if (error.code === 'INVALID_PATH') return undefined;
      throw error;
    }
  }

  function create(fields) {
    const id = `r_${randomUUID().replaceAll('-', '')}`;
    const meta = { schema: 1, id, ...fields, archived: false, createdAt: at() };
    const events = path('rooms', id, 'events.jsonl');
    mkdirSync(dirname(events), { recursive: true });
    closeSync(openSync(events, 'wx', 0o600));
    writeJSON(path('rooms', id, 'meta.json'), meta);
    return room(id);
  }

  function update(meta) {
    writeJSON(path('rooms', meta.id, 'meta.json'), meta);
  }

  function remove({ id, project }) {
    const directory = path('rooms', id);
    const entries = readdirSync(directory).filter(name => name !== 'meta.json').map(name => path('rooms', id, name));
    const sessions = path('sessions');
    const prefix = `s_${id.slice(2)}_`;
    const files = lstatSync(sessions, { throwIfNoEntry: false }) ? readdirSync(sessions).filter(name => (
      name.startsWith(prefix) && name.endsWith('.json') && memberIdPattern.test(name.slice(prefix.length, -5))
    )).map(name => path('sessions', name)) : [];
    for (const file of files) regularFile(file);

    const deletion = { roomId: id, project, action: 'delete' };
    audit({ ...deletion, result: 'requested' });
    // Keep the metadata until the payload is gone so a failed cleanup can be retried.
    for (const file of files) rmSync(file, { force: true });
    for (const entry of entries) rmSync(entry, { recursive: true, force: true, maxRetries: 2 });
    removeRoomUploads(resolve(dataRoot), id);
    withUploads(db => db.prepare('DELETE FROM room_uploads WHERE room_id = ?').run(id));
    rmSync(directory, { recursive: true, force: true, maxRetries: 2 });

    const current = states.get(id);
    states.delete(id);
    if (current) {
      for (const subscriber of current.subscribers) subscriber.close(id);
      current.subscribers.clear();
    }
    audit({ ...deletion, result: 'deleted' });
  }

  function state(id) {
    if (states.has(id)) return states.get(id);
    const current = {
      events: [], messages: [], statuses: new Map(), subscribers: new Set(),
      receipts: new Map(), actions: new Map(), changes: new Map(), dispatches: new Map(),
    };
    for (const event of readEvents(path('rooms', id, 'events.jsonl'))) applyEvent(current, event);
    const interrupted = [];
    const recoveredReviews = [];
    for (let record of roomChanges(id)) {
      const wasInterrupted = ['reviewing', 'verifying'].includes(record.status);
      if (record.status === 'preparing') {
        record = { ...record, status: 'stale', cleanupPending: true, updatedAt: at() };
        saveChange(record);
      } else if (record.status === 'awaiting' && !lstatSync(record.worktreePath, { throwIfNoEntry: false })) {
        record = { ...record, status: 'stale', updatedAt: at() };
        saveChange(record);
      } else if (record.status === 'reviewing') {
        record = { ...record, status: 'awaiting', updatedAt: at(),
          review: { round: 0, reviewerId: null, verdict: null, blockers: [], at: at(), ...record.review,
            reason: '服务重启，审核或返修已中断，等待人工确认' } };
        saveChange(record);
      } else if (record.status === 'verifying') {
        record = { ...record, status: 'awaiting', updatedAt: at(), autoMergeReason: '服务重启，验证已中断，等待人工确认' };
        saveChange(record);
      }
      const { projectRoot, worktreePath, patchSha256, appliedFingerprint, cleanupPending, ...summary } = record;
      if (wasInterrupted) recoveredReviews.push({ type: 'change', ...summary });
      if (cleanupPending) interrupted.push(record);
      current.changes.set(record.changeId, { ...current.changes.get(record.changeId), ...summary });
    }
    if (current.relay?.status === 'running') {
      current.relay = { ...current.relay, status: 'awaiting-user', reason: 'restarted', pendingWave: undefined };
    }
    states.set(id, current);
    cancelInterject(id, 'restarted', '服务已重启');
    if (recoveredReviews.length) log(id, recoveredReviews);
    if (recoverChange && interrupted.length) {
      current.changeRecovery = (async () => {
        for (const record of interrupted) {
          try { await recoverChange(record); }
          catch { /* Keep cleanupPending for the next restart or room deletion. */ }
        }
      })();
    }
    return current;
  }

  function log(id, entries) {
    const current = state(id);
    const events = entries.map((entry, index) => ({ ...entry, seq: current.events.length + index + 1, at: at() }));
    appendLines(path('rooms', id, 'events.jsonl'), events);
    for (const event of events) applyEvent(current, event);
    for (const event of events) {
      for (const subscriber of current.subscribers) subscriber.send(event);
    }
    return events;
  }

  function cancelInterject(id, reason, detail) {
    const pending = state(id).interjectQueue;
    if (!pending) return;
    log(id, [
      { type: 'interject-queue', refSeq: pending.seq, status: 'cancelled', reason },
      { type: 'message', role: 'system', kind: 'status', replyTo: `m_${pending.seq}`, text: `排队插话已取消 · ${detail}` },
    ]);
    return pending;
  }

  const sessionId = (roomId, memberId) => `s_${roomId.slice(2)}_${memberId}`;
  const sessionPath = (roomId, memberId) => path('sessions', `${sessionId(roomId, memberId)}.json`);
  const session = (roomId, memberId, mode = 'chat') => mode === 'chat' ? readJSON(sessionPath(roomId, memberId)) : undefined;
  function saveSession(roomId, memberId, value, mode = 'chat') {
    if (mode !== 'chat') return;
    writeJSON(sessionPath(roomId, memberId), { schema: 1, id: sessionId(roomId, memberId), roomId, memberId, ...value });
  }

  function audit({ roomId, memberId, project, action, argvSanitized = [], result }) {
    appendLines(path('audit.jsonl'), [{ at: at(), roomId, memberId, project, action, argvSanitized, result }]);
  }

  return { config, saveSettings, provider, saveProvider, room, list, create, update, remove, state, log, cancelInterject, session, saveSession, sessionId, audit, at,
    change, changePath, saveChange, roomChanges, onChangeRecovery(handler) { recoverChange = handler; },
    dailyDispatches: id => state(id).dispatches.get(at().slice(0, 10)) ?? 0,
    saveConfig: (name, value) => writeJSON(path(name), value),
    roomActivity, saveUpload, upload,
    dataRoot: root,
  };
}
