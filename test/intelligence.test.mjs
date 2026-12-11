import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createIntelligence, readNightshiftRuns } from '../lib/intelligence.mjs';
import { buildWorkflows, CHECKPOINT_STALE_MS } from '../lib/workflows.mjs';

const since = Date.parse('2026-12-03T00:00:00Z');
const at = offset => new Date(since + offset).toISOString();

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-dialogue-intelligence-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the one-line summary and stage reminder follow the existing 30-minute and activity rules', t => {
  const dataRoot = fixture(t);
  const checkpoints = join(dataRoot, 'workflows');
  mkdirSync(checkpoints);
  const checkpoint = { schema: 1, sessionId: 'thread-1', title: '当前任务', stage: 4, stageStatus: 'active', updatedAt: at(0) };
  const save = patch => writeFileSync(join(checkpoints, 'thread.json'), JSON.stringify({ ...checkpoint, ...patch }));
  save();
  let time = since + CHECKPOINT_STALE_MS;
  const now = () => time;
  const overview = createIntelligence({ now });
  const call = { id: 'call-1', title: '执行子任务', status: 'running', startedAt: at(1), updatedAt: at(2), callerSessionId: 'thread-1' };
  const read = (conversations = []) => overview({ workflowSnapshot: buildWorkflows({ dataRoot, conversations, now }) });
  assert.deepEqual(read().alerts, []);
  time++;
  const stalled = read();
  assert.equal(stalled.summary.stalledWorkflows, 1);
  assert.equal(stalled.summary.stage, 4);
  assert.match(stalled.summary.text, /第 4 阶段.*30 分钟/);
  assert.deepEqual(stalled.summary.target, { type: 'stage', workflowId: 'session:thread-1', stage: 4 });
  assert.equal(stalled.alerts[0].type, 'stalled');
  assert.equal(read().alerts[0].id, stalled.alerts[0].id);
  save({ updatedAt: null });
  assert.deepEqual(read().alerts, []);
  save();
  assert.equal(read().alerts[0].id, stalled.alerts[0].id);

  const running = read([call]);
  assert.equal(running.summary.activeCalls, 1);
  assert.deepEqual(running.summary.target, { type: 'task', workflowId: 'session:thread-1', stage: 4, conversationId: 'call-1' });
  assert.deepEqual(running.alerts, []);
  const queued = read([{ ...call, status: 'queued' }]);
  assert.equal(queued.summary.queuedCalls, 1);
  assert.deepEqual(queued.alerts, []);
  assert.notEqual(read().alerts[0].id, stalled.alerts[0].id);
  assert.equal(read([{ ...call, callerSessionId: null }]).summary.stalledWorkflows, 1, 'unrelated activity cannot clear the reminder');

  save({ stage: 5, stageStatus: 'waiting_user' });
  const waiting = read();
  assert.equal(waiting.alerts[0].type, 'waiting_user');
  assert.match(waiting.summary.text, /第 5 阶段.*等待确认/);
  save({ stage: 5, stageStatus: 'blocked', updatedAt: at(200) });
  const blocked = read();
  assert.equal(blocked.alerts[0].type, 'blocked');
  save({ stage: 6, stageStatus: 'done', updatedAt: at(200) });
  assert.deepEqual(read().alerts, []);
  assert.match(read().summary.text, /第 6 阶段.*已完成/);
});

