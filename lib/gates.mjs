import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const DEFAULT_CHANNELS = Object.freeze({ codex: true, 'codex-gala': true, 'claude-gala': true, 'claude-me': true, deepseek: true });
export const MODEL_CHANNELS = Object.freeze(Object.keys(DEFAULT_CHANNELS));
const DEFAULT_DATA_ROOT = fileURLToPath(new URL('../data/', import.meta.url));
const DEFAULT_TTL_SECONDS = 600;

export class GateError extends Error {
  constructor(statusCode, code, message) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

function requireChannel(channel) {
  if (!MODEL_CHANNELS.includes(channel)) throw new GateError(404, 'unknown_channel', '通道不存在');
}

const validRevision = value => Number.isSafeInteger(value) && value >= 0;
const corrupted = () => ({ status: 'corrupted', schema: 1, revision: null, updatedAt: null, channels: null });

function readConfig(file) {
  const raw = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  if (raw?.schema !== 1 || !validRevision(raw.revision)
    || typeof raw.updatedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(raw.updatedAt) || !Number.isFinite(Date.parse(raw.updatedAt))
    || !raw.channels || Object.keys(raw.channels).length !== MODEL_CHANNELS.length
    || !MODEL_CHANNELS.every(channel => typeof raw.channels[channel] === 'boolean')) return corrupted();
  return { status: 'ok', schema: 1, revision: raw.revision, updatedAt: raw.updatedAt, channels: raw.channels };
}

function writeConfig(file, config, initialize = false) {
  const temp = `${file}.${randomUUID()}.tmp`;
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (initialize) {
      // Publish the fully written default only if the destination is still absent.
      try { linkSync(temp, file); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    } else {
      renameSync(temp, file);
    }
  } finally {
    rmSync(temp, { force: true });
  }
}

const schema = `
  CREATE TABLE IF NOT EXISTS gate_overrides (
    id TEXT PRIMARY KEY,
    channel TEXT NOT NULL,
    project TEXT,
    task TEXT,
    issuedAt INTEGER NOT NULL,
    expiresAt INTEGER NOT NULL,
    consumedAt TEXT
  );
  CREATE INDEX IF NOT EXISTS gate_overrides_pending ON gate_overrides(channel, expiresAt) WHERE consumedAt IS NULL;
  CREATE TABLE IF NOT EXISTS gate_audit (
    requestId TEXT NOT NULL,
    channel TEXT NOT NULL,
    entrypoint TEXT NOT NULL,
    revision INTEGER,
    decision TEXT NOT NULL,
    reason TEXT NOT NULL,
    at TEXT NOT NULL
  );`;

function audit(db, { requestId, channel, entrypoint, revision, decision, reason, at }) {
  db.prepare('INSERT INTO gate_audit (requestId, channel, entrypoint, revision, decision, reason, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(requestId, channel, entrypoint, revision, decision, reason, at);
}

function identifier(value, label, maxLength) {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength || /[\x00-\x1f\x7f]/.test(value)) {
    throw new GateError(400, 'invalid_input', `${label}无效`);
  }
  return value.trim();
}

export function createGateStore({ dataRoot = process.env.AGENT_DIALOGUE_DATA || DEFAULT_DATA_ROOT, now = Date.now } = {}) {
  const configFile = join(dataRoot, 'model-gates.json');
  const dbFile = join(dataRoot, 'gate-overrides.sqlite');

  function getState() {
    try {
      return readConfig(configFile);
    } catch (error) {
      if (error.code !== 'ENOENT') return corrupted();
      try {
        mkdirSync(dataRoot, { recursive: true });
        writeConfig(configFile, { schema: 1, revision: 1, updatedAt: new Date(now()).toISOString(), channels: DEFAULT_CHANNELS }, true);
        return readConfig(configFile);
      } catch {
        return corrupted();
      }
    }
  }

  function transaction(operation) {
    let db;
    try {
      mkdirSync(dataRoot, { recursive: true });
      db = new DatabaseSync(dbFile);
      db.exec('PRAGMA busy_timeout = 3000; BEGIN IMMEDIATE;');
      db.exec(schema);
      const value = operation(db);
      db.exec('COMMIT');
      return value;
    } catch (error) {
      if (error instanceof GateError) throw error;
      throw new GateError(503, 'storage_unavailable', '门禁存储暂不可用');
    } finally {
      // Closing an uncommitted connection also rolls back any ticket changes and audit inserts.
      db?.close();
    }
  }

  function requireState(expectedRevision) {
    const state = getState();
    if (state.status === 'corrupted') throw new GateError(503, 'corrupted', '门禁配置故障');
    if (expectedRevision !== undefined && expectedRevision !== state.revision) {
      throw new GateError(409, 'revision_conflict', '门禁状态已更新，请刷新后重试');
    }
    return state;
  }

  function setChannel(channel, { enabled, expectedRevision }) {
    requireChannel(channel);
    if (typeof enabled !== 'boolean' || !validRevision(expectedRevision)) {
      throw new GateError(400, 'invalid_input', '需要布尔开关值和当前版本');
    }
    // Use the same interprocess write lock for configuration updates and launch decisions.
    return transaction(() => {
      const { status, ...config } = requireState(expectedRevision);
      if (config.channels[channel] === enabled) return { status, ...config };
      const revision = config.revision + 1;
      if (!validRevision(revision)) throw new GateError(503, 'storage_unavailable', '门禁版本无法继续更新');
      const next = { ...config, revision, updatedAt: new Date(now()).toISOString(), channels: { ...config.channels, [channel]: enabled } };
      writeConfig(configFile, next);
      return { status, ...next };
    });
  }

  function issueOverride(channel, { scope, project, task, ttlSeconds = DEFAULT_TTL_SECONDS, expectedRevision } = {}) {
    requireChannel(channel);
    const resolvedScope = scope === undefined ? (project === undefined && task === undefined ? 'next' : 'task') : scope;
    if (!['next', 'task'].includes(resolvedScope) || (resolvedScope === 'next' && (project !== undefined || task !== undefined))
      || !Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 3600
      || (expectedRevision !== undefined && !validRevision(expectedRevision))) {
      throw new GateError(400, 'invalid_input', '临时放行范围、有效期或版本无效');
    }
    const projectId = resolvedScope === 'task' ? identifier(project, '项目', 512) : null;
    const taskId = resolvedScope === 'task' ? identifier(task, '任务', 256) : null;
    return transaction(db => {
      const { revision } = requireState(expectedRevision);
      const ticket = randomUUID(), issuedAt = now(), expiresAt = issuedAt + ttlSeconds * 1000;
      db.prepare('INSERT INTO gate_overrides (id, channel, project, task, issuedAt, expiresAt) VALUES (?, ?, ?, ?, ?, ?)')
        .run(ticket, channel, projectId, taskId, issuedAt, expiresAt);
      audit(db, { requestId: randomUUID(), channel, entrypoint: 'model-gates/temp-allow', revision,
        decision: 'issued', reason: resolvedScope, at: new Date(issuedAt).toISOString() });
      return { ticket, channel, scope: resolvedScope, project: projectId, task: taskId, expiresAt: new Date(expiresAt).toISOString(), revision };
    });
  }

  function authorizeLaunch({ channel, entrypoint, requestId = randomUUID(), project, task, ticket }) {
    requireChannel(channel);
    const source = identifier(entrypoint, '调用入口', 128), id = identifier(requestId, '请求标识', 128);
    const projectId = project == null ? null : identifier(project, '项目', 512);
    const taskId = task == null ? null : identifier(task, '任务', 256);
    const ticketId = ticket == null ? null : identifier(ticket, '票据', 128);
    return transaction(db => {
      const state = getState(), timestamp = now(), at = new Date(timestamp).toISOString();
      let decision = 'deny', reason = 'channel_disabled';
      if (state.status === 'corrupted') {
        reason = 'corrupted';
      } else if (state.channels[channel]) {
        decision = 'allow';
        reason = 'channel_enabled';
      } else {
        const consumed = db.prepare(`UPDATE gate_overrides SET consumedAt = ? WHERE id = (
          SELECT id FROM gate_overrides
          WHERE channel = ? AND consumedAt IS NULL AND expiresAt > ?
            AND (? IS NULL OR id = ?) AND (project IS NULL OR (project = ? AND task = ?))
          ORDER BY project IS NULL, issuedAt, rowid LIMIT 1
        )`).run(at, channel, timestamp, ticketId, ticketId, projectId, taskId);
        if (consumed.changes === 1) {
          decision = 'allow';
          reason = 'temporary_allow';
        } else if (ticketId !== null) {
          reason = 'override_unavailable';
        }
      }
      const result = { requestId: id, channel, entrypoint: source, revision: state.revision, decision, reason, at };
      audit(db, result);
      return { ...result, allowed: decision === 'allow' };
    });
  }

  // The launcher calls this at dispatch time. A failed start cannot refund a spent ticket.
  async function launch(request, start) {
    if (typeof start !== 'function') throw new TypeError('A launch callback is required');
    const decision = authorizeLaunch(request);
    if (!decision.allowed) return decision;
    return { ...decision, result: await start(decision) };
  }

  return { getState, setChannel, issueOverride, authorizeLaunch, launch };
}
