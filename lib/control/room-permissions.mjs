import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { canRelay } from './channel-access.mjs';
import { effectiveMode } from './policy/gate.mjs';
import { pathKey } from './security.mjs';
import { credentialFile, credentialContent } from './policy/redlines.mjs';

export function canAutoCall(registry, memberId) {
  return canRelay(registry.channelAccess?.(memberId));
}

// Only explicit room and turn settings affect capability. Never inspect the message.
export function writersFor(room, members, items, { explicitWrite = false, reporting = false } = {}) {
  if (reporting || effectiveMode(room).mode !== 'write') return [];
  return items.filter(item => {
    if (!members.get(item.memberId)?.publicMember.writeCapable) return false;
    if (item.mode === 'read_only') return false;
    if (explicitWrite || item.explicitWrite || item.mode === 'write') return true;
    if (room.discussion && room.roster?.[item.memberId]?.tier === 1) return false;
    return true;
  }).map(item => item.memberId);
}

export function foreignRoots(store, roomId, projectRoot, workspace, repositoryRoot) {
  const install = repositoryRoot || fileURLToPath(new URL('../../', import.meta.url));
  const installKeys = [pathKey(install), pathKey(realpathSync.native(install))];
  const inInstallation = [projectRoot, workspace].some(root =>
    installKeys.includes(pathKey(root)) || installKeys.includes(pathKey(realpathSync.native(root))));
  // The project is shared. Each room still owns its individual checkouts.
  const roots = new Set([store.dataRoot]);
  if (!inInstallation) roots.add(install);
  for (const other of store.list()) {
    if (other.id === roomId) continue;
    if (pathKey(other.project) !== pathKey(projectRoot)) roots.add(other.project);
    for (const change of store.roomChanges?.(other.id) ?? []) {
      roots.add(change.shadowRoot ?? change.worktreePath);
    }
  }
  return [...roots].filter(Boolean);
}

export function mergeInstruction(root) {
  return `日常开发只写当前工作树。用户要求合入或解决合入冲突时，可在当前项目主目录 ${JSON.stringify(root)} 处理并验证，先核对并保留未提交改动。同房其他工作树只读，请分开执行读取和写入命令。把补丁放在当前工作树，申请命令执行时将工作目录直接设为主目录。`;
}

// Never echo shell input, private filenames, or paths owned by another room.
export function denialDetail({ rule, reason, target, cwd, roots = [] }) {
  const details = [rule, reason];
  if (rule && rule !== 'R2' && target && !credentialContent.test(target)) {
    const absolute = resolve(cwd, target);
    for (const [label, root] of roots) {
      if (!root) continue;
      const file = relative(root, absolute);
      if (!file) {
        details.push(label);
        break;
      }
      if (isAbsolute(file) || file.length > 160 || !file.split(sep).every(part =>
        /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*$/u.test(part) && !credentialFile.test(part)
        && !/^(?:data|rooms|approvals|worktrees|isolation)$/i.test(part))) continue;
      details.push(label + '/' + file.split(sep).join('/'));
      break;
    }
  }
  if (rule) details.push('不可审批');
  return details.filter(Boolean).join(' · ');
}