test('NightShift state is projected to whitelisted fields and incomplete runs stay unknown', async t => {
  const base = fixture(t);
  const deadline = 80 * 60 * 1000;
  assert.deepEqual(await readNightshiftRuns(join(base, 'missing')), []);
  mkdirSync(join(base, 'project-locks'));
  const save = (name, value) => {
    mkdirSync(join(base, name));
    writeFileSync(join(base, name, 'state.json'), typeof value === 'string' ? value : JSON.stringify(value));
  };
  save('review-run', {
    plan: { run_id: 'review-run', deadline: at(deadline), project: 'private-source', tasks: [{ brief_text: 'private-brief' }] },
    updated_at: at(1000), status: 'running',
    tasks: { task1: { status: 'passed', attempt: 1 }, task2: { status: 'reviewing', attempt: 2, results: [{ stdout: 'private-body' }] },
      task3: { status: 'pending' }, task4: { status: 'unrecognized' } },
    quota: { private: 'private-quota' }
  });
  save('completed', { ended_at: at(500), updated_at: at(500), outcome: 'passed', tasks: { task1: { status: 'passed' } } });
  save('partial', '{broken');
  save('bad-status', { ended_at: at(1), status: 'future-status', updatedAt: 'invalid', counts: { total: 1, passed: 1, extra: 'private-counts' } });

  const previous = process.env.NIGHTSHIFT_RUNS_DIR;
  process.env.NIGHTSHIFT_RUNS_DIR = base;
  t.after(() => {
    if (previous === undefined) delete process.env.NIGHTSHIFT_RUNS_DIR;
    else process.env.NIGHTSHIFT_RUNS_DIR = previous;
  });
  const runs = await readNightshiftRuns();
  assert.deepEqual(runs.map(run => [run.runId, run.status]), [['review-run', 'unknown'], ['completed', 'passed'], ['bad-status', 'unknown'], ['partial', 'unknown']]);
  let time = since;
  const overview = createIntelligence({ now: () => time });
  const current = overview({ runs });
  assert.deepEqual(current.summary.runs, current.runs);
  assert.match(current.summary.text, /3 个 auto-run 执行状态待核实/);
  assert.deepEqual(runs[0], {
    runId: 'review-run', id: 'review-run', label: '1/4', stage: 5, stageStatus: 'active',
    status: 'unknown', updatedAt: at(1000), deadline: at(deadline),
    counts: { total: 4, pending: 1, running: 1, passed: 1, blocked: 0, failed: 0, stopped: 0, unknown: 1 },
    currentTask: 'task2', attempt: 2, reviewStatus: 'reviewing'
  });
  assert.equal(current.runs[0].eta, '1h20m');
  assert.deepEqual([current.runs[1].label, current.runs[1].stage, current.runs[1].stageStatus, current.runs[1].eta],
    ['1/1', 6, 'done', '未设置']);
  assert.deepEqual(current.runs[2].counts, { total: 1, passed: 1 });
  assert.equal(current.runs[3].currentTask, null);
  assert.doesNotMatch(JSON.stringify(current), /private-/);
  time = since + deadline;
  assert.equal(overview({ runs }).runs[0].eta, '已超时');
});

test('NightShift publishes queued, interrupted and isolated runs without a live countdown', async t => {
  const base = fixture(t);
  const pending = { task1: { status: 'pending' }, task2: { status: 'pending' } };
  const reviewing = { task1: { status: 'reviewing' }, task2: { status: 'pending' } };
  const cases = [
    ['queued', { tasks: pending }, ['queued', 'launch', 'active', '未设置']],
    ['interrupted', { tasks: pending, interrupted_at: at(0) }, ['interrupted', null, 'blocked', '已中断']],
    ['isolated', { tasks: reviewing, live_unknown: true }, ['blocked', null, 'blocked', '已隔离']],
    ['isolated-after-interrupt', { tasks: reviewing, interrupted_at: at(0), live_unknown: true }, ['blocked', null, 'blocked', '已隔离']],
    ['interrupted-during-review', { tasks: reviewing, interrupted_at: at(0) }, ['interrupted', null, 'blocked', '已中断']],
    ['resumed-passed', { tasks: { task1: { status: 'passed' } }, interrupted_at: at(0), ended_at: at(60_000), outcome: 'passed', deadline: null }, ['passed', 6, 'done', '未设置']],
    ['empty', { tasks: {} }, ['unknown', null, null, '1m']],
    ['ended-blocked', { tasks: pending, ended_at: at(0), outcome: 'blocked', deadline: null }, ['blocked', null, 'blocked', '未设置']]
  ];
  for (const [name, state] of cases) {
    mkdirSync(join(base, name));
    writeFileSync(join(base, name, 'state.json'), JSON.stringify({ deadline: at(60_000), ...state }));
  }
  const overview = createIntelligence({ now: () => since })({ runs: await readNightshiftRuns(base) });
  for (const [name, , expected] of cases) {
    const { status, stage, stageStatus, eta } = overview.runs.find(run => run.runId === name);
    assert.deepEqual([status, stage, stageStatus, eta], expected, name);
  }
  assert.match(overview.summary.text, /1 个 auto-run 执行状态待核实/);
});

