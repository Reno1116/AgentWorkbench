import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createCodexAppAdapter } from '../lib/control/adapters/codex-app.mjs';
import { createRoomService } from '../lib/control/rooms.mjs';
import { createControlStore } from '../lib/control/store.mjs';
import { temporaryData } from '../tools/control-smoke.mjs';

const exec = promisify(execFile);
const original = '球员状态\n';
const implemented = '球员状态：体能偏低\n';
const developerReply = '已在球员状态中增加体能提示';
const chair = 'claude-gala';
const developer = 'codex-me';
const plannerReplies = {
  [chair]: ['@gemini 建议体能偏低时显示提示。', '同意，只在体能偏低时提示。[[converge]]'],
  gemini: ['@claude-gala 建议沿用球员状态栏。', '确认沿用球员状态栏，不增加新入口。'],
};

// Exchange app-server messages over stdio with the production adapter.
const appServer = String.raw`
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const send = message => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));
  const reply = (id, result) => send({ id, result });
  const notify = (method, params) => send({ method, params });
  const scope = { threadId: 'workbench-thread', turnId: 'workbench-turn' };
  function fileApproval(id, path) {
    const itemId = 'file-' + id;
    notify('item/started', { ...scope, item: { id: itemId, type: 'fileChange',
      changes: [{ path, kind: { type: 'update' }, diff: '+fixture' }] } });
    send({ id, method: 'item/fileChange/requestApproval', params: { ...scope, itemId, grantRoot: process.cwd() } });
  }
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') reply(msg.id, {});
    else if (msg.method === 'thread/start') {
      assert.equal(msg.params.sandbox, 'workspace-write');
      reply(msg.id, { thread: { id: scope.threadId } });
    } else if (msg.method === 'turn/start') {
      reply(msg.id, { turn: { id: scope.turnId } });
      fileApproval(101, 'player.txt');
    } else if (msg.id === 101) {
      assert.equal(msg.result.decision, 'accept');
      fs.writeFileSync('player.txt', ${JSON.stringify(implemented)});
      notify('item/started', { ...scope, item: { type: 'commandExecution', id: 'push',
        command: 'git push', cwd: process.cwd() } });
      send({ id: 102, method: 'item/commandExecution/requestApproval', params: { ...scope, itemId: 'push' } });
    } else if (msg.id === 102) {
      assert.equal(msg.result.decision, 'decline');
      fileApproval(103, '../escape.txt');
    } else if (msg.id === 103) {
      assert.equal(msg.result.decision, 'decline');
      notify('item/agentMessage/delta', { ...scope, delta: ${JSON.stringify(developerReply)} });
      notify('turn/completed', { ...scope, turn: { id: scope.turnId, status: 'completed' } });
    }
  });
`;

