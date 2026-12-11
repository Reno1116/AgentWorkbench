import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { redact } from './records.mjs';

// Read-only aggregation: groups recorded calls by the caller's own session and overlays stage checkpoints.
export const WORKFLOW_STAGES = [
  { id: 1, key: 'requirements', title: '理需求', shortTitle: '1理需求' },
  { id: 2, key: 'design', title: '搭框架与会诊', shortTitle: '2搭框架' },
  { id: 3, key: 'approval', title: '等拍板', shortTitle: '3等拍板' },
  { id: 4, key: 'execute', title: '分流执行', shortTitle: '4执行' },
  { id: 5, key: 'review', title: '跨厂终审与自测', shortTitle: '5终审' },
  { id: 6, key: 'deliver', title: '合入与交付', shortTitle: '6交付' }
];
export const CHECKPOINT_STALE_MS = 30 * 60 * 1000;
const STAGE_STATUSES = ['active', 'waiting_user', 'done', 'blocked'];
const UNKNOWN_CALLER = '调用方未记录';

const text = value => typeof value === 'string' && value.trim() ? value : null;
const time = value => { const n = typeof value === 'string' ? Date.parse(value) : NaN; return Number.isFinite(n) ? n : null; };
const isoOf = value => { const n = time(value); return n === null ? null : new Date(n).toISOString(); };
const validStage = value => Number.isInteger(value) && value >= 1 && value <= 6;

export function readCheckpoints(dataRoot) {
  const folder = join(dataRoot, 'workflows');
  if (!existsSync(folder)) return { checkpoints: [], errors: [], error: null };
  const bySession = new Map(), errors = [];
  let files;
  try { files = readdirSync(folder).filter(name => name.endsWith('.json')).sort(); }
  catch (error) { return { checkpoints: [], errors: [`读取失败：${error.message}`], error: `读取失败：${error.message}` }; }
  for (const file of files) {
    try {
      const raw = JSON.parse(readFileSync(join(folder, file), 'utf8').replace(/^﻿/, ''));
      if (!raw || typeof raw !== 'object' || raw.schema !== 1 || typeof raw.sessionId !== 'string' || !raw.sessionId.trim()
        || !validStage(raw.stage) || !STAGE_STATUSES.includes(raw.stageStatus)) throw new Error('不支持的打点格式');
      // Copy only the documented fields; malformed history entries are skipped, not trusted.
      const history = (Array.isArray(raw.history) ? raw.history : []).flatMap(entry => {
        if (!entry || typeof entry !== 'object' || !validStage(entry.stage) || !STAGE_STATUSES.includes(entry.status)) return [];
        const at = isoOf(entry.at);
        return at ? [{ stage: entry.stage, status: entry.status, summary: text(entry.summary), at }] : [];
      }).sort((a, b) => a.at.localeCompare(b.at));
      const checkpoint = { sessionId: raw.sessionId.trim(), caller: text(raw.caller), title: text(raw.title), project: text(raw.project),
        stage: raw.stage, stageStatus: raw.stageStatus, summary: text(raw.summary),
        startedAt: isoOf(raw.startedAt), updatedAt: isoOf(raw.updatedAt), history };
      const previous = bySession.get(checkpoint.sessionId);
      if (!previous || (checkpoint.updatedAt || '') >= (previous.updatedAt || '')) bySession.set(checkpoint.sessionId, checkpoint);
    } catch (error) { errors.push(`${file}：${error.message}`); }
  }
  return { checkpoints: [...bySession.values()], errors, error: errors.length ? errors.join('；') : null };
}

function stageIdFor(startedAt, checkpoint) {
  // Only an explicit checkpoint time window links a call to a stage; nothing is inferred from wording.
  if (!checkpoint) return null;
  const started = time(startedAt);
  if (started === null) return null;
  const marks = checkpoint.history.length ? checkpoint.history
    : checkpoint.updatedAt ? [{ stage: checkpoint.stage, at: checkpoint.updatedAt }] : [];
  let stage = null;
  for (const mark of marks) { if (time(mark.at) <= started) stage = mark.stage; else break; }
  return stage;
}

function toNode(conversation, checkpoint = null) {
  return {
    id: conversation.id, conversationId: conversation.id, title: conversation.title ?? null,
    worker: conversation.worker ?? null, workerLabel: conversation.workerLabel ?? conversation.worker ?? null,
    caller: conversation.caller ?? UNKNOWN_CALLER, status: conversation.status ?? 'unknown', statusLabel: conversation.statusLabel ?? null,
    origin: conversation.origin ?? null, project: conversation.project ?? null,
    startedAt: conversation.startedAt ?? null, updatedAt: conversation.updatedAt ?? null,
    rounds: conversation.rounds ?? 0, messageCount: conversation.messageCount ?? 0, preview: conversation.preview ?? '',
    replyPreview: conversation.replyPreview ?? '',
    relatedId: conversation.relatedId ?? null, hasParent: Boolean(conversation.hasParent ?? conversation.relatedId),
    outcome: conversation.outcome ?? null, outcomeReason: conversation.outcomeReason ?? null,
    stageId: stageIdFor(conversation.startedAt, checkpoint)
  };
}

