import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { permissionTool, scopedTarget, approvalFingerprint, approvalRisk, persistedTargets } from '../lib/control/tool-requests.mjs';

test('permissionTool normalizes aliases and command arrays', () => {
  assert.equal(permissionTool({ toolCall: { toolName: 'Glob' } }).name, 'list_files');
  assert.equal(permissionTool({ name: 'view_file' }).name, 'read');
  const name = 'execCommandApproval';
  assert.equal(permissionTool({ name, command: ['git', 'status'] }).command, 'git status');
  assert.deepEqual(permissionTool({ name, command: ['git', 1] }), { name, invalidReason: 'invalid_command' });
  assert.deepEqual(permissionTool({ name }), { name, invalidReason: 'missing_command' });
});

test('permissionTool extracts moves and validates native file targets', () => {
  const name = 'item/fileChange/requestApproval';
  const changes = [{ path: '/c:/old', kind: { movePath: '/c:/new' } }];
  assert.deepEqual(permissionTool({ name, changes, input: { changes: { extra: {} } } }).targets,
    ['c:/old', 'c:/new', 'extra']);
  assert.deepEqual(permissionTool({ name }), { name, invalidReason: 'missing_file_targets' });
  assert.deepEqual(permissionTool({ name, targets: [' '] }), { name, invalidReason: 'invalid_file_targets' });
});

test('scopedTarget normalizes nested paths and rejects root and escapes', () => {
  const root = join(tmpdir(), 'workspace');
  assert.equal(scopedTarget(root, join(root, 'src'), 'sub/../file'), 'src/file');
  for (const target of ['.', '..', '../outside', join(tmpdir(), 'outside')]) {
    assert.equal(scopedTarget(root, root, target), null);
  }
});

test('approvalFingerprint hashes file bytes and records missing files as null', context => {
  const root = mkdtempSync(join(tmpdir(), 'approval-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const hash = value => createHash('sha256').update(value).digest('hex');
  const fingerprint = targets => approvalFingerprint(root, targets, 'room');
  writeFileSync(join(root, 'file.txt'), 'hello');
  const excluded = ['.git/config', 'node_modules/pkg', 'data/state', '.agentdialogue/settings'];
  assert.equal(fingerprint(excluded), null);
  assert.equal(fingerprint([...excluded, 'file.txt']), hash('hello'));
  assert.equal(fingerprint(['missing']), hash(JSON.stringify([['missing', null]])));
  assert.throws(() => fingerprint(['.env']), { name: 'Error', message: 'Protected approval target' });
});

test('approvalRisk prioritizes R6 and destructive commands over normal tool risk', () => {
  assert.equal(approvalRisk({ name: 'Read' }, true), 'high');
  for (const command of ['rm file', 'Remove-Item file', 'git reset --hard']) {
    assert.equal(approvalRisk({ name: 'run_command', command }, false), 'high');
  }
  assert.equal(approvalRisk({ name: 'Read' }, false), 'low');
  assert.equal(approvalRisk({ name: 'Write' }, false), 'medium');
});

test('persistedTargets distinguishes plain paths from serialized lists', () => {
  assert.equal(persistedTargets([]), undefined);
  assert.equal(persistedTargets(['file']), 'file');
  assert.equal(persistedTargets(['[file]']), JSON.stringify(['[file]']));
  assert.equal(persistedTargets(['one', 'two']), JSON.stringify(['one', 'two']));
});
