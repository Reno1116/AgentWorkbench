import { lstatSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { topLevel } from './git.mjs';
import { pathKey, safePath } from './security.mjs';

// An interrupted writer must never enter automatic review, even after a restart.
export function interruptedChanges({ store, worktreeRoot, finalize, cleanup, removePatches }) {
  async function preserve(record, restarting) {
    const { changeId, roomId, projectId, worktreePath, kind } = record;
    const notice = text => store.log(roomId, [{ type: 'message', role: 'system', kind: 'status', text }]);
    try {
      const root = safePath(resolve(worktreeRoot), projectId, changeId);
      const expected = kind === 'non-git' ? join(root, 'files') : root;
      if (pathKey(expected) !== pathKey(worktreePath)) throw new Error('Unexpected workspace');
      const entry = lstatSync(expected, { throwIfNoEntry: false });
      if (entry && (!entry.isDirectory() || pathKey(realpathSync.native(expected)) !== pathKey(expected))) {
        throw new Error('Invalid workspace');
      }
      if (!entry && !restarting) throw new Error('Missing workspace');
      if (entry && record.workspaceReady !== false) {
        if (kind !== 'non-git' && pathKey(await topLevel(expected)) !== pathKey(expected)) {
          throw new Error('Unexpected repository');
        }
        const draft = await finalize(record);
        if (!draft.empty) {
          notice(draft.status === 'too_large' ? '回合中断，改动超限，已保留工作区供人工处理'
            : draft.status === 'ignored_only' ? '回合中断，仅包含被忽略的文件，已保留工作区供人工处理'
            : '回合中断，未完成的改动已保存，请检查补丁后再决定是否应用');
          return;
        }
      }
      // During restart the store has already marked this record stale.
      if (restarting) {
        await cleanup(record);
        removePatches(changeId);
        store.saveChange(record);
      }
    } catch (error) {
      notice(`中断补丁保存异常，已暂停清理，请检查工作区 ${changeId}，重启后将重试`);
      throw error;
    }
  }

  store.onChangeRecovery(({ cleanupPending, ...record }) => preserve(record, true));
  return async ctx => {
    const pending = store.change(ctx.changeId);
    if (pending?.status === 'preparing') await preserve(pending, false);
  };
}
