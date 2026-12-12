import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fixtureAdapter } from '../lib/control/adapters/fixture.mjs';
import { defaultFixtures, readStream, startFixture } from '../tools/control-smoke.mjs';
import { createControlStore } from '../lib/control/store.mjs';
import { createProjectLocks } from '../lib/control/locks.mjs';
import {
  applyDirectWrite, createChanges, createShadowWorkspace, diffShadowWorkspace, mergeShadowWorkspace,
  rollbackDirectWrite, routeChange, validateProject,
} from '../lib/control/changes.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function fixture(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'ad-lock-shadow-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const projectRoot = join(dir, 'project');
  fs.mkdirSync(projectRoot);
  return { dir, projectRoot };
}

const modify = { path: 'file.txt', status: 'M' };
const routes = [
  ['缺省参数对象', { files: undefined }, 'isolated'],
  ['单文件零行', {}, 'direct'],
  ['新增 200 行', { added: 200 }, 'direct'],
  ['删除 200 行内容', { removed: 200 }, 'direct'],
  ['增删共 200 行', { added: 91, removed: 109 }, 'direct'],
  ['本次 201 行', { added: 100, removed: 101 }, 'isolated'],
  ['累计 200 行', { added: 100, runCumulative: { added: 99, removed: 1 } }, 'direct'],
  ['累计 201 行', { removed: 101, runCumulative: { added: 75, removed: 25 } }, 'isolated'],
  ['两个文件', { files: [modify, { ...modify, path: 'second' }] }, 'isolated'],
  ['没有文件', { files: [] }, 'isolated'],
  ['新建文件', { files: [{ status: 'A' }] }, 'isolated'],
  ['删除文件', { files: [{ status: 'D' }] }, 'isolated'],
  ['二进制', { isBinary: true }, 'isolated'],
  ['越界', { escapes: true }, 'isolated'],
];

for (const [name, overrides, expected] of routes) {
  test(`变更分流：${name}`, () => assert.equal(routeChange({ files: [modify], ...overrides }), expected));
}

test('直写保存原始字节和指纹，冲突回滚拒绝覆盖外部内容', t => {
  const { dir, projectRoot } = fixture(t);
  const options = { projectRoot, backupRoot: join(dir, 'backups'), roomId: 'room', changesetId: 'c_1', relpath: '原文.txt' };
  const target = join(projectRoot, options.relpath);
  const before = Buffer.from('原始\r\n');
  fs.writeFileSync(target, before);
  const manifest = applyDirectWrite({ ...options, content: '更新\n' });
  const backup = join(options.backupRoot, 'room', 'c_1');
  assert.deepEqual(JSON.parse(fs.readFileSync(join(backup, 'manifest.json'))), manifest);
  assert.deepEqual(fs.readFileSync(join(backup, 'files', options.relpath)), before);
  assert.equal(manifest.sha256Before, hash(before));
  assert.equal(manifest.sha256After, hash(fs.readFileSync(target)));
  fs.writeFileSync(target, '第三方改动');
  assert.throws(() => rollbackDirectWrite(options), { code: 'CONFLICT', statusCode: 409 });
  fs.writeFileSync(target, '更新\n');
  rollbackDirectWrite(options);
  assert.deepEqual(fs.readFileSync(target), before);
});

test('直写原子替换失败时保留原文件并清理临时文件', t => {
  const { dir, projectRoot } = fixture(t);
  const target = join(projectRoot, 'edit');
  fs.writeFileSync(target, 'original');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === target) throw new Error('simulated rename');
    return rename(from, to);
  });
  const options = { projectRoot, backupRoot: join(dir, 'backup'), roomId: 'room', changesetId: 'c_1', relpath: 'edit' };
  assert.throws(() => applyDirectWrite({ ...options, content: 'new' }), /simulated rename/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'original');
  assert.deepEqual(fs.readdirSync(projectRoot), ['edit']);
  assert.equal(fs.existsSync(join(options.backupRoot, 'room', 'c_1')), false);
});

