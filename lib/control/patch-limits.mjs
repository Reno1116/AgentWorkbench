const MiB = 1024 * 1024;
const maxMiB = 50;
export const maxFiles = 200;
export const diffBuffer = 64 * MiB;
export const previewLimit = 512 * 1024;

export function patchLimitReason(files, patch) {
  if (files.length > maxFiles) return `共 ${files.length} 个文件，超过 ${maxFiles} 个文件的上限`;
  if (!patch) return `差异输出超出 ${diffBuffer / MiB} MiB 缓冲区，无法测量完整补丁`;
  if (patch.length > maxMiB * MiB) {
    return `补丁 ${(patch.length / MiB).toFixed(2)} MiB（${patch.length} 字节），超过 ${maxMiB} MiB 上限`;
  }
}

export function emptyChangeOutcome(ctx, { review, ignored = [], at }) {
  if (ctx.status === 'reviewing') {
    const reason = '返修后没有剩余改动，已保留上一版补丁供人工决定';
    return [{ ...ctx, requiresHumanMerge: true, status: 'needs_human', updatedAt: at, review: { ...review, reason } }, reason];
  }
  if (!ignored.length) return null;
  const preview = ignored.slice(0, 5).join('、') + (ignored.length > 5 ? ` 等 ${ignored.length} 项` : '');
  const reason = `仅包含被 .gitignore 忽略的文件（${preview}）`;
  const message = `本轮无 Git 追踪改动，但${reason}，已保留临时工作树 ${ctx.changeId}（无法直接合入，可在改动面板丢弃或删除会话清理）`;
  return [{
    ...ctx, requiresHumanMerge: false, status: 'ignored_only', files: [], added: 0, removed: 0,
    truncated: false, ignoredPaths: ignored.slice(0, maxFiles), limitReason: reason,
    createdAt: ctx.createdAt ?? at, updatedAt: at,
  }, message];
}

export function canDecideChange(status, decision) {
  return status === 'ignored_only' ? decision === 'discard' : ['awaiting', 'needs_human'].includes(status);
}

export function decideRejectMessage(status) {
  if (status === 'reviewing') return '审核或返修进行中';
  if (status === 'ignored_only') return '该工作树仅包含被忽略的文件，无法直接合入，请手动取回或丢弃';
  return '变更已处理';
}
