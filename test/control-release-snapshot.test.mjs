import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { createChanges } from '../lib/control/changes.mjs';
import { createProjectLocks } from '../lib/control/locks.mjs';
import { prepareRelease } from '../lib/control/release-snapshot.mjs';
import { createControlStore } from '../lib/control/store.mjs';
import { temporaryData } from '../tools/control-smoke.mjs';

const exec = promisify(execFile);
const roomId = 'r_' + '1'.repeat(32);

async function fixture(t) {
  const { directory, remove } = await temporaryData();
  t.after(remove);
  const projectRoot = join(directory, 'repo');
  const git = async (...args) => (await exec('git', args, { cwd: projectRoot, windowsHide: true })).stdout.trim();
  await mkdir(projectRoot);
  await git('init', '-b', 'main');
  await git('config', 'user.name', 'Fixture');
  await git('config', 'user.email', 'fixture@example.invalid');
  await git('config', 'core.autocrlf', 'false');
  await writeFile(join(projectRoot, 'score.txt'), '0\r\n');
  await writeFile(join(projectRoot, 'old.txt'), 'remove\n');
  await git('add', '--', 'score.txt', 'old.txt');
  await git('commit', '-m', 'base');
  const store = { ...createControlStore(join(directory, 'data'), Date.now), log() {} };
  const changes = createChanges({ store, worktreeRoot: join(directory, 'trees') });
  const prepare = () => changes.prepare({ roomId, projectId: 'demo', projectRoot, memberId: 'codex-me' });
  const source = await prepare();
  await writeFile(join(source.worktreePath, 'score.txt'), '1\r\n');
  await unlink(join(source.worktreePath, 'old.txt'));
  await writeFile(join(source.worktreePath, '新 文件.bin'), Buffer.from([0, 255, 3]));
  const { changeId } = await changes.finalize(source);
  await changes.decide({ roomId, changeId, decision: 'apply', locks: createProjectLocks() });
  const record = store.change(changeId);
  assert.equal(record.appliedFingerprint, undefined);
  return { store, git, record, prepare, projectRoot };
}

test('发布手动合入的历史补丁，保留主工作区和其他房间的修改', async t => {
  const { store, git, record, prepare, projectRoot } = await fixture(t);
  const worktree = await prepare();
  const ignored = [{ roomId: 'r_' + '2'.repeat(32) }, { projectId: 'other' }, { projectRoot: worktree.worktreePath },
    { baseSha: '0'.repeat(40) }, { status: 'reverted' }];
  ignored.forEach((fields, i) => store.saveChange({ ...record, ...fields, changeId: 'c_' + i }));
  await writeFile(join(projectRoot, 'unrelated'), 'unpublished');
  await git('add', '--', 'unrelated');
  const status = await git('status', '--porcelain');
  const result = await prepareRelease({ store, worktree });
  assert.match(result.branch, /^room\//);
  assert.equal(await git('rev-parse', result.branch), result.sha);
  assert.equal(await git('rev-parse', result.sha + '^'), record.baseSha);
  assert.deepEqual(result.files, ['old.txt', 'score.txt', '新 文件.bin']);
  assert.equal(await git('-c', 'core.quotePath=false', 'diff', '--name-only', 'HEAD', result.sha), result.files.join('\n'));
  assert.equal(await git('branch', '--show-current'), 'main');
  assert.equal(await git('rev-parse', 'HEAD'), record.baseSha);
  assert.equal(await git('status', '--porcelain'), status);
  assert.equal(await readFile(join(worktree.worktreePath, 'score.txt'), 'utf8'), '1\r\n');
});

test('缺失验收、补丁篡改、清单错配或主目录后续编辑都不产生分支', async t => {
  const { store, git, record, prepare, projectRoot } = await fixture(t);
  for (const [fields, reason] of [
    [{ status: 'awaiting' }, /没有已合入/],
    [{ patchBytes: 1 }, /补丁缺失/],
    [{ patchSha256: '0'.repeat(64) }, /补丁缺失/],
    [{ files: record.files.slice(1) }, /清单不一致/],
  ]) {
    store.saveChange({ ...record, ...fields });
    await assert.rejects(prepareRelease({ store, worktree: await prepare() }), reason);
  }
  store.saveChange(record);
  await writeFile(join(projectRoot, 'score.txt'), 'not reviewed\n');
  await assert.rejects(prepareRelease({ store, worktree: await prepare() }), /合入后文件已变动/);
  assert.equal(await git('branch', '--list', 'room/*'), '');
});