test('非 Git 快照处理中文、长路径、新增文件和空目录，等待显式合入', async t => {
  const { dir, projectRoot } = fixture(t);
  assert.deepEqual(await validateProject(projectRoot), { kind: 'non-git', root: projectRoot });
  const longDir = ['中文目录', ...Array(3).fill('long'.repeat(16))];
  fs.mkdirSync(join(projectRoot, ...longDir), { recursive: true });
  fs.mkdirSync(join(projectRoot, '旧空目录'));
  fs.mkdirSync(join(projectRoot, 'node_modules'));
  fs.writeFileSync(join(projectRoot, 'node_modules', 'ignored'), 'ignored');
  const relpath = [...longDir, '原文.txt'].join('/');
  fs.writeFileSync(join(projectRoot, relpath), '原始\n');
  const shadow = createShadowWorkspace({ projectRoot, shadowDir: join(dir, 'shadow') });
  fs.writeFileSync(join(shadow.filesDir, relpath), '更新\n');
  fs.writeFileSync(join(shadow.filesDir, '新文件.txt'), '新增\n');
  fs.rmdirSync(join(shadow.filesDir, '旧空目录'));
  fs.mkdirSync(join(shadow.filesDir, '新空目录', '子目录'), { recursive: true });
  fs.mkdirSync(join(shadow.filesDir, 'node_modules'));
  fs.writeFileSync(join(shadow.filesDir, 'node_modules', 'unreviewable'), 'ignored');
  const diff = await diffShadowWorkspace({ baseDir: shadow.baseDir, currentShadowDir: shadow.filesDir, baseManifest: shadow.manifest });
  assert.equal(diff.requiresHumanMerge, true);
  assert.match(diff.diffText, /中文目录/);
  assert.match(diff.diffText, /新文件\.txt/);
  assert.deepEqual(diff.stats, { added: 2, removed: 1 });
  assert.deepEqual(diff.emptyDirs, { added: ['新空目录/子目录'], removed: ['旧空目录'] });
  assert.equal(fs.readFileSync(join(shadow.baseDir, relpath), 'utf8'), '原始\n');
  assert.equal(fs.readFileSync(join(projectRoot, relpath), 'utf8'), '原始\n');
  const journalPath = join(dir, 'shadow', 'apply.journal.jsonl');
  mergeShadowWorkspace({ projectRoot, baseManifest: shadow.manifest, shadowDir: shadow.filesDir, journalPath });
  assert.equal(fs.readFileSync(join(projectRoot, relpath), 'utf8'), '更新\n');
  assert.equal(fs.readFileSync(join(projectRoot, '新文件.txt'), 'utf8'), '新增\n');
  assert.equal(fs.existsSync(join(projectRoot, '旧空目录')), false);
  assert.deepEqual(fs.readdirSync(join(projectRoot, '新空目录', '子目录')), []);
  assert.match(fs.readFileSync(journalPath, 'utf8'), /sha256Before/);
});

test('合入前检查外部篡改，未触碰其他变更目标', t => {
  const { dir, projectRoot } = fixture(t);
  fs.writeFileSync(join(projectRoot, 'a'), 'A');
  fs.writeFileSync(join(projectRoot, 'b'), 'B');
  const shadow = createShadowWorkspace({ projectRoot, shadowDir: join(dir, 'shadow') });
  fs.writeFileSync(join(shadow.filesDir, 'a'), 'new A');
  fs.writeFileSync(join(shadow.filesDir, 'b'), 'new B');
  fs.writeFileSync(join(projectRoot, 'b'), 'external B');
  const journalPath = join(dir, 'apply.journal.jsonl');
  assert.throws(() => mergeShadowWorkspace({ projectRoot, baseManifest: shadow.manifest,
    shadowDir: shadow.filesDir, journalPath }), { statusCode: 409, code: 'CONFLICT', message: 'fingerprint_changed: b' });
  assert.equal(fs.readFileSync(join(projectRoot, 'a'), 'utf8'), 'A');
  assert.equal(fs.readFileSync(join(projectRoot, 'b'), 'utf8'), 'external B');
  assert.equal(fs.existsSync(journalPath), false);
});

