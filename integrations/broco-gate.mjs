import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createGateStore } from '../lib/gates.mjs';

const dataRoot = resolve(process.env.AGENT_DIALOGUE_DATA || fileURLToPath(new URL('../data/', import.meta.url)));
const gates = createGateStore({ dataRoot });

export function brocoChannel(worker, model) {
  if (worker === 'codex') return model?.startsWith('ccs-gala/') ? 'codex-gala' : 'codex';
  if (worker === 'custom:deepseek') return 'deepseek';
  return null;
}

function identity(value, limit) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || /[\x00-\x1f\x7f]/.test(value)) return null;
  return value.trim();
}

function request(channel, entrypoint, project, task, requestId = randomUUID()) {
  return { channel, entrypoint, project: identity(project, 512), task: identity(task, 256), requestId };
}

function authorize(input) {
  try {
    return gates.authorizeLaunch(input);
  } catch {
    return { ...input, allowed: false, reason: 'storage_unavailable' };
  }
}

function ensureAllowed({ channel, allowed, reason, requestId }) {
  if (allowed) return;
  const repair = reason === 'corrupted' || reason === 'storage_unavailable' ? '请先恢复门禁配置或存储。' : '';
  throw new Error(`[AgentDialogue gate] channel=${channel} reason=${reason} request=${requestId}。${repair}可在协作对话的对应通道点击「临时放行 · 仅下一次」后重试。`);
}

function hasPendingOverride({ channel, project, task }) {
  const path = join(dataRoot, 'gate-overrides.sqlite');
  if (!existsSync(path)) return false;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 3000');
    return Boolean(db.prepare(`SELECT 1 FROM gate_overrides
      WHERE channel = ? AND consumedAt IS NULL AND expiresAt > ?
      AND (project IS NULL OR (project = ? AND task = ?)) LIMIT 1`)
      .get(channel, Date.now(), project, task));
  } finally {
    db.close();
  }
}

// broco has already selected its worker and model. Keep a pending ticket for the
// actual start, including when a request spends time in the queue.
export function requireBrocoAdmission({ worker, model, project, task }) {
  const channel = brocoChannel(worker, model);
  if (!channel) return true;
  const input = request(channel, 'broco/admission', project, task);
  const state = gates.getState();
  if (state.status === 'ok') {
    if (state.channels[channel]) return true;
    let pending;
    try {
      pending = hasPendingOverride(input);
    } catch {
      ensureAllowed({ ...input, reason: 'storage_unavailable' });
    }
    // A one-shot approval is spent on a fresh turn, never by steering a running turn.
    if (pending) return false;
  }
  ensureAllowed({ ...input, reason: state.status === 'ok' ? 'channel_disabled' : 'corrupted' });
}

export function requireBrocoLaunch({ worker, model, project, task }) {
  const channel = brocoChannel(worker, model);
  if (channel) ensureAllowed(authorize(request(channel, 'broco/launch', project, task)));
}

// Encode UTF-8 metadata for the Windows PowerShell 5.1 native pipe.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const metadata = Buffer.from(readFileSync(0, 'ascii').trim(), 'base64').toString('utf8');
  const { channel, entrypoint, project, task, requestId } = JSON.parse(metadata);
  const result = authorize(request(channel, entrypoint, project, task, requestId));
  process.stdout.write(JSON.stringify({ allowed: result.allowed, reason: result.reason }));
}
