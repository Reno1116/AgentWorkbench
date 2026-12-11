import { randomUUID } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MODEL_CHANNELS } from './gates.mjs';
import { ACCOUNT_META, decimal } from './quotas.mjs';
import { cleanSnippet, redact } from './records.mjs';

const DEFAULT_RUNS_DIR = '';
const RUN_UNKNOWN_LABEL = '执行状态待核实';
const QUOTA_THRESHOLD = 15;
const CRITICAL_THRESHOLD = 5;
const taskStages = new Map([
  ['running', 4], ['dispatching', 4], ['waiting', 4], ['rework', 4], ['verifying', 5], ['reviewing', 5]
]);
const terminalTaskStates = new Set(['passed', 'blocked', 'failed', 'stopped']);
const runOutcomes = new Map([
  ['done', 'passed'], ['completed', 'passed'], ['passed', 'passed'], ['failed_or_blocked', 'failed_or_blocked'],
  ['failed', 'failed'], ['blocked', 'blocked'], ['stopped', 'stopped']
]);

const array = value => Array.isArray(value) ? value : [];
const isRecord = value => value && typeof value === 'object' && !Array.isArray(value);
const id = value => typeof value === 'string' && /^[A-Za-z0-9_-]+$/.test(value) ? value : null;
const iso = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value))
  ? new Date(value).toISOString() : null;
const nonnegativeInteger = value => Number.isSafeInteger(value) && value >= 0;
const shortText = (value, length) => cleanSnippet(redact(value), length);

function taskCounts(tasks, reported) {
  if (!tasks) {
    if (!isRecord(reported)) return null;
    const fields = ['total', 'pending', 'running', 'passed', 'blocked', 'failed', 'stopped', 'unknown'];
    const counts = Object.fromEntries(fields.filter(key => nonnegativeInteger(reported[key])).map(key => [key, reported[key]]));
    return Object.keys(counts).length ? counts : null;
  }
  const records = Object.values(tasks);
  const counts = { total: records.length, pending: 0, running: 0, passed: 0, blocked: 0, failed: 0, stopped: 0, unknown: 0 };
  for (const record of records) {
    const status = record?.status;
    if (taskStages.has(status)) counts.running++;
    else if (status === 'pending' || terminalTaskStates.has(status)) counts[status]++;
    else counts.unknown++;
  }
  return counts;
}

function runStatus(raw, counts, endedAt) {
  if (raw.live_unknown === true) return 'blocked';
  if (!endedAt) {
    if ((raw.interrupted_at ?? raw.interruptedAt) != null) return 'interrupted';
    return counts?.total > 0 && counts.pending === counts.total ? 'queued' : 'unknown';
  }
  const recorded = raw.status ?? raw.outcome;
  if (recorded != null) return runOutcomes.get(recorded) ?? 'unknown';
  if (!counts?.total) return 'unknown';
  if (counts.stopped) return 'stopped';
  if (counts.failed) return 'failed';
  if (counts.blocked) return 'blocked';
  return counts.passed === counts.total ? 'passed' : 'unknown';
}