test('合入中途失败按逆序恢复删除、修改及目录操作', t => {
  const { dir, projectRoot } = fixture(t);
  const before = { a: Buffer.from([255, 0, 12]), b: Buffer.from('B'), c: Buffer.from('C') };
  for (const [name, content] of Object.entries(before)) fs.writeFileSync(join(projectRoot, name), content);
  fs.mkdirSync(join(projectRoot, 'old-empty'));
  const shadow = createShadowWorkspace({ projectRoot, shadowDir: join(dir, 'shadow') });
  fs.unlinkSync(join(shadow.filesDir, 'a'));
  fs.writeFileSync(join(shadow.filesDir, 'b'), 'new B');
  fs.writeFileSync(join(shadow.filesDir, 'c'), 'new C');
  fs.rmdirSync(join(shadow.filesDir, 'old-empty'));
  fs.mkdirSync(join(shadow.filesDir, 'new-empty'));
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === join(projectRoot, 'c')) {
      assert.equal(fs.readFileSync(join(projectRoot, 'b'), 'utf8'), 'new B');
      assert.equal(fs.existsSync(join(projectRoot, 'a')), false);
      throw new Error('simulated merge failure');
    }
    return rename(from, to);
  });
  const journalPath = join(dir, 'apply.journal.jsonl');
  assert.throws(() => mergeShadowWorkspace({ projectRoot, baseManifest: shadow.manifest,
    shadowDir: shadow.filesDir, journalPath }), /simulated merge failure/);
  assert.deepEqual(fs.readdirSync(projectRoot).sort(), ['a', 'b', 'c', 'old-empty']);
  for (const [name, content] of Object.entries(before)) assert.deepEqual(fs.readFileSync(join(projectRoot, name)), content);
});

test('落盘锁在实例与独立进程之间互斥，心跳刷新且释放幂等', async t => {
  const { dir, projectRoot } = fixture(t);
  const lockDir = join(dir, 'locks');
  const first = createProjectLocks({ lockDir, heartbeatMs: 10 });
  const second = createProjectLocks({ lockDir });
  const meta = { roomId: 'room-1', runId: 'one' };
  const release = first.acquire(projectRoot, meta);
  t.after(release);
  assert.equal(first.holder(projectRoot), meta);
  const record = second.current(projectRoot);
  assert.equal(record.pid, process.pid);
  assert.throws(() => second.acquire(projectRoot, { roomId: 'room-2' }), { statusCode: 409, code: 'PROJECT_LOCKED' });
  const moduleUrl = new URL('../lib/control/locks.mjs', import.meta.url).href;
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { createProjectLocks } from ${JSON.stringify(moduleUrl)};
    try { createProjectLocks({ lockDir: process.argv[1] }).acquire(process.argv[2], { roomId: 'room-3' }); }
    catch (error) { process.stdout.write(error.code); }
  `, lockDir, projectRoot], { encoding: 'utf8' });
  assert.equal(output, 'PROJECT_LOCKED');
  await delay(35);
  assert.ok(second.current(projectRoot).heartbeatAt > record.heartbeatAt);
  release();
  const replacement = second.acquire(projectRoot, { roomId: 'room-2' });
  t.after(replacement);
  release();
  assert.equal(first.current(projectRoot).roomId, 'room-2');
  replacement();
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { createProjectLocks } from ${JSON.stringify(moduleUrl)};
    createProjectLocks({ lockDir: process.argv[1] }).acquire(process.argv[2], { roomId: 'exiting' });
  `, lockDir, projectRoot]);
  assert.equal(first.current(projectRoot).roomId, 'exiting');
  first.acquire(projectRoot)();
});

test('过期本机锁和远端锁可回收，旧释放不会删新锁', t => {
  const { dir, projectRoot } = fixture(t);
  const lockDir = join(dir, 'locks');
  const locks = createProjectLocks({ lockDir, staleMs: 1000 });
  const oldRelease = locks.acquire(projectRoot, { roomId: 'old' });
  t.after(oldRelease);
  const file = join(lockDir, hash(projectRoot).slice(0, 16) + '.lock');
  const original = JSON.parse(fs.readFileSync(file));
  fs.writeFileSync(file, JSON.stringify({ ...original, heartbeatAt: new Date(Date.now() - 2000).toISOString() }));
  const release = locks.acquire(projectRoot, { roomId: 'new' });
  t.after(release);
  oldRelease();
  assert.equal(locks.current(projectRoot).roomId, 'new');
  release();
  fs.writeFileSync(file, JSON.stringify({ ...original, hostname: hostname() + '-remote',
    heartbeatAt: new Date(Date.now() - 100_000).toISOString() }));
  assert.throws(() => locks.acquire(projectRoot), { code: 'PROJECT_LOCKED' });
  fs.writeFileSync(file, JSON.stringify({ ...original, hostname: hostname() + '-remote',
    heartbeatAt: new Date(Date.now() - 601_000).toISOString() }));
  locks.acquire(projectRoot)();
  assert.equal(fs.existsSync(file), false);
});

