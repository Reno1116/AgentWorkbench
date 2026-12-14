import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { worktreeAdd, worktreeFailure } from '../lib/control/git.mjs';

test('创建失败按原因提示且不泄露原始输出', () => {
  for (const [reason, hint] of [['No space left on device', '磁盘空间'], ['Permission denied', '权限'],
    ['already locked', '锁定'], ['git-lfs', '大文件'], ['unknown', '检出环境']]) {
    const message = worktreeFailure({ stderr: reason + ' private/path' });
    assert.ok(message.includes(hint));
    assert.ok(!message.includes('private'));
  }
});

test('工作树创建支持进度、提前取消和慢检出超时', { timeout: 20000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'checkout-test-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, windowsHide: true });
  git('init', '-q');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'base', '--allow-empty');
  const wt = join(root, 'work');
  await assert.rejects(worktreeAdd(root, wt, 'HEAD', { signal: AbortSignal.abort() }), { name: 'AbortError' });
  await writeFile(join(root, '.git', 'hooks', 'post-checkout'), '#!/bin/sh\nsleep 30\nexit 0\n', { mode: 0o755 });
  const progress = [];
  await assert.rejects(worktreeAdd(root, wt, 'HEAD', { timeoutMs: 1000, onProgress: note => progress.push(note) }),
    error => error.code === 'ETIMEDOUT' && worktreeFailure(error).includes('超时'));
  assert.match(progress[0], /正在创建/);
  assert.doesNotMatch(git('worktree', 'list', '--porcelain').toString(), /locked initializing/);
});