test('all five quota channels use the exact 15% threshold and separate account data', () => {
  const overview = createIntelligence({ now: () => since });
  const accounts = [
    { id: 'codex', status: 'ready', windows: [{ remainingPercent: 0, resetsAt: at(0) }, { remainingPercent: 15, label: '每周' }] },
    { id: 'codex-gala', status: 'unconfigured' },
    { id: 'claude-gala', status: 'ready', budgets: [{ remaining: '45', limit: '300', unit: '公司额度' }] },
    { id: 'claude-me', status: 'ready', windows: [{ remainingPercent: 5 }] },
    { id: 'deepseek', status: 'ready', balances: [{ currency: 'CNY', total: '15.0001' }] }
  ];
  const result = overview({ quotas: { accounts } });
  assert.deepEqual(result.quotaAlerts.map(quota => [quota.channel, quota.status, quota.remainingPercent]), [
    ['codex', 'low', 15], ['codex-gala', 'unavailable', null], ['claude-gala', 'low', 15], ['claude-me', 'critical', 5], ['deepseek', 'ok', 15.0001]
  ]);
  assert.equal(result.quotaAlerts[1].message, '未获取');
  assert.ok(result.quotaAlerts.every(quota => quota.thresholdPercent === 15));
  assert.equal(result.alerts.filter(alert => alert.type === 'quota_low').length, 3);

  accounts[1] = { id: 'codex-gala', status: 'ready', budgets: accounts[2].budgets };
  assert.equal(overview({ quotas: { accounts } }).quotaAlerts[1].status, 'unavailable');
  accounts[1].budgets = [{ remaining: '75', unit: '公司专享额度' }];
  accounts[4].balances[0].total = '15';
  const thresholds = overview({ quotas: { accounts } }).quotaAlerts;
  assert.equal(thresholds[1].status, 'low');
  assert.equal(thresholds[4].status, 'low');
  accounts[4].balances = [{ currency: 'USD', total: '2' }];
  assert.equal(overview({ quotas: { accounts } }).quotaAlerts[4].status, 'unavailable');
});

test('a quota reminder keeps its ID across polls and missing data, and reopens after recovery', () => {
  let time = since;
  const overview = createIntelligence({ now: () => time++ });
  const read = (remainingPercent, status = 'ready') => overview({ quotas: { accounts: [{ id: 'codex', status, windows: [{ remainingPercent }] }] } });
  const first = read(14).alerts[0];
  assert.equal(read(4).alerts[0].id, first.id);
  assert.deepEqual(read(4, 'stale').alerts, []);
  assert.equal(read(8).alerts[0].id, first.id);
  assert.deepEqual(read(16).alerts, []);
  const next = read(15).alerts[0];
  assert.notEqual(next.id, first.id);
  assert.ok(next.at > first.at);
});

test('space weather uses only provided telemetry and renders all six missing values', () => {
  const overview = createIntelligence();
  const { spaceWeather } = overview({ quotas: { accounts: [{ id: 'codex', status: 'ready', winds: 200 }] } });
  assert.equal(spaceWeather.status, 'unavailable');
  assert.equal(spaceWeather.alert, false);
  for (const name of ['solarWind', 'protonFlux', 'flareClass', 'lunarPhase', 'surfaceTemp', 'snr']) {
    assert.equal(spaceWeather[name].status, 'unavailable');
    assert.equal(spaceWeather[name].value, name === 'lunarPhase' ? '未获取' : '—');
  }
  const received = overview({ telemetry: { solarWind: 420, protonFlux: -1, flareClass: 'M2.1', lunarPhase: 'night', surfaceTemp: 22, snr: -5, alert: true } }).spaceWeather;
  assert.equal(received.status, 'partial');
  assert.equal(received.alert, true);
  assert.equal(received.solarWind.value, 420);
  assert.equal(received.protonFlux.value, '—');
  assert.equal(received.flareClass.value, 'M2.1');
  assert.equal(received.lunarPhase.value, '月夜');
  assert.equal(received.surfaceTemp.value, 22);
  assert.equal(received.snr.value, -5);
});

test('space weather keeps the last 24 valid solar wind readings and drops unrelated fields', () => {
  const overview = createIntelligence();
  assert.deepEqual(overview().spaceWeather.history, []);
  assert.deepEqual(overview({ telemetry: { history: { solarWind: 420 } } }).spaceWeather.history, []);
  const readings = Array.from({ length: 22 }, (_, i) => 400 + i);
  const history = [100, { solarWind: 200 }, ...readings, 0, { solarWind: 450, private: 'omit' },
    null, NaN, -1, { solarWind: -2 }, { solarWind: '470' }, { protonFlux: 4 }];
  assert.deepEqual(overview({ telemetry: { history } }).spaceWeather.history, [...readings, 0, { solarWind: 450 }]);
});