function buildStages(checkpoint) {
  return WORKFLOW_STAGES.map(stage => {
    const entries = checkpoint.history.filter(entry => entry.stage === stage.id), last = entries.at(-1);
    const current = stage.id === checkpoint.stage;
    return { ...stage,
      status: stage.id < checkpoint.stage ? 'done' : current ? checkpoint.stageStatus : 'pending',
      summary: current ? checkpoint.summary ?? last?.summary ?? null : last?.summary ?? null,
      updatedAt: current ? checkpoint.updatedAt ?? last?.at ?? null : last?.at ?? null };
  });
}

function describe(nodes, checkpoint, stale) {
  const of = status => nodes.filter(node => node.status === status);
  const name = node => `${node.workerLabel ?? node.worker ?? '模型'}「${node.title ?? '未命名任务'}」`;
  const stageTitle = checkpoint ? WORKFLOW_STAGES[checkpoint.stage - 1].title : null;
  const stageName = checkpoint ? `阶段 ${checkpoint.stage} · ${stageTitle}` : null;
  const running = of('running'), failed = of('error'), returned = of('returned');
  if (running.length) return { code: 'running', label: '模型执行中',
    detail: running.length === 1 ? `${name(running[0])} 正在执行` : `${running.length} 个模型任务正在执行，最近：${name(running.at(-1))}` };
  const settledDone = checkpoint?.stage === 6 && checkpoint?.stageStatus === 'done';
  const checkpointAt = time(checkpoint?.updatedAt);
  const activeFailed = settledDone && checkpointAt !== null
    ? failed.filter(node => { const t = time(node.updatedAt) ?? time(node.startedAt); return t !== null && t > checkpointAt; })
    : failed;
  if (activeFailed.length || checkpoint?.stageStatus === 'blocked') return { code: 'blocked', label: '异常 / 阻塞',
    detail: checkpoint?.stageStatus === 'blocked' ? checkpoint.summary ?? `${stageName} 已标记为阻塞`
      : `${name(activeFailed.at(-1))} 出现异常${activeFailed.length > 1 ? `（共 ${activeFailed.length} 个）` : ''}` };
  if (checkpoint?.stageStatus === 'waiting_user') return { code: 'waiting_user', label: '等待你拍板', detail: checkpoint.summary ?? `${stageName} 等待你确认` };
  if (checkpoint?.stageStatus === 'active') return { code: 'active', label: '阶段 ' + checkpoint.stage + ' · ' + stageTitle,
    detail: stale ? `超过 30 分钟没有新的阶段打点或执行中的调用，进度可能已停滞${checkpoint.summary ? `；上次说明：${checkpoint.summary}` : ''}`
      : checkpoint.summary ?? `${stageName} 进行中` };
  if (checkpoint?.stageStatus === 'done') return { code: 'done', label: '已完成', detail: checkpoint.summary ?? `${stageName} 已完成` };
  const pendingBroco = returned.filter(node => node.origin === 'broco');
  if (pendingBroco.length) return { code: 'returned', label: '回复待验收',
    detail: pendingBroco.length === 1 ? `${name(pendingBroco[0])} 已返回，等待验收` : `${pendingBroco.length} 个回复已返回，等待验收` };
  if (nodes.length && nodes.every(node => node.status === 'accepted')) return { code: 'done', label: '已完成', detail: `${nodes.length} 个调用均已验收` };
  if (returned.length) return { code: 'replied', label: '已回复',
    detail: returned.length === 1 ? `${name(returned[0])} 已返回` : `${returned.length} 个直接讨论已返回` };
  return { code: 'idle', label: '已记录', detail: nodes.length ? `已记录 ${nodes.length} 个调用，当前没有执行中的任务` : '尚无模型调用记录' };
}

const byStart = (a, b) => (a.startedAt || '').localeCompare(b.startedAt || '') || String(a.id).localeCompare(String(b.id));
const byUpdateDesc = (a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || '') || String(a.id).localeCompare(String(b.id));
const projectTitle = project => {
  if (!project) return '未标注项目（独立记录）';
  const parts = project.split(/[\\/]+/).filter(Boolean);
  return parts.at(-1) || project;
};