function normalizeRun(raw, folder) {
  const tasks = isRecord(raw.tasks) ? raw.tasks : null;
  const counts = taskCounts(tasks, raw.counts);
  const statedTask = raw.currentTask ?? raw.current_task;
  const activeTask = Object.entries(tasks ?? {}).find(([, task]) => taskStages.has(task?.status));
  const currentTask = id(statedTask?.id ?? statedTask) ?? id(activeTask?.[0]);
  const task = (currentTask && tasks && Object.hasOwn(tasks, currentTask) ? tasks[currentTask] : null) ?? statedTask;
  const attempt = task?.attempt ?? raw.attempt;
  const review = task?.reviewStatus ?? task?.review_status ?? raw.reviewStatus ?? raw.review_status
    ?? (task?.review_done === true ? 'passed' : task?.status === 'reviewing' ? 'reviewing' : null);
  const runId = id(raw.plan?.run_id) ?? id(raw.runId ?? raw.run_id) ?? folder;
  const label = counts?.total > 0 && nonnegativeInteger(counts.passed) && counts.passed <= counts.total
    ? `${counts.passed}/${counts.total}` : currentTask ?? runId;
  const endedAt = iso(raw.ended_at ?? raw.endedAt);
  const status = runStatus(raw, counts, endedAt);
  // A recorded task phase provides context without confirming that its worker is still live.
  const taskStage = status === 'unknown' && !endedAt ? taskStages.get(task?.status) ?? null : null;
  const stage = status === 'passed' ? 6 : status === 'queued' ? 'launch' : taskStage;
  const stageStatus = status === 'passed' ? 'done' : stage !== null ? 'active' : status === 'unknown' ? null : 'blocked';
  const eta = raw.live_unknown === true ? '已隔离'
    : status === 'interrupted' ? '已中断' : status === 'queued' ? '未设置' : null;
  return {
    runId, id: runId, label, stage, stageStatus, status,
    updatedAt: iso(raw.updated_at ?? raw.updatedAt),
    deadline: iso(raw.plan?.deadline ?? raw.deadline),
    ...(eta ? { eta } : {}),
    counts,
    currentTask,
    attempt: nonnegativeInteger(attempt) && attempt > 0 ? attempt : null,
    reviewStatus: ['pending', 'running', 'reviewing', 'passed', 'failed', 'blocked', 'stopped', 'unknown'].includes(review) ? review : null
  };
}

export async function readNightshiftRuns(runsDir = process.env.NIGHTSHIFT_RUNS_DIR || DEFAULT_RUNS_DIR) {
  if (!runsDir) return [];
  let folders;
  try { folders = await readdir(runsDir, { withFileTypes: true }); }
  catch { return []; }
  const runs = [];
  for (const entry of folders) {
    if (!entry.isDirectory() || !id(entry.name)) continue;
    const file = join(runsDir, entry.name, 'state.json');
    let found = false;
    try {
      found = (await lstat(file)).isFile();
      if (!found) continue;
      const raw = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
      runs.push(normalizeRun(isRecord(raw) ? raw : {}, entry.name));
    } catch {
      if (found) runs.push(normalizeRun({}, entry.name));
    }
  }
  return runs.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '') || a.runId.localeCompare(b.runId));
}

function runEta(deadline, now) {
  const remaining = Date.parse(deadline) - now;
  if (!Number.isFinite(remaining)) return '未设置';
  if (remaining <= 0) return '已超时';
  const minutes = Math.ceil(remaining / 60_000);
  const hours = Math.floor(minutes / 60), remainder = minutes % 60;
  return hours ? `${hours}h${remainder ? `${remainder}m` : ''}` : `${minutes}m`;
}

function usablePeriods(periods, now) {
  return array(periods).filter(period => period && (!iso(period.resetsAt) || Date.parse(period.resetsAt) > now));
}

function ratio(remaining, limit) {
  return Math.min(100, Math.max(0, remaining * 100 / limit));
}

function quotaRemaining(account, meta, now) {
  if (account?.status !== 'ready') return null;
  let readings;
  if (meta.kind === 'subscription') {
    readings = usablePeriods(account.windows, now).flatMap(({ label, remainingPercent }) =>
      Number.isFinite(remainingPercent) && remainingPercent >= 0 && remainingPercent <= 100 ? [{ percent: remainingPercent, label }] : []);
  } else if (meta.kind === 'budget') {
    const unit = meta.id === 'codex-gala' ? '公司专享额度' : '公司额度';
    readings = usablePeriods(account.budgets, now).flatMap(budget => {
      if (budget.unit && budget.unit !== unit) return [];
      const remaining = decimal(budget.remaining);
      const limit = Number(decimal(budget.limit));
      return remaining === null ? [] : [{ percent: ratio(Number(remaining), limit > 0 ? limit : meta.defaultLimit), label: budget.label }];
    });
  } else {
    const { currency, amount } = meta.balanceReference;
    const balance = array(account.balances).find(item => item?.currency === currency);
    const remaining = decimal(balance?.total);
    readings = remaining === null ? [] : [{ percent: ratio(Number(remaining), amount), label: '人民币余额' }];
  }
  return readings.sort((a, b) => a.percent - b.percent)[0] ?? null;
}

