import { execFile, spawn } from 'node:child_process';
import { diffBuffer } from './patch-limits.mjs';
import { promisify } from 'node:util';
import { resolve } from 'node:path';

const exec = promisify(execFile);
async function git(cwd, ...args) {
  return (await exec('git', args, {
    cwd, windowsHide: true, timeout: 30_000, maxBuffer: args[0] === 'diff' ? diffBuffer : 2 * 1024 * 1024, shell: false, encoding: 'buffer',
  })).stdout;
}

export const topLevel = async dir => (await git(dir, 'rev-parse', '--show-toplevel')).toString().replace(/\r?\n$/, '');
export const headSha = async dir => (await git(dir, 'rev-parse', '--verify', 'HEAD')).toString().trim();
export function worktreeFailure(error) {
  const detail = [error.code, error.stderr].join(' ');
  if (error.code === 'ETIMEDOUT') return 'Git 工作树创建超时，请检查大文件下载或仓库检出速度后重试';
  if (/ENOSPC|no space left|disk full|磁盘空间不足/i.test(detail)) return 'Git 工作树创建失败，磁盘空间不足';
  if (/EACCES|EPERM|permission denied|access is denied|拒绝访问/i.test(detail)) return 'Git 工作树创建失败，请检查仓库和工作树目录的写入权限';
  if (/locked|\.lock\b|already exists|EEXIST/i.test(detail)) return 'Git 工作树创建失败，目录已存在或被锁定';
  if (/filename too long|ENAMETOOLONG/i.test(detail)) return 'Git 工作树创建失败，文件路径过长';
  if (/git-lfs|smudge filter/i.test(detail)) return 'Git 工作树创建失败，请检查 Git LFS 大文件下载';
  if (/not a git repository|invalid reference|bad object/i.test(detail)) return 'Git 工作树创建失败，请检查仓库和基准提交';
  return 'Git 工作树创建失败，请检查 Git 检出环境和仓库状态';
}

// Checkout can take minutes, particularly with LFS. Keep other commands on their short timeout.
export async function worktreeAdd(repoRoot, wtPath, sha, { signal, onProgress, timeoutMs = 900_000 } = {}) {
  signal?.throwIfAborted();
  onProgress?.('正在创建 Git 工作树');
  const child = spawn('git', ['worktree', 'add', '--detach', wtPath, sha], {
    cwd: repoRoot, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], detached: process.platform !== 'win32',
  });
  let stderr = '', stopped, last = 0, termination;
  const stop = reason => {
    if (stopped || !child.pid || child.exitCode !== null) return;
    stopped = reason;
    if (process.platform === 'win32') {
      termination = exec('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 10000 })
        .then(() => true, () => { child.kill(); return false; })
        // A detached hook may still hold the pipe after Git has exited.
        .finally(() => child.stderr.destroy());
    } else {
      try { process.kill(-child.pid, 'SIGKILL'); termination = true; } catch { child.kill(); }
    }
  };
  const abort = () => stop(signal.reason);
  const start = Date.now();
  const heartbeat = setInterval(() => {
    if (stopped || Date.now() - last < 5000) return;
    try { onProgress?.('正在创建 Git 工作树，已用 ' + Math.floor((Date.now() - start) / 1000) + ' 秒'); }
    catch (error) { stop(error); }
  }, 10000);
  const timer = setTimeout(() => stop(Object.assign(new Error('checkout timeout'), { code: 'ETIMEDOUT' })), timeoutMs);
  signal?.addEventListener('abort', abort, { once: true });
  child.stderr.setEncoding('utf8').on('data', chunk => {
    stderr = (stderr + chunk).slice(-16384);
    if (stopped || !onProgress || Date.now() - last < 2000) return;
    const percent = [...chunk.matchAll(/\b(\d{1,3})%/g)].at(-1)?.[1];
    if (percent && Number(percent) <= 100) {
      last = Date.now();
      try { onProgress('正在创建 Git 工作树 ' + percent + '%'); }
      catch (error) { stop(error); }
    }
  });
  try {
    await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => {
        if (stopped) reject(stopped);
        else if (code === 0) resolve();
        else reject(Object.assign(new Error('checkout failed'), { code, stderr }));
      });
    });
  } finally {
    clearTimeout(timer);
    clearInterval(heartbeat);
    signal?.removeEventListener('abort', abort);
    if (await termination) {
      // Only release Git's transient lock on our own interrupted checkout. Never override a user lock.
      try {
        const list = await git(repoRoot, 'worktree', 'list', '--porcelain', '-z');
        const entry = list.toString().split('\0\0').find(row => resolve(row.split('\0')[0].slice(9)) === resolve(wtPath));
        if (entry?.split('\0').includes('locked initializing')) await git(repoRoot, 'worktree', 'unlock', wtPath);
      } catch { /* The caller retains the preparation record if removal fails. */ }
    }
  }
}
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
export const ignoredEntries = async wtPath => {
  try {
    const bytes = await git(wtPath, 'ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '--no-empty-directory', '-z');
    return bytes.toString().split('\0').filter(Boolean);
  } catch (error) {
    if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return ['...'];
    throw error;
  }
};
