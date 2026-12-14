import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { evaluatePermission, isReadOnlyTool } from '../lib/control/policy/gate.mjs';
import { formatRedlinesPrompt } from '../lib/control/policy/redlines.mjs';

const cmd = command => ({ name: 'run_command', command });
const decide = (tool, tier = 'full', ctx = {}, write = true) =>
  evaluatePermission({ room: { allowMemberWrite: write }, tier, ctx: { workspaceRoot: process.cwd(), ...ctx }, tool });

test('公开资料仅自动批准结构化查询，未知命令、上传和敏感请求不能伪装成读取', () => {
  const lookup = { name: 'WebFetch', url: 'https://docs.example.org/guide?q=node' };
  for (const tool of [lookup, { name: 'http', method: 'HEAD', url: lookup.url }, { name: 'WebSearch', query: 'Node.js 24' }]) {
    assert.equal(decide(tool, 'auto').decision, 'allow');
    assert.equal(decide(tool, 'full', {}, false).decision, 'allow');
  }
  for (const tool of [{ name: 'unregistered' }, cmd('node script.js'), { ...lookup, body: 'data' },
    { ...lookup, url: 'https://localhost/file' }, { ...lookup, url: 'https://192.168.1.1/' },
    { ...lookup, url: 'https://docs.example.org/?token=fixture' }]) {
    assert.equal(decide(tool, 'auto').decision, 'prompt');
    assert.equal(decide(tool, 'auto', {}, false).decision, 'deny');
  }
  assert.equal(decide({ ...lookup, method: 'POST' }, 'auto').rule, 'R4');
  assert.equal(decide({ ...lookup, headers: { Authorization: 'fixture' } }, 'full').rule, 'R4');
  assert.equal(decide({ name: 'WebSearch', query: 'ghp_fixture' }, 'full').rule, 'R2');
  assert.match(formatRedlinesPrompt(), /只授权点名的步骤，未点名的前置步骤另行确认/);
});

test('工具存在性查询与实际启动分开判断，组合命令指出受限操作', () => {
  for (const query of ['git status; Get-Command codex-gala', 'Get-Command -Name "claude-gala" -ErrorAction SilentlyContinue',
    'Get-Command codex-me,claude-me', 'Get-Command agy', 'Get-Command broco', 'where.exe codex-gala',
    'command -v claude-gala', 'pwsh -Command "Get-Command codex-gala"']) {
    assert.ok(isReadOnlyTool(cmd(query)), query);
    for (const tier of ['full', 'auto']) assert.equal(decide(cmd(query), tier).decision, 'allow', query);
  }
  for (const invocation of ['git status; Get-Command codex-gala; codex-gala', 'command claude',
    'pwsh -Command codex-me', '& (Get-Command claude-gala)', 'npx codex', 'echo ok && gemini']) {
    const result = decide(cmd(invocation));
    assert.equal(result.rule, 'R3', invocation);
    assert.match(result.reason, /代理/);
  }
  const blocked = decide(cmd('git status; git push origin private-branch'));
  assert.match(blocked.reason, /git push/);
  assert.doesNotMatch(blocked.reason, /private-branch/);
});

test('常规构建测试不能在只读中运行，自动批准不包含高风险参数和沙箱绕过', () => {
  for (const command of ['npm run check', 'npm test', 'npm run build', 'node --test test/example.test.mjs']) {
    assert.equal(decide(cmd(command), 'auto').decision, 'allow', command);
    assert.equal(decide(cmd(command), 'full', {}, false).decision, 'deny', command);
    assert.equal(decide({ ...cmd(command), BypassSandbox: true }, 'auto').decision, 'prompt', command);
  }
  for (const command of ['npm ci', 'npm run build && node arbitrary.js', 'npm test --script-shell=other',
    'npm run check > note.txt', 'npm test -- --custom', 'node --test --import=other']) {
    assert.equal(decide(cmd(command), 'auto').decision, 'prompt', command);
  }
});

test('授权目录仅在完整权限有效，跨房、凭据、路径跳转仍受保护', t => {
  const root = mkdtempSync(join(tmpdir(), 'awb-scope-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [workspaceRoot, projectRoot, extra, other] = ['tree', 'project', 'shared', 'private'].map(p => join(root, p));
  for (const path of [workspaceRoot, projectRoot, extra, other]) mkdirSync(path);
  const ctx = { workspaceRoot, cwd: workspaceRoot, projectRoot, worktreePaths: [workspaceRoot], roomId: 'ours', authorizedRoots: [extra] };
  const edit = target => ({ name: 'write_file', targets: [target] });
  const read = target => ({ name: 'read_file', target });
  const file = join(extra, 'file.txt');
  assert.equal(decide(read(file), 'full', ctx).decision, 'allow');
  assert.equal(decide(read(join(projectRoot, 'file.txt')), 'full', ctx).decision, 'allow');
  assert.equal(decide(read(file), 'auto', ctx).rule, 'R1');
  assert.equal(decide(read(file), 'full', { ...ctx, authorizedRoots: [] }).rule, 'R1');
  assert.equal(decide(read(join(other, 'file.txt')), 'full', ctx).rule, 'R1');
  assert.equal(decide(read(join(extra, '.env')), 'full', ctx).rule, 'R2');
  assert.equal(decide(read(join(extra, 'rooms', 'other', 'meta.json')), 'full', ctx).rule, 'R7');
  symlinkSync(other, join(extra, 'link'), 'junction');
  assert.equal(decide(read(join(extra, 'link', 'file.txt')), 'full', ctx).rule, 'R1');
  assert.equal(decide(edit('src/file.txt'), 'auto', ctx).decision, 'allow');
  const patch = type => ({ name: 'item/fileChange/requestApproval', targets: ['src/file.txt'],
    changes: [{ path: 'src/file.txt', kind: { type } }] });
  assert.equal(decide(patch('update'), 'auto', ctx).decision, 'allow');
  assert.equal(decide(patch('delete'), 'auto', ctx).decision, 'prompt');
  assert.equal(decide({ ...patch('add'), targets: ['src/file.txt', '.env'] }, 'auto', ctx).rule, 'R2');
  assert.equal(decide({ ...edit('src/file.txt'), BypassSandbox: true }, 'auto', ctx).decision, 'prompt');
  assert.equal(decide(edit('src/file.txt'), 'auto', { ...ctx, worktreePaths: [] }).decision, 'prompt');
  assert.equal(decide(edit('AGENTS.md'), 'auto', ctx).rule, 'R6');
  assert.equal(decide(edit('.env'), 'auto', ctx).rule, 'R2');
  assert.equal(decide(edit('src/file.txt'), 'auto', ctx, false).decision, 'deny');
});