function quotaAlertsFor(quotas, now) {
  const accounts = new Map(array(quotas?.accounts).filter(account => account?.id).map(account => [account.id, account]));
  return MODEL_CHANNELS.map(channel => {
    const meta = ACCOUNT_META.find(account => account.id === channel);
    const reading = quotaRemaining(accounts.get(channel), meta, now);
    const remainingPercent = reading?.percent ?? null;
    const status = remainingPercent === null ? 'unavailable'
      : remainingPercent <= CRITICAL_THRESHOLD ? 'critical' : remainingPercent <= QUOTA_THRESHOLD ? 'low' : 'ok';
    const message = { unavailable: '未获取', critical: '额度即将用尽', low: '额度偏低', ok: '额度充足' }[status];
    return { channel, label: meta.label, status, remainingPercent, thresholdPercent: QUOTA_THRESHOLD,
      period: shortText(reading?.label, 60) || null, message };
  });
}

const finite = value => Number.isFinite(value) ? value : null;
const nonnegative = value => Number.isFinite(value) && value >= 0 ? value : null;
const weatherMetrics = [
  ['solarWind', '太阳风', 'km/s', nonnegative],
  ['protonFlux', '质子通量', 'pfu', nonnegative],
  ['flareClass', '耀斑等级', null, value => typeof value === 'string' && /^[ABCMX](?:\d+(?:\.\d+)?)?$/.test(value) ? value : null],
  ['lunarPhase', '月昼 / 月夜', null, value => value === 'day' ? '月昼' : value === 'night' ? '月夜' : null],
  ['surfaceTemp', '月表温差', '℃', finite],
  ['snr', '链路信噪比', 'dB', finite]
];

function spaceWeatherFor(telemetry) {
  let available = 0;
  const metrics = Object.fromEntries(weatherMetrics.map(([key, label, unit, read]) => {
    const value = read(telemetry?.[key]);
    if (value !== null) available++;
    return [key, { label, unit, value: value ?? (key === 'lunarPhase' ? '未获取' : '—'), status: value === null ? 'unavailable' : 'ready' }];
  }));
  const history = array(telemetry?.history).flatMap(sample => {
    if (typeof sample === 'number') return nonnegative(sample) === null ? [] : [sample];
    const solarWind = nonnegative(sample?.solarWind);
    return solarWind === null ? [] : [{ solarWind }];
  }).slice(-24);
  return { ...metrics, status: available === 0 ? 'unavailable' : available === weatherMetrics.length ? 'ready' : 'partial',
    alert: available > 0 && telemetry?.alert === true, history };
}

const stageTarget = workflow => ({ type: 'stage', workflowId: workflow.id, stage: workflow.currentStage });
const taskTarget = ({ node, workflow }) => ({ type: 'task', workflowId: workflow?.id ?? null,
  stage: node.stageId ?? null, conversationId: node.conversationId });
const stageName = workflow => `「${shortText(workflow.title, 48)}」第 ${workflow.currentStage} 阶段（${workflow.stages[workflow.currentStage - 1].title}）`;
const stageMessages = { blocked: '已受阻', waiting_user: '等待确认', done: '已完成', active: '进行中' };