for (const kind of ['git', 'non-git']) {
  test(`${kind} 房间启用旧自动合入开关后依然须人工确认`, async t => {
    const { dir, projectRoot } = fixture(t);
    const control = join(dir, 'control');
    fs.mkdirSync(control);
    fs.writeFileSync(join(control, 'projects.json'), JSON.stringify({
      schema: 1, projects: [{ id: 'agent-dialogue', label: 'Shadow test', root: projectRoot }],
    }));
    fs.writeFileSync(join(projectRoot, 'edit.txt'), 'original\n');
    const fixtures = defaultFixtures();
    fixtures.set('claude-me', fixtureAdapter('claude-me', { respond(ctx) {
      if (ctx.mode === 'write') fs.writeFileSync(join(ctx.project, 'edit.txt'), 'changed\n');
      return '本轮已完成';
    } }));
    if (kind === 'git') {
      const git = (...args) => execFileSync('git', args, { cwd: projectRoot, encoding: 'utf8' }).trim();
      git('init', '-b', 'main');
      git('add', '.');
      const tree = git('write-tree');
      const commit = git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
        'commit-tree', tree, '-m', 'Fixture baseline');
      git('update-ref', 'HEAD', commit);
    }
    const worktreeRoot = join(dir, 'isolated');
    const start = () => startFixture(dir, { fixtures, options: { worktreeRoot } });
    let wire = await start();
    try {
      let { token } = await wire.bootstrap();
      const room = await wire.create(token, { memberIds: ['codex-me', 'claude-me'], allowMemberWrite: true, autoMerge: true, autoReview: false });
      const path = `/rooms/${room.id}`;
      const dispatch = await wire.write(path + '/messages', token, { text: '@claude-me edit', mode: 'write' });
      assert.equal(dispatch.status, 202);
      const stream = await readStream(wire.base, `/api/control${path}/events?after=${(await dispatch.json()).seq}`);
      try {
        const { data } = await stream.until(({ event, data }) => event === 'status'
          && data.memberId === 'claude-me' && ['idle', 'error'].includes(data.status));
        assert.equal(data.status, 'idle', JSON.stringify(data));
      } finally { stream.close(); }
      const roomDetail = await (await wire.request('/api/control' + path)).json();
      const change = roomDetail.changes.at(-1);
      assert.equal(change.status, 'awaiting');
      assert.equal(change.requiresHumanMerge, true);
      assert.equal(fs.readFileSync(join(projectRoot, 'edit.txt'), 'utf8'), 'original\n');
      const changePath = `${path}/changes/${change.changeId}`;
      if (kind === 'non-git') {
        const recordPath = join(control, 'changes', change.changeId + '.json');
        const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
        assert.equal(Object.hasOwn(record, 'shadowRoot'), false);
        const preview = await (await wire.request('/api/control' + changePath + '/diff')).json();
        assert.match(preview.diff, /\+changed/);
        await wire.close();
        fs.writeFileSync(join(record.worktreePath, 'edit.txt'), '未完成的返修\n');
        fs.writeFileSync(recordPath, JSON.stringify({ ...record, status: 'reviewing', shadowRoot: dirname(record.worktreePath) }));
        wire = await start();
        ({ token } = await wire.bootstrap());
        const restored = (await (await wire.request('/api/control' + path)).json()).changes.at(-1);
        assert.equal(restored.status, 'awaiting');
        for (const key of ['worktreePath', 'shadowRoot', 'projectRoot']) assert.equal(Object.hasOwn(restored, key), false);
        assert.equal(JSON.stringify(restored).includes(JSON.stringify(worktreeRoot).slice(1, -1)), false);
        assert.deepEqual(await (await wire.request('/api/control' + changePath + '/diff')).json(), preview);
      }
      const decision = await wire.write(changePath + '/decide', token, { decision: 'apply' });
      assert.equal(decision.status, 200);
      assert.equal(fs.readFileSync(join(projectRoot, 'edit.txt'), 'utf8'), 'changed\n');
    } finally { await wire.close(); }
  });
}

