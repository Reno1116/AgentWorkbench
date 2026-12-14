import assert from 'node:assert/strict';
import test from 'node:test';
import { createApprovalBus } from '../lib/control/approvals.mjs';
import { roomApprovals } from '../lib/control/room-approvals.mjs';
import { releaseApprover, releaseIntent } from '../lib/control/room-release.mjs';
import { temporaryData } from '../tools/control-smoke.mjs';

const memberId = 'codex-me';
const full = { id: 'room-1', memberIds: [memberId], approvalTier: 'full', allowMemberWrite: true };

function intent(text, event = {}, task = {}, kind = 'git') {
  return releaseIntent({ room: full, memberId, text, ...task },
    { text, role: 'user', routed: [memberId], ...event }, { kind });
}

test('发布只识别直接指令，推送到 main 不授予合并权限', () => {
  const pr = { createPr: true, mergePr: false };
  assert.deepEqual(intent('@codex-me 没问题了 可以创建pr 推送到main'), pr);
  assert.deepEqual(intent('创建 PR'), pr);
  assert.deepEqual(intent('合并 PR 到 main'), { existing: true, mergePr: true });
  assert.deepEqual(intent('创建 PR 并合并'), { createPr: true, mergePr: true });
  assert.deepEqual(intent('@codex-me 请帮我推送到 main'), pr);
  assert.deepEqual(intent('推送已合入改动'), { createPr: false, mergePr: false });
  assert.deepEqual(intent('请推送并创建 PR，然后合并 PR 到 main。'), { createPr: true, mergePr: true });
  for (const text of ['不要创建PR', '是否可以创建PR', '创建PR？', '创建PR吗', '创建PR 的时候有问题',
    '修复推送', '“创建 PR”', '> 创建PR', '强制推送', '合并其他PR', '创建PR后不要合并', '帮我分析 git push']) {
    assert.equal(intent(text), undefined, text);
  }
  for (const event of [{ role: 'member' }, { routed: [memberId, 'other'] }, { routed: ['other'] },
    { text: '其他内容' }, { attachments: [{}] }]) assert.equal(intent('创建PR', event), undefined);
  for (const task of [{ side: true }, { guest: true }, ...[{ approvalTier: 'auto' }, { archived: true },
    { allowMemberWrite: false }, { memberIds: [] }].map(change => ({ room: { ...full, ...change } }))]) {
    assert.equal(intent('创建PR', {}, task), undefined);
  }
  assert.equal(intent('创建PR', {}, {}, 'non-git'), undefined);
});

async function fixture(t, defaultTimeoutMs = 5000) {
  const temp = await temporaryData();
  t.after(temp.remove);
  const room = { ...full };
  const store = { room: () => room };
  const controller = new AbortController();
  const approvalBus = createApprovalBus({ dataRoot: temp.directory, defaultTimeoutMs });
  t.after(() => approvalBus.dispose());
  const { resolveApproval, replayApproval } = roomApprovals({ store, approvalBus, inputError: message => new Error(message) });
  const approve = releaseApprover({
    task: { controller, source: 'm_12', room, memberId }, intent: { createPr: true, mergePr: true },
    snapshot: { branch: 'room/test', sha: 'a'.repeat(40), files: ['approved.txt'] }, store, approvalBus,
  });
  const invoke = action => approve({ action, command: 'GitHub repo ' + action });
  const decide = (record, decision) => resolveApproval(room.id, record.id, { decision });
  return { room, controller, approvalBus, invoke, decide, replayApproval };
}

test('审批逐次绑定推送、建 PR、合并，禁止重入和会话授权', async t => {
  const { invoke, decide, approvalBus } = await fixture(t);
  assert.equal(await invoke('merge'), false);
  for (const step of ['push', 'create', 'merge']) {
    const answer = invoke(step);
    const [record] = approvalBus.list({ decision: 'pending' });
    assert.equal(record.scope, 'once');
    assert.match(record.tool.command, /approved\.txt/);
    assert.equal(await invoke(step), false);
    assert.throws(() => decide(record, 'allow_session'), /单次确认/);
    decide(record, 'allow');
    assert.equal(await answer, true);
    assert.equal(await invoke(step), false);
  }
  assert.equal(approvalBus.list().length, 3);
});

test('降级后即使审批通过也不放行，取消会立即作废审批', async t => {
  const { invoke, decide, room, approvalBus } = await fixture(t);
  const answer = invoke('push');
  const [record] = approvalBus.list();
  decide(record, 'allow');
  room.approvalTier = 'auto';
  assert.equal(await answer, false);
  const stopped = await fixture(t);
  const pending = stopped.invoke('push');
  stopped.controller.abort();
  assert.equal(await pending, false);
  assert.equal(stopped.approvalBus.list()[0].decision, 'superseded');
  assert.equal(await stopped.invoke('create'), false);
});

test('拒绝或超时会停止流程，过期审批不得重放', async t => {
  const { invoke, decide, approvalBus } = await fixture(t);
  const pending = invoke('push');
  decide(approvalBus.list()[0], 'deny');
  assert.equal(await pending, false);
  assert.equal(await invoke('create'), false);
  const expired = await fixture(t, 15);
  assert.equal(await expired.invoke('push'), false);
  const [record] = expired.approvalBus.list();
  assert.equal(record.decision, 'expired');
  assert.throws(() => expired.replayApproval(expired.room.id, record.id), /重新发送/);
});

test('管理员合并必须另行单次确认，不能跳步或复用普通合并审批', async t => {
  const { invoke, decide, approvalBus } = await fixture(t);
  for (const action of ['push', 'create', 'merge', 'merge_admin']) {
    if (action !== 'merge_admin') assert.equal(await invoke('merge_admin'), false);
    const pending = invoke(action);
    const [record] = approvalBus.list({ decision: 'pending' });
    if (action === 'merge_admin') {
      assert.equal(record.tool.name, '使用管理员权限合并');
      assert.equal(record.scope, 'once');
      assert.throws(() => decide(record, 'allow_session'), /单次确认/);
    }
    decide(record, 'allow');
    assert.equal(await pending, true);
  }
  assert.equal(await invoke('merge_admin'), false);
});
