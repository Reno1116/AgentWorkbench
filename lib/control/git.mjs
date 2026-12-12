import { execFile } from 'node:child_process';
import { diffBuffer } from './patch-limits.mjs';
import { promisify } from 'node:util';

const exec = promisify(execFile);
async function git(cwd, ...args) {
  return (await exec('git', args, {
    cwd, windowsHide: true, timeout: 30_000, maxBuffer: args[0] === 'diff' ? diffBuffer : 2 * 1024 * 1024, shell: false, encoding: 'buffer',
  })).stdout;
}

export const topLevel = async dir => (await git(dir, 'rev-parse', '--show-toplevel')).toString().replace(/\r?\n$/, '');
export const headSha = async dir => (await git(dir, 'rev-parse', '--verify', 'HEAD')).toString().trim();
export const worktreeAdd = (repoRoot, wtPath, sha) => git(repoRoot, 'worktree', 'add', '--detach', wtPath, sha);
export const worktreeRemove = (repoRoot, wtPath) => git(repoRoot, 'worktree', 'remove', '--force', wtPath);
export const stageIntentToAdd = wtPath => git(wtPath, 'add', '-A', '-N');

const diffArgs = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/'];
export const diffBinary = (wtPath, baseSha) => git(wtPath, ...diffArgs, '--binary', baseSha, '--');
export const diffNumstat = async (wtPath, baseSha) => {
  const bytes = await git(wtPath, ...diffArgs, '--numstat', '-z', baseSha, '--');
  return bytes.toString().split('\0').filter(Boolean).map(row => {
    const [, added, removed, path] = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(row);
    return { path, added: Number(added) || 0, removed: Number(removed) || 0, binary: added === '-' || removed === '-' };
  });
};

export const applyCheck = (repoRoot, patchPath) => git(repoRoot, 'apply', '--check', '--binary', '--whitespace=nowarn', '--', patchPath);
export const applyPatch = (repoRoot, patchPath) => git(repoRoot, 'apply', '--binary', '--whitespace=nowarn', '--', patchPath);
export const applyReverseCheck = (repoRoot, patchPath) => git(repoRoot, 'apply', '-R', '--check', '--binary', '--whitespace=nowarn', '--', patchPath);
export const applyReversePatch = (repoRoot, patchPath) => git(repoRoot, 'apply', '-R', '--binary', '--whitespace=nowarn', '--', patchPath);
export const hasStagedChange = async (repoRoot, path) =>
  (await git(repoRoot, '--literal-pathspecs', 'diff', '--cached', '--no-renames', '--name-only', '-z', '--', path)).length > 0;
export const statusPorcelain = async repoRoot => {
  const bytes = await git(repoRoot, '--no-optional-locks', 'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all');
  return bytes.toString().split('\0').filter(Boolean).map(row => row.slice(3));
};
