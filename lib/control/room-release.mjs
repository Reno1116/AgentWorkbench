import { repoLockKey } from './changes.mjs';
import { effectiveMode } from './policy/gate.mjs';
import { ControlError } from './security.mjs';

const labels = { push: '推送开发分支', create: '创建 PR', merge: '合并 PR 到 main' };

export function canRelease(room, memberId) {
  return !room.discussion && ['auto', 'full'].includes(room.approvalTier) && effectiveMode(room).mode === 'write' && room.memberIds.includes(memberId);
}

// Match the entire direct command. Never infer permission from history, quoted text or another member.
export function releaseIntent(task, event, worktree) {
  if (worktree?.kind === 'git') return releaseCommand(task, event);
}

// Recognize requests for feedback even when creating the Git worktree failed.
export function releaseCommand(task, event, explicit = new Set()) {
  if (task.side || task.guest || event?.readOnly || event?.queued || event?.replyTo || event?.role !== 'user' || !canRelease(task.room, task.memberId)
    || event.routed?.length !== 1 || event.routed[0] !== task.memberId
    || event.text !== task.text || event.attachments?.length) return;
  const raw = event.text.trim().toLowerCase();
  const addressed = '@' + task.memberId;
  const command = (raw.startsWith(addressed) ? raw.slice(addressed.length) : raw)
    .replace(/[\s，,、。！!]/gu, '').replace(/^(?:没问题了|验收通过|确认|好的|ok)?(?:现在)?(?:可以|请|麻烦)?(?:帮我)?/u, '');
  if (/^合并(?:该|这个|刚才的)?pr(?:到main)?$/u.test(command)) {
    explicit.add('merge');
    return { existing: true, mergePr: true };
  }
  const action = /^(?:创建|发起|新建|提)(?:一个|个)?(?:pr|拉取请求)(?:到main)?|^推送(?:已合入的?(?:改动|修改|变更|代码)|代码|改动|分支)?(?:到main|到远程)?|^合并(?:该|这个)?pr(?:到main)?/u;
  const actions = new Set();
  let rest = command;
  while (rest && actions.size < 3) {
    if (actions.size) rest = rest.replace(/^(?:然后|并且|并|再|和)/u, '');
    const part = actions.has('create') && /^合并(?:到main)?$/.test(rest) ? rest : action.exec(rest)?.[0];
    if (!part) return;
    const key = part.startsWith('合并') ? 'merge' : part.startsWith('推送') ? 'push' : 'create';
    if (actions.has(key)) return;
    actions.add(key);
    rest = rest.slice(part.length);
  }
  // A request to merge an existing PR alone is not permission to create a new one.
  if (rest || !actions.size || (actions.has('merge') && !actions.has('create'))) return;
  // A request targeting main does not silently authorize a different destination.
  for (const action of actions) {
    if (action !== 'push' || !/推送(?:已合入的?(?:改动|修改|变更|代码)|代码|改动|分支)?到main/u.test(command)) explicit.add(action);
  }
  return { createPr: actions.has('create') || command.includes('到main'), mergePr: actions.has('merge') };
}

export function releaseApprover({ task, intent, snapshot, store, approvalBus }) {
  const { room, memberId, source, controller: { signal } } = task;
  const initialTier = room.approvalTier;
  const permitted = () => {
    const live = store.room(room.id);
    return !signal.aborted && live.approvalTier === initialTier && canRelease(live, memberId);
  };
  // Recheck the original human instruction. An implied prerequisite needs its own approval.
  const explicit = new Set();
  if (room.approvalTier === 'full' && task.seq && store.state) {
    releaseCommand(task, store.state(room.id).events[task.seq - 1], explicit);
  }
  const steps = intent.existing ? [] : ['push'];
  if (intent.createPr) steps.push('create');
  if (intent.mergePr) steps.push('merge');
  let next = 0;
  return async ({ action, command }) => {
    if (!permitted() || next >= steps.length || steps[next] !== action) return false;
    const index = next;
    next = Infinity; // A denial, timeout, concurrent request or exception cannot advance the sequence.
    if (explicit.has(action)) {
      store.log(room.id, [{ type: 'message', role: 'system', kind: 'status',
        text: '按本次明确指令执行' + labels[action] + ' · ' + snapshot.branch + ' · ' + snapshot.sha.slice(0, 12) }]);
      next = index + 1;
      return true;
    }
    const summary = [command, snapshot.branch + ' · ' + snapshot.sha, '已验收文件 ' + snapshot.files.length + ' 个',
      ...snapshot.files.map(file => JSON.stringify(file))].join('\n');
    const { record, promise } = approvalBus.request({
      roomId: room.id, memberId, runId: source, tier: room.approvalTier, scope: 'once', rule: 'room_release',
      tool: { name: labels[action], command: summary, inputDigest: snapshot.sha, risk: '远程写入' },
    });
    const abort = () => {
      if (approvalBus.get(record.id)?.decision !== 'pending') return;
      try { approvalBus.resolve(record.id, { decision: 'superseded', actor: 'policy:cancelled' }); }
      catch { /* Expiry or storage failure already settled the waiter. */ }
    };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    try {
      const result = await promise;
      if (result.decision !== 'allow' || !permitted()) return false;
      next = index + 1;
      return true;
    } finally {
      signal.removeEventListener('abort', abort);
    }
  };
}

export async function publishRoomChanges({ task, intent, worktree, store, locks, approvalBus }) {
  const { signal } = task.controller;
  const release = locks.acquire(repoLockKey(worktree.projectRoot), task.writer);
  try {
    const { prepareRelease, releaseKey } = await import('./release-snapshot.mjs');
    const { deliverRelease, mergeExistingRelease } = await import('./release-delivery.mjs');
    signal.throwIfAborted();
    if (!canRelease(store.room(task.room.id), task.memberId)) {
      throw new ControlError(409, 'RELEASE_DISABLED', '房间写入权限已变更，发布已取消');
    }
    const key = releaseKey(store, worktree);
    const previous = store.state(task.room.id).events.findLast(event => event.type === 'room-pr' && event.key === key);
    if (previous && intent.createPr && !intent.mergePr) {
      return '这些改动已创建 PR，未重复推送。' + previous.link + '\n如需合并，请发送「合并 PR 到 main」。';
    }
    if (intent.existing || (previous && intent.mergePr)) {
      if (!previous) return '当前验收版本找不到本房间创建的 PR，未执行合并。';
      const { snapshot, link } = previous;
      const approve = releaseApprover({ task, intent: { existing: true, mergePr: true }, snapshot, store, approvalBus });
      return await mergeExistingRelease({ worktree, snapshot, approve, signal, link });
    }
    const snapshot = await prepareRelease({ store, worktree, signal });
    signal.throwIfAborted();
    const approve = releaseApprover({ task, intent, snapshot, store, approvalBus });
    const onCreated = ({ link }) => store.log(task.room.id, [{ type: 'room-pr', key, snapshot, link }]);
    return await deliverRelease({ worktree, snapshot, approve, signal, onCreated, ...intent });
  } finally {
    release();
  }
}
