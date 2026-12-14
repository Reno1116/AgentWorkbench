import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { inside, pathKey } from './room-path.mjs';

// Ask Git to interpret strip counts and quoted filenames. Never execute the requested command.
export function mainPatchTargets(args, ctx, cwd) {
  const root = realpathSync.native(ctx.projectRoot);
  if (pathKey(cwd) !== pathKey(root) || args[0] !== 'apply') throw new Error('Expected main workspace');
  const file = args.at(-1);
  const flags = args.slice(1, -1);
  if (args.length < 2 || /^-|[$%*?\x00-\x1f`]/.test(file)
    || flags.some(flag => !/^(?:-p\d+|--check|--reverse|-R)$/.test(flag))) throw new Error('Unsupported patch');
  const patch = path.resolve(root, file);
  const real = realpathSync.native(patch);
  if (!inside(ctx.workspaceRoot, patch) || !inside(realpathSync.native(ctx.workspaceRoot), real)) {
    throw new Error('Expected a patch in the active checkout');
  }
  const stat = statSync(real);
  if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw new Error('Invalid patch file');
  const input = readFileSync(real);
  // --numstat only describes the destination of a rename. Require explicit edits for those cases.
  if (/^(?:(?:rename|copy) (?:from|to) |(?:new file |old |new )mode 120000)/m.test(input.toString('utf8'))) {
    throw new Error('Unsupported file operation');
  }
  const strip = flags.filter(flag => flag.startsWith('-p'));
  const stats = execFileSync('git', ['apply', '--numstat', '-z', ...strip, '-'], {
    cwd: root, input, windowsHide: true, timeout: 3000, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rows = new TextDecoder('utf-8', { fatal: true }).decode(stats).split('\0');
  if (rows.pop() !== '' || !rows.length) throw new Error('Empty patch');
  return rows.map(row => {
    const file = /^(?:\d+|-)\t(?:\d+|-)\t([^\x00-\x1f]+)$/.exec(row)?.[1];
    if (!file || !inside(root, path.resolve(root, file))) throw new Error('Invalid patch target');
    return path.resolve(root, file);
  });
}
