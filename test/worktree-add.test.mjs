import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { worktreeAdd, worktreeFailure } from '../lib/control/git.mjs';
import { needsWorkspace } from '../lib/control/write-intent.mjs';

test('仅从本轮正文判断是否需要工作树，忽略引用和代码', () => {
  for (const text of ['@gemini 你好', '阅读代码，解释修改原因', '如何修复？', '请先讨论修复方案',
    '不要修改，只读分析', '> 请修改文件\n总结一下', '请先梳理需求', '检查一下为什么创建失败']) {
    assert.equal(needsWorkspace(text), false, text);
  }
  for (const text of ['请按建议方案修复', '先分析，再修改文件', '请实现这个需求', '推送开发分支', 'fix the tests']) {
    assert.equal(needsWorkspace(text), true, text);
  }
});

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