function summarize(workflows, standalone, runs) {
  const tasks = [...workflows.flatMap(workflow => workflow.nodes.map(node => ({ node, workflow }))), ...standalone.map(node => ({ node }))];
  tasks.sort((a, b) => (b.node.updatedAt ?? b.node.startedAt ?? '').localeCompare(a.node.updatedAt ?? a.node.startedAt ?? ''));
  const running = tasks.filter(({ node }) => node.status === 'running');
  const queued = tasks.filter(({ node }) => node.status === 'queued');
  const active = running[0] ?? queued[0];
  const stages = workflows.filter(workflow => workflow.mode === '6-stage');
  const attention = stages.find(workflow => ['blocked', 'waiting_user'].includes(workflow.stageStatus) || workflow.checkpointStale);
  const stage = attention ?? (active?.workflow?.currentStage ? active.workflow : stages[0]);
  const stalledWorkflows = stages.filter(workflow => workflow.checkpointStale).length;
  const unknownRuns = runs.filter(run => run.status === 'unknown').length;
  const parts = [];
  if (running.length) parts.push(`${running.length} 个模型调用执行中`);
  if (queued.length) parts.push(`${queued.length} 个模型调用排队中`);
  if (!parts.length) parts.push('当前没有执行中的模型调用');
  if (stage) parts.push(`${stageName(stage)}${stageMessages[stage.stageStatus]}`);
  if (stalledWorkflows) parts.push(`${stalledWorkflows} 个工作流超过 30 分钟未更新且无活跃调用`);
  if (unknownRuns) parts.push(`${unknownRuns} 个 auto-run ${RUN_UNKNOWN_LABEL}`);
  const focus = attention ? stageTarget(attention) : active ? taskTarget(active) : stage ? stageTarget(stage) : null;
  return { text: parts.join('，') + '。', activeCalls: running.length, queuedCalls: queued.length, stalledWorkflows,
    stage: stage?.currentStage ?? null, stageStatus: stage?.stageStatus ?? null, target: focus, runs };
}

export function createIntelligence({ now = Date.now } = {}) {
  const episodes = new Map();
  return function buildOverview({ workflowSnapshot, runs = [], quotas, telemetry } = {}) {
    const timestamp = now(), at = new Date(timestamp).toISOString();
    const runSummaries = runs.map(run => ({ ...run, eta: run.eta ?? runEta(run.deadline, timestamp) }));
    const workflows = array(workflowSnapshot?.workflows), standalone = array(workflowSnapshot?.standalone);
    const staged = new Map(workflows.filter(workflow => workflow.mode === '6-stage').map(workflow => [workflow.id, workflow]));
    const quotaAlerts = quotaAlertsFor(quotas, timestamp);
    const alerts = [], active = new Set();
    function observe(type, target, message) {
      const key = JSON.stringify([type, target]);
      const episode = episodes.get(key) ?? { id: randomUUID(), type, target, at };
      episodes.set(key, episode);
      active.add(key);
      alerts.push({ ...episode, message });
    }
    for (const workflow of staged.values()) {
      const target = stageTarget(workflow);
      if (workflow.checkpointStale) observe('stalled', target, `${stageName(workflow)}超过 30 分钟未更新`);
      if (workflow.stageStatus === 'blocked') observe('blocked', target, `${stageName(workflow)}已受阻`);
      if (workflow.stageStatus === 'waiting_user') observe('waiting_user', target, `${stageName(workflow)}等待确认`);
    }
    for (const quota of quotaAlerts) {
      if (quota.status === 'low' || quota.status === 'critical') {
        observe('quota_low', { type: 'quota', channel: quota.channel }, `${quota.label}剩余额度不高于 15%`);
      }
    }
    for (const [key, { type, target }] of episodes) {
      if (active.has(key)) continue;
      if (type === 'quota_low') {
        // A failed or stale reading cannot establish quota recovery.
        if (quotaAlerts.find(quota => quota.channel === target.channel)?.status === 'ok') episodes.delete(key);
      } else {
        const workflow = staged.get(target.workflowId);
        const missingTime = type === 'stalled' && workflow?.currentStage === target.stage && workflow.stageStatus === 'active'
          && !workflow.checkpointUpdatedAt && !workflow.nodes.some(node => node.status === 'running' || node.status === 'queued');
        if (!missingTime && (workflow || workflowSnapshot?.checkpointSource?.status === 'ok')) episodes.delete(key);
      }
    }
    return { summary: summarize(workflows, standalone, runSummaries), alerts, runs: runSummaries, quotaAlerts, spaceWeather: spaceWeatherFor(telemetry) };
  };
}
