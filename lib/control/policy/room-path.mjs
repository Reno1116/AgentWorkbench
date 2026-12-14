import path from 'node:path';
import { realpathSync, statSync } from 'node:fs';

// An empty list explicitly limits access to the project and registered checkouts.
// Resolve both sides against the same grant so a junction cannot extend its scope.
export function withinGrantedRoot(lexical, real, ctx) {
  if (ctx.authorizedRoots === undefined) return true;
  const grants = Array.isArray(ctx.authorizedRoots) ? ctx.authorizedRoots : [];
  for (const root of [ctx.workspaceRoot, ctx.projectRoot, ...(ctx.worktreePaths ?? []), ...grants]) {
    if (typeof root !== 'string' || !path.isAbsolute(root) || !inside(root, lexical)) continue;
    try {
      const canonical = realpathSync.native(root);
      if (grants.includes(root) && (pathKey(root) !== pathKey(canonical) || !statSync(root).isDirectory())) continue;
      if (inside(canonical, real)) return true;
    } catch {
      // Unavailable directories do not grant access.
    }
  }
  return false;
}

export function pathKey(value) {
  const key = path.posix.normalize(value.replaceAll('\\', '/'));
  return process.platform === 'win32' ? key.toLowerCase() : key;
}

export function inside(root, target) {
  const base = pathKey(root);
  const key = pathKey(target);
  return key === base || key.startsWith(base.endsWith('/') ? base : base + '/');
}

export function ownsWorktree(target, ctx) {
  if (ctx.worktreePaths?.some(root => inside(root, target))) return true;
  const parts = pathKey(target).split('/');
  return parts.some((part, index) => part.toLowerCase() === '.worktrees' && parts[index + 2]
    && ctx.changeIds?.some(id => String(id).toLowerCase() === parts[index + 2].toLowerCase()));
}

export function crossesRoom(target, ctx) {
  const parts = pathKey(target).toLowerCase().split('/');
  const room = String(ctx.roomId ?? '').toLowerCase();
  return parts.some((part, index) => {
    const owner = parts[index + 1];
    if (!owner || owner === room) return false;
    if (part === 'rooms' || part === 'approvals') return true;
    if (!['.worktrees', 'worktrees', 'isolation'].includes(part)) return false;
    // The existing caller supplies a workspace root even before it supplies worktree metadata.
    const scope = parts.slice(0, index + (part === '.worktrees' ? 3 : 2)).join('/');
    const inCurrentWorkspace = ctx.workspaceRoot && inside(scope, ctx.workspaceRoot);
    return !inCurrentWorkspace && !ownsWorktree(target, ctx);
  });
}