for (const dirty of [false, true]) {
  test(`Workbench 单需求闭环：讨论收敛、审批、审核、${dirty ? '冲突汇报' : '自动落地与只读汇报'}`, { timeout: 45_000 }, async t => {
    const temp = await temporaryData();
    t.after(temp.remove);
    const project = join(temp.directory, 'repo');
    const worktreeRoot = join(temp.directory, 'worktrees');
    const target = join(project, 'player.txt');
    await mkdir(project);
    await mkdir(worktreeRoot);
    await writeFile(target, original);
    const git = async (...args) => (await exec('git', args, { cwd: project, windowsHide: true })).stdout.trimEnd();
    await git('init', '-b', 'main');
    await git('config', 'core.autocrlf', 'false');
    await git('add', '--', 'player.txt');
    const head = await git('-c', 'user.name=Workbench Fixture', '-c', 'user.email=fixture@example.invalid',
      'commit-tree', await git('write-tree'), '-m', 'Workbench baseline');
    await git('update-ref', 'HEAD', head);

    const codex = createCodexAppAdapter({ command: process.execPath, args: ['-e', appServer, '--'], timeoutMs: 10_000 });
    const calls = [];
    const reports = [];
    const store = createControlStore(temp.directory, Date.now);
    let room;
    const reportText = dirty ? '候选已保留，请先处理 player.txt 的主工作区改动' : '体能提示已自动落地，可在改动面板回退';
    const members = new Map([chair, 'gemini', developer].map(id => [id, {
      supportedEfforts: [], supportedModels: [],
      publicMember: { id, label: id, available: true, capabilities: ['review'], writeCapable: id !== 'gemini' },
      adapter: {
        async *dispatch(ctx) {
          calls.push(ctx);
          if (id === developer) {
            yield* codex.dispatch(ctx);
          } else if (ctx.instruction?.includes('【互相讨论】')) {
            const nth = calls.filter(call => call.memberId === id).length - 1;
            yield { type: 'message', text: plannerReplies[id][nth] };
          } else if (ctx.prompt.startsWith('只读审核以下 unified diff')) {
            assert.equal(id, chair);
            assert.match(ctx.prompt, /diff --git a\/player\.txt b\/player\.txt/);
            assert.equal(await readFile(target, 'utf8'), dirty ? '本地策划备注\n' : original);
            yield { type: 'message', text: '{"verdict":"pass","blockers":[]}' };
          } else {
            const [change] = store.roomChanges(room.id);
            reports.push({ change, prompt: ctx.prompt });
            yield { type: 'message', text: reportText };
          }
        },
      },
    }]));
    let now = Date.now();
    const service = createRoomService({ store, registry: { catalog: () => members, members: async () => members },
      getGates: () => ({}), repositoryRoot: project, worktreeRoot, now: () => now, relayDelayMs: 0 });
    room = service.create({ title: '体能提示', project: 'agent-dialogue', memberIds: [...members.keys()],
      chair, onlyChairReads: true, discussion: true, discussionMaxRounds: 3, approvalTier: 'full',
      roster: { [chair]: { tier: 1, alwaysReply: true }, gemini: { tier: 1 }, [developer]: { tier: 2 } },
    }, members);

    const state = () => store.state(room.id);
    async function settled() {
      for (let i = 0; i < 1500; i++) {
        if (state().relay?.status === 'idle') return state();
        if (state().relay?.status === 'awaiting-user') break;
        await delay(20);
      }
      assert.fail(JSON.stringify({ relay: state().relay, errors: state().events.filter(event => event.type === 'error') }));
    }
    await service.send(room.id, { text: '体能偏低时，球员状态要怎样提醒？', mode: 'chat' }, members);
    const discussed = await settled();
    assert.equal(discussed.relay.depth, 2);
    assert.equal(calls.length, 4);
    for (const [memberId, expected] of Object.entries(plannerReplies)) {
      assert.deepEqual(discussed.messages.filter(message => message.memberId === memberId).map(message => message.text), expected);
    }
    assert.ok(calls.every(call => call.mode === 'chat' && call.permissionMode === 'read_only' && call.worktreePath === undefined));
    assert.deepEqual(await readdir(worktreeRoot), []);
    assert.deepEqual(store.roomChanges(room.id), []);

    service.update(room.id, { discussion: false, allowMemberWrite: true, autoReview: true, autoMerge: true }, members);
    if (dirty) await writeFile(target, '本地策划备注\n');
    now += 2001;
    const decision = '拍板：体能偏低时在球员状态栏提示';
    const replyTo = discussed.messages.find(message => message.text === plannerReplies[chair][1]).id;
    await service.send(room.id, { text: `@codex-me ${decision}`, mode: 'chat', replyTo }, members);
    const { events, messages, relay } = await settled();
    const [change] = store.roomChanges(room.id);
    const result = dirty ? 'needs_human' : 'applied';
    assert.deepEqual(calls.slice(4).map(call => [call.memberId, call.mode, call.permissionMode]), [
      [developer, 'write', 'write'], [chair, 'chat', 'read_only'], [chair, 'chat', 'read_only'],
    ]);
    assert.equal(calls[4].worktreePath, change.worktreePath);
    assert.match(calls[4].prompt, /^引用的房间消息（供参考）：/);
    assert.ok(calls.slice(5).every(call => call.project === project && call.worktreePath === undefined));
    assert.deepEqual([change.status, change.review.verdict], [result, 'pass']);
    assert.equal(reports.length, 1);
    assert.equal(reports[0].change.status, result);
    assert.match(reports[0].prompt, dirty ? /自动落地暂停.*候选已保留/ : /已通过审核并自动落地/);
    if (dirty) {
      assert.deepEqual(change.conflict.files, ['player.txt']);
      assert.ok(change.conflict.options.every(option => reports[0].prompt.includes(option)));
      assert.equal(await readFile(join(change.worktreePath, 'player.txt'), 'utf8'), implemented);
    } else {
      assert.equal(change.auto, true);
      assert.equal(change.suggestedCommit, `feat: ${decision}（1 个文件）`);
      assert.ok(reports[0].prompt.includes(change.suggestedCommit));
      await assert.rejects(readdir(change.worktreePath), { code: 'ENOENT' });
    }
    assert.equal(await readFile(target, 'utf8'), dirty ? '本地策划备注\n' : implemented);
    assert.equal(await git('rev-parse', 'HEAD'), head);
    assert.equal(await git('diff', '--cached', '--name-only'), '');
    const audit = (await readFile(join(temp.directory, 'control', 'audit.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.deepEqual(audit.filter(entry => entry.action === 'permission_deny').map(({ result }) => [result.tool, result.rule]), [
      ['item/commandExecution/requestApproval', 'R3'], ['item/fileChange/requestApproval', 'R1'],
    ]);
    const completed = events.find(event => event.type === 'change' && event.status === result);
    const report = messages.find(message => message.text === reportText);
    assert.ok(completed.seq < report.seq);
    assert.ok(messages.some(message => message.text === developerReply));
    assert.ok(events.every(event => event.type !== 'error' && event.status !== 'error' && event.code !== 'MEMBER_BUSY'));
    assert.ok(events.every(event => event.type !== 'relay' || event.reason !== 'dispatch_error'));
    const systemMessages = messages.filter(message => message.role === 'system');
    assert.ok(systemMessages.every(message => !message.text.includes('MEMBER_BUSY')));
    assert.ok(systemMessages.some(message => dirty
      ? message.text.includes('自动落地暂停，已保留候选改动') && message.text.includes('player.txt')
      : message.text.includes('变更已自动落地到主工作区') && message.text.includes(change.suggestedCommit)));
    assert.equal(relay.status, 'idle');
  });
}