export function buildWorkflows({ conversations = [], dataRoot, now = () => Date.now() } = {}) {
  const { checkpoints, errors } = dataRoot ? readCheckpoints(dataRoot) : { checkpoints: [], errors: [] };
  const sessions = new Map(), standalone = [], archiveGroups = new Map();
  const session = id => { if (!sessions.has(id)) sessions.set(id, { conversations: [], checkpoint: null }); return sessions.get(id); };
  for (const conversation of Array.isArray(conversations) ? conversations : []) {
    if (!conversation || typeof conversation !== 'object') continue;
    const sessionId = text(conversation.callerSessionId)?.trim();
    // Without a recorded caller session there is no evidence of membership: never merge by time or title.
    if (sessionId) { session(sessionId).conversations.push(conversation); continue; }
    const node = toNode(conversation);
    standalone.push(node);
    const key = node.project ? node.project.trim().toLowerCase() : '__none__';
    if (!archiveGroups.has(key)) archiveGroups.set(key, { project: node.project || null, nodes: [] });
    archiveGroups.get(key).nodes.push(node);
  }
  for (const checkpoint of checkpoints) session(checkpoint.sessionId).checkpoint = checkpoint;
  const timestamp = now();
  const workflows = [...sessions].map(([sessionId, { conversations: members, checkpoint }]) => {
    const nodes = members.map(member => toNode(member, checkpoint)).sort(byStart);
    const id = `session:${sessionId}`, ids = new Set(nodes.map(node => node.id));
    const caller = checkpoint?.caller ?? nodes.find(node => node.caller && node.caller !== UNKNOWN_CALLER)?.caller ?? UNKNOWN_CALLER;
    const times = [checkpoint?.startedAt, checkpoint?.updatedAt, ...nodes.flatMap(node => [node.startedAt, node.updatedAt])].map(time).filter(value => value !== null);
    const busy = nodes.some(node => node.status === 'running' || node.status === 'queued');
    const checkpointTime = time(checkpoint?.updatedAt);
    const checkpointStale = Boolean(checkpoint && checkpoint.stageStatus === 'active' && checkpointTime !== null
      && timestamp - checkpointTime > CHECKPOINT_STALE_MS && !busy);
    const edges = nodes.map(node => ({ from: id, to: node.id, kind: 'dispatch', label: '派单' }));
    for (const node of nodes) if (node.relatedId && node.relatedId !== node.id && ids.has(node.relatedId)) edges.push({ from: node.relatedId, to: node.id, kind: 'review', label: '审查' });
    return {
      id, sessionId, caller,
      title: checkpoint?.title ?? nodes.find(node => node.title)?.title ?? '未命名工作流',
      project: checkpoint?.project ?? nodes.find(node => node.project)?.project ?? null,
      mode: checkpoint ? '6-stage' : 'call-chain',
      startedAt: times.length ? new Date(Math.min(...times)).toISOString() : null,
      updatedAt: times.length ? new Date(Math.max(...times)).toISOString() : null,
      participants: [...new Set([caller, ...nodes.map(node => node.worker)].filter(Boolean))],
      checkpointUpdatedAt: checkpoint?.updatedAt || null, checkpointStale,
      currentStage: checkpoint?.stage ?? null, stageStatus: checkpoint?.stageStatus ?? null,
      currentState: describe(nodes, checkpoint, checkpointStale),
      stages: checkpoint ? buildStages(checkpoint) : null, nodes, edges
    };
  }).sort(byUpdateDesc);
  const projectArchives = [...archiveGroups].map(([key, group]) => {
    const nodes = [...group.nodes].sort(byStart), id = `archive:${key}`, ids = new Set(nodes.map(n => n.id));
    const callers = [...new Set(nodes.map(n => n.caller).filter(c => c && c !== UNKNOWN_CALLER))];
    const caller = callers.length === 1 ? callers[0] : '多入口归档';
    const times = nodes.flatMap(n => [n.startedAt, n.updatedAt]).map(time).filter(v => v !== null);
    const edges = nodes.map(n => ({ from: id, to: n.id, kind: 'dispatch', label: '归档' }));
    for (const n of nodes) if (n.relatedId && n.relatedId !== n.id && ids.has(n.relatedId)) edges.push({ from: n.relatedId, to: n.id, kind: 'review', label: '审查' });
    return {
      id, sessionId: null, caller, title: projectTitle(group.project), project: group.project,
      mode: 'project-archive',
      startedAt: times.length ? new Date(Math.min(...times)).toISOString() : null,
      updatedAt: times.length ? new Date(Math.max(...times)).toISOString() : null,
      participants: [...new Set([...callers, ...nodes.map(n => n.worker)].filter(Boolean))],
      checkpointUpdatedAt: null, checkpointStale: false, currentStage: null, stageStatus: null,
      currentState: describe(nodes, null, false), stages: null, nodes, edges
    };
  }).sort(byUpdateDesc);
  standalone.sort(byUpdateDesc);
  return redact({ app: 'agent-dialogue', updatedAt: new Date(timestamp).toISOString(), stages: WORKFLOW_STAGES, workflows, projectArchives, standalone,
    checkpointSource: { id: 'workflows', name: '阶段打点', status: errors.length ? 'error' : 'ok',
      detail: errors.length ? errors.join('；') : `已读取 ${checkpoints.length} 份阶段打点` } });
}
