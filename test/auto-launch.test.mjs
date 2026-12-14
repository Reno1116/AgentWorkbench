import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('原 CMD 调用自动更新，本地分支及改动在联网和退出前受保护', {
  skip: process.platform !== 'win32',
}, t => {
  assert.match(readFileSync('打开协作对话.cmd', 'utf8'), /Start\.ps1" -AutoLaunch/);
  const cwd = mkdtempSync(join(tmpdir(), 'workbench launch '));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd });
  git('init', '-q', '-b', 'dev');
  copyFileSync('Start.ps1', join(cwd, 'Start.ps1'));
  git('add', 'Start.ps1');
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-qm', 'baseline');
  function blocked(pattern) {
    const result = spawnSync('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
      '[Console]::OutputEncoding=[Text.Encoding]::UTF8; & .\\Start.ps1 -AutoLaunch',
    ], { cwd, encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 1);
    assert.match(result.stderr, pattern);
  }
  blocked(/仅适用于 main/);
  git('branch', '-m', 'main');
  writeFileSync(join(cwd, 'local.txt'), 'preserve local edits');
  git('add', 'local.txt');
  blocked(/本地改动/);
  assert.equal(readFileSync(join(cwd, 'local.txt'), 'utf8'), 'preserve local edits');
});