test('回收旧空锁、过期空 claim 和已退出进程的 claim', t => {
  const { dir, projectRoot } = fixture(t);
  const lockDir = join(dir, 'locks');
  const locks = createProjectLocks({ lockDir, incompleteStaleMs: 1000, claimStaleMs: 1000 });
  const file = join(lockDir, hash(projectRoot).slice(0, 16) + '.lock');
  const old = new Date(Date.now() - 30_000);
  fs.mkdirSync(lockDir);
  fs.writeFileSync(file, '');
  assert.throws(() => locks.acquire(projectRoot), { code: 'PROJECT_LOCKED' });
  fs.utimesSync(file, old, old);
  const emptyClaim = file + '.' + hash('').slice(0, 24) + '.reap';
  fs.writeFileSync(emptyClaim, '');
  fs.utimesSync(emptyClaim, old, old);
  locks.acquire(projectRoot)();
  assert.equal(fs.existsSync(emptyClaim), false);

  const child = execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  const lockId = 'old-generation';
  fs.writeFileSync(file, JSON.stringify({ lockId, pid: Number(child), hostname: hostname(), heartbeatAt: new Date().toISOString() }));
  const claim = file + '.' + hash(lockId).slice(0, 24) + '.reap';
  fs.writeFileSync(claim, JSON.stringify({ lockId: 'orphan-claim', pid: Number(child), hostname: hostname(),
    acquiredAt: new Date().toISOString() }));
  locks.acquire(projectRoot)();
  assert.deepEqual(fs.readdirSync(lockDir), []);
});

test('删除目录时保留 ignored 子树和必要的父目录', t => {
  const { dir, projectRoot } = fixture(t);
  const nested = join(projectRoot, 'outer', 'inner');
  fs.mkdirSync(join(nested, 'node_modules'), { recursive: true });
  fs.mkdirSync(join(nested, '.agentdialogue'));
  fs.writeFileSync(join(nested, 'node_modules', 'keep'), 'dependency');
  fs.writeFileSync(join(nested, '.agentdialogue', 'keep'), 'metadata');
  fs.writeFileSync(join(nested, 'delete.txt'), 'tracked');
  const shadow = createShadowWorkspace({ projectRoot, shadowDir: join(dir, 'shadow') });
  fs.rmSync(join(shadow.filesDir, 'outer'), { recursive: true });
  mergeShadowWorkspace({ projectRoot, baseManifest: shadow.manifest, shadowDir: shadow.filesDir,
    journalPath: join(dir, 'apply.journal.jsonl') });
  assert.equal(fs.existsSync(join(nested, 'delete.txt')), false);
  assert.equal(fs.readFileSync(join(nested, 'node_modules', 'keep'), 'utf8'), 'dependency');
  assert.equal(fs.readFileSync(join(nested, '.agentdialogue', 'keep'), 'utf8'), 'metadata');
});

for (const [name, revision] of [['清空', 'original\n'], ['超限', 'x'.repeat(51 * 1024 * 1024) + '\n']]) {
  test(`非 Git 返修${name}后人工合入上一版预览`, async t => {
    const { dir, projectRoot } = fixture(t);
    const worktreeRoot = join(dir, 'isolated');
    const store = createControlStore(dir, Date.now);
    const changes = createChanges({ store, worktreeRoot });
    const locks = createProjectLocks({ dataRoot: dir });
    const roomId = 'r_' + '1'.repeat(32);
    fs.mkdirSync(join(store.dataRoot, 'rooms', roomId), { recursive: true });
    store.state(roomId);
    const memberId = 'claude-me';
    const original = join(projectRoot, 'edit.txt');
    fs.writeFileSync(original, 'original\n');
    const ctx = await changes.prepare({ roomId, projectId: 'demo', projectRoot, memberId });
    const staged = join(ctx.worktreePath, 'edit.txt');
    const firstText = 'first preview\n'.repeat(700_000);
    fs.writeFileSync(staged, firstText);
    const first = await changes.finalize(ctx, { review: {} });
    const preview = changes.readDiff(roomId, first.changeId);
    assert.equal(preview.truncated, true);
    const revising = await changes.revise(first.changeId, { roomId, memberId });
    fs.writeFileSync(staged, revision);
    const fallback = await changes.finalize(revising, { review: {} });
    assert.equal(fallback.status, 'needs_human');
    assert.deepEqual(changes.readDiff(roomId, first.changeId), preview);
    const manifest = join(dirname(ctx.worktreePath), 'manifest.json');
    const saved = fs.readFileSync(manifest);
    fs.writeFileSync(manifest, '{');
    const decision = { roomId, changeId: first.changeId, decision: 'apply', locks };
    await assert.rejects(changes.decide(decision), { statusCode: 409, code: 'CONFLICT' });
    fs.writeFileSync(manifest, saved);
    assert.equal((await changes.decide(decision)).status, 'applied');
    assert.equal(fs.readFileSync(original, 'utf8') === firstText, true);
  });
}
