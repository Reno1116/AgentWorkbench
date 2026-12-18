import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { lstatSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { interruptedChanges } from './interrupted-changes.mjs';
import * as git from './git.mjs';
import { ControlError, pathKey, projectPath, requireProjectDirectory, safePath } from './security.mjs';
import { readControlFile, writeAtomic } from './store.mjs';

import { canDecideChange, decideRejectMessage, diffBuffer, emptyChangeOutcome, maxFiles, patchLimitReason, previewLimit } from './patch-limits.mjs';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const missing = () => new ControlError(404, 'CHANGE_NOT_FOUND', '变更不存在');
const stale = () => new ControlError(409, 'CHANGE_STALE', '变更的工作树已失效');
const conflict = (reason = '变更与主工作区冲突', conflictingFiles = []) =>
  Object.assign(new ControlError(409, 'CHANGE_CONFLICT', reason), { conflictingFiles });
const notGit = () => new ControlError(409, 'PROJECT_NOT_GIT', '仅支持对 Git 仓库执行写入');
const exists = path => Boolean(lstatSync(path, { throwIfNoEntry: false }));
const exec = promisify(execFile);

export function validVerify(value) {
  return typeof value?.command === 'string' && Boolean(value.command.trim()) && !value.command.includes('\0')
    && Array.isArray(value.args) && value.args.every(arg => typeof arg === 'string' && !arg.includes('\0'))
    && (value.timeoutMs === undefined || (Number.isSafeInteger(value.timeoutMs)
      && value.timeoutMs > 0 && value.timeoutMs <= 2_147_483_647));
}

export function repoLockKey(projectRoot) {
  try { return pathKey(realpathSync.native(projectRoot)); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return pathKey(resolve(projectRoot));
  }
}

function overlappingPaths(projectRoot, paths, files) {
  const targets = files.map(({ path }) => pathKey(resolve(projectRoot, path)));
  return [...new Set(paths.filter(path => {
    const key = pathKey(resolve(projectRoot, path));
    return targets.some(target => key === target || key.startsWith(target + sep) || target.startsWith(key + sep));
  }))].sort();
}

async function findOverlappingDirtyFiles(projectRoot, files) {
  return overlappingPaths(projectRoot, await git.statusPorcelain(projectRoot), files);
}

function patchConflict(error, files) {
  const paths = files.map(({ path }) => path);
  const errors = String(error.stderr ?? '').split(/\r?\n/);
  const reported = paths.filter(path => errors.some(line =>
    line.startsWith(`error: ${path}:`) || line.startsWith(`error: patch failed: ${path}:`)));
  return conflict('变更与主工作区冲突，Git 补丁校验或应用失败', reported.length ? reported : paths);
}

function fileFingerprint(root, path) {
  const target = resolve(root, path);
  if (!pathKey(target).startsWith(pathKey(root) + sep)) throw conflict();
  let entry;
  try { entry = lstatSync(target, { throwIfNoEntry: false }); }
  catch (error) { if (error.code !== 'ENOTDIR') throw error; }
  if (!entry) return null;
  if (pathKey(realpathSync.native(dirname(target))) !== pathKey(dirname(target))) throw conflict();
  if (entry.isDirectory()) return 'directory';
  if (entry.isSymbolicLink()) return `${entry.mode}:${hash(fs.readlinkSync(target, { encoding: 'buffer' }))}`;
  if (!entry.isFile()) throw conflict();
  return `${entry.mode}:${hash(readFileSync(target))}`;
}

async function baseFor(root) {
  try {
    if (pathKey(await git.topLevel(root)) === pathKey(root)) return await git.headSha(root);
  } catch { /* Missing repository or initial commit. */ }
  throw notGit();
}

export function createChanges({ store, worktreeRoot = process.env.AGENT_DIALOGUE_WORKTREE_ROOT || join(dirname(resolve('.')), '.worktrees') }) {
  const patchFile = (id, revision) => store.changePath(id, revision ? `${revision}.patch` : 'patch');
  const isShadow = record => record.kind === 'non-git' || Boolean(record.shadowRoot);
  const recordPatch = record => patchFile(record.changeId, record.shadowRevision);

  // Older shadow records included an absolute path that the store could replay in room summaries.
  if (store.dataRoot) {
    const directory = dirname(store.changePath('c_0', 'json'));
    if (lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
      for (const name of fs.readdirSync(directory).filter(name => /^c_[a-f0-9-]+\.json$/.test(name))) {
        const saved = store.change(name.slice(0, -5));
        if (saved?.shadowRoot) {
          const { shadowRoot, ...record } = saved;
          store.saveChange({ ...record, kind: 'non-git' });
        }
      }
    }
  }

  function shadowDirectory(record) {
    if (!isShadow(record)) return undefined;
    const expected = safePath(resolve(worktreeRoot), record.projectId, record.changeId);
    if (pathKey(record.worktreePath) !== pathKey(join(expected, 'files'))) throw stale();
    return expected;
  }

  const publishedShadow = (directory, revision) => safePath(directory, 'previews', revision);

  function removePatches(changeId) {
    const patch = patchFile(changeId);
    const directory = dirname(patch);
    if (!exists(directory)) return;
    for (const name of fs.readdirSync(directory)) {
      if (name.startsWith(changeId + '.') && name.endsWith('.patch')) rmSync(join(directory, name), { force: true });
    }
  }

  async function prepare({ roomId, projectId, projectRoot, memberId }, options = {}) {
    const { kind } = await validateProject(projectRoot);
    const baseSha = kind === 'git' ? await baseFor(projectRoot) : undefined;
    const changeId = `c_${randomUUID()}`;
    const worktreePath = safePath(resolve(worktreeRoot), projectId, changeId);
    if (pathKey(worktreePath).startsWith(pathKey(projectRoot) + sep)) {
      throw new ControlError(409, 'INVALID_PATH', '写入工作树必须位于主工作区之外');
    }
    const shadowRoot = kind === 'non-git' ? worktreePath : undefined;
    const ctx = { changeId, roomId, projectId, projectRoot, memberId, baseSha, kind,
      worktreePath: shadowRoot ? join(shadowRoot, 'files') : worktreePath };
    const pending = { ...ctx, status: 'preparing', createdAt: store.at() };
    store.saveChange({ ...pending, workspaceReady: false });
    try {
      mkdirSync(dirname(worktreePath), { recursive: true });
      if (shadowRoot) ctx.shadowBaseHash = createShadowWorkspace({ projectRoot, shadowDir: shadowRoot }).rootHash;
      else await git.worktreeAdd(projectRoot, worktreePath, baseSha, options);
      store.saveChange({ ...pending, shadowBaseHash: ctx.shadowBaseHash });
    }
    catch (error) {
      try { await discardEmpty(ctx); }
      catch { /* Keep the preparing record for recovery. */ }
      options.signal?.throwIfAborted();
      throw new ControlError(500, 'WORKTREE_ERROR', shadowRoot
        ? '影子工作区创建失败，请检查文件类型和目录权限'
        : git.worktreeFailure(error));
    }
    return ctx;
  }

  async function cleanup(record) {
    const { projectRoot, worktreePath } = record;
    const shadowRoot = shadowDirectory(record);
    if (shadowRoot) {
      rmSync(shadowRoot, { recursive: true, force: true });
      return;
    }
    const wasPresent = exists(worktreePath);
    try { await git.worktreeRemove(projectRoot, worktreePath); }
    catch (error) { if (wasPresent || exists(worktreePath)) throw error; }
  }

  async function discardEmpty(ctx) {
    if (store.change(ctx.changeId)?.status !== 'preparing') return;
    await cleanup(ctx);
    removePatches(ctx.changeId);
    rmSync(store.changePath(ctx.changeId, 'json'), { force: true });
  }

  const abandon = interruptedChanges({ store, worktreeRoot, finalize, cleanup, removePatches });

  function publish(record, message) {
    const { projectRoot, worktreePath, shadowRoot, shadowHash, shadowBaseHash, shadowRevision, patchSha256, appliedFingerprint, ...summary } = record;
    store.saveChange(shadowRoot ? { ...record, shadowRoot: undefined, kind: 'non-git' } : record);
    store.log(record.roomId, [
      { type: 'change', ...summary },
      ...(message ? [{ type: 'message', role: 'system', kind: 'status', text: message }] : []),
    ]);
    return summary;
  }

  async function finalize(ctx, { review, signal } = {}) {
    let files = [];
    let patch;
    let shadowHash;
    const shadowRoot = shadowDirectory(ctx);
    const shadowRevision = shadowRoot ? randomUUID() : undefined;
    const snapshot = shadowRoot ? publishedShadow(shadowRoot, shadowRevision) : undefined;
    try {
      try {
        if (shadowRoot) {
          const baseManifest = shadowManifest(shadowRoot, ctx.shadowBaseHash);
          ctx.shadowBaseHash ??= baseManifest.rootHash;
          copyShadowPreview(ctx.worktreePath, snapshot, baseManifest.ignore);
          const diff = await diffShadowWorkspace({ baseDir: join(shadowRoot, 'base'),
            baseManifest, currentShadowDir: snapshot });
          files = diff.files;
          shadowHash = diff.shadowHash;
          if (files.length <= maxFiles) patch = Buffer.from(diff.diffText);
        } else {
          await git.stageIntentToAdd(ctx.worktreePath);
          files = await git.diffNumstat(ctx.worktreePath, ctx.baseSha);
          if (files.length <= maxFiles) patch = await git.diffBinary(ctx.worktreePath, ctx.baseSha);
        }
      } catch (error) {
        if (error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw error;
      }
      signal?.throwIfAborted();
      if (patch?.length === 0) {
        const ignored = ctx.status === 'reviewing' || shadowRoot ? [] : await git.ignoredEntries(ctx.worktreePath);
        const preserved = emptyChangeOutcome(ctx, { review, ignored, at: store.at() });
        if (preserved) return publish(...preserved);
        await discardEmpty(ctx);
        return { empty: true };
      }
      const limitReason = patchLimitReason(files, patch);
      const tooLarge = Boolean(limitReason);
      const at = store.at();
      const record = {
        ...ctx, checkoutHead: shadowRoot ? undefined : await git.headSha(ctx.worktreePath),
        requiresHumanMerge: true, shadowHash, shadowRevision: patch ? shadowRevision : undefined, files: files.slice(0, maxFiles), added: files.reduce((sum, file) => sum + file.added, 0),
        removed: files.reduce((sum, file) => sum + file.removed, 0),
        truncated: tooLarge || patch.length > previewLimit,
        status: tooLarge ? 'too_large' : review ? 'reviewing' : 'awaiting', createdAt: ctx.createdAt ?? at, updatedAt: at,
        review, limitReason, patchBytes: patch?.length,
      };
      if (tooLarge) {
        if (ctx.status === 'reviewing') return publish({ ...ctx, requiresHumanMerge: true, status: 'needs_human', updatedAt: at,
          review: { ...review, reason: `返修${limitReason}。当前可批准的是上一版，处理前请先备份返修工作树 ${ctx.changeId}` } }, '返修补丁超过存储上限，已保留上一版补丁供人工决定');
        record.shadowRevision = undefined;
      } else {
        writeAtomic(recordPatch(record), patch);
        record.patchSha256 = hash(patch);
      }
      const summary = publish(record);
      if (shadowRoot && ctx.shadowRevision && ctx.shadowRevision !== record.shadowRevision) {
        rmSync(publishedShadow(shadowRoot, ctx.shadowRevision), { recursive: true, force: true });
        rmSync(recordPatch(ctx), { force: true });
      }
      return summary;
    } finally {
      if (snapshot && store.change(ctx.changeId)?.shadowRevision !== shadowRevision) {
        rmSync(snapshot, { recursive: true, force: true });
        rmSync(patchFile(ctx.changeId, shadowRevision), { force: true });
      }
    }
  }

  function owned(roomId, changeId) {
    if (!/^c_[a-f0-9-]+$/.test(changeId)) throw missing();
    const record = store.change(changeId);
    if (record?.roomId !== roomId || record.status === 'preparing') throw missing();
    return record;
  }

  function readDiff(roomId, changeId) {
    const record = owned(roomId, changeId);
    const patch = readControlFile(recordPatch(record));
    if (!patch) throw missing();
    return { changeId, diff: patch.subarray(0, previewLimit).toString('utf8'), truncated: patch.length > previewLimit };
  }

  function reviewPatch(record) {
    const patch = readControlFile(recordPatch(record));
    if (!patch || hash(patch) !== record.patchSha256) {
      throw conflict('变更与主工作区冲突，补丁缺失或与审核版本不一致', record.files.map(({ path }) => path));
    }
    return patch;
  }

  async function apply(record, signal, beforeWrite) {
    const { projectRoot, files } = record;
    reviewPatch(record);
    const shadowRoot = shadowDirectory(record);
    if (shadowRoot) {
      const baseManifest = shadowManifest(shadowRoot, record.shadowBaseHash);
      const source = record.shadowRevision ? publishedShadow(shadowRoot, record.shadowRevision) : record.worktreePath;
      if (!lstatSync(source, { throwIfNoEntry: false })?.isDirectory()) throw stale();
      signal?.throwIfAborted();
      return mergeShadowWorkspace({ projectRoot, baseManifest, shadowDir: source,
        expectedShadowHash: record.shadowHash, journalPath: join(shadowRoot, 'apply.journal.jsonl') });
    }
    const patchPath = recordPatch(record);
    try {
      await baseFor(projectRoot);
      async function checkDirty() {
        const dirty = await findOverlappingDirtyFiles(projectRoot, files);
        if (dirty.length) throw conflict('变更与主工作区冲突，目标路径已有本地改动', dirty);
      }
      await checkDirty();
      await git.applyCheck(projectRoot, patchPath);
      await checkDirty();
    } catch (error) {
      if (error instanceof ControlError) throw error;
      throw patchConflict(error, files);
    }
    try {
      reviewPatch(record);
      signal?.throwIfAborted();
      beforeWrite?.();
      await git.applyPatch(projectRoot, patchPath);
    } catch (error) {
      if (error instanceof ControlError || signal?.aborted) throw error;
      throw patchConflict(error, files);
    }
  }

  async function revise(changeId, { roomId, memberId }) {
    const record = owned(roomId, changeId);
    const expected = safePath(resolve(worktreeRoot), record.projectId, changeId);
    const shadowRoot = shadowDirectory(record);
    const workspace = shadowRoot ? join(shadowRoot, 'files') : expected;
    if (record.status !== 'reviewing' || record.memberId !== memberId
      || pathKey(record.worktreePath) !== pathKey(workspace)
      || !lstatSync(workspace, { throwIfNoEntry: false })?.isDirectory()) throw stale();
    if (shadowRoot) {
      const manifest = shadowManifest(shadowRoot, record.shadowBaseHash);
      if (scanWorkspace(join(shadowRoot, 'base'), manifest.ignore).rootHash !== manifest.rootHash) throw stale();
      if (!record.shadowRevision) {
        // Preserve a pre-upgrade preview before allowing a reviser to overwrite its files.
        const patch = reviewPatch(record);
        const revision = randomUUID();
        const snapshot = publishedShadow(shadowRoot, revision);
        try {
          copyShadowPreview(workspace, snapshot, manifest.ignore);
          if (scanWorkspace(snapshot, manifest.ignore).rootHash !== record.shadowHash) throw fingerprintChanged('shadow');
          const next = { ...record, shadowRevision: revision };
          writeAtomic(recordPatch(next), patch);
          store.saveChange(next);
          return next;
        } catch (error) {
          rmSync(snapshot, { recursive: true, force: true });
          rmSync(patchFile(changeId, revision), { force: true });
          throw error;
        }
      }
    } else if (pathKey(await git.topLevel(expected)) !== pathKey(expected)
      || await git.headSha(expected) !== (record.checkoutHead ?? record.baseSha)) throw stale();
    return record;
  }

  async function autoApply({ roomId, changeId, locks, summary, signal }) {
    const record = owned(roomId, changeId);
    const canApply = current => current.status === 'reviewing' && current.review?.verdict === 'pass'
      && current.patchSha256 === record.patchSha256;
    if (!canApply(record)) return;
    const handoff = (code, reason, files, options) => publish({ ...record, status: 'needs_human',
      requiresHumanMerge: true, conflict: { code, reason, files, options }, updatedAt: store.at() },
    `自动落地暂停，已保留候选改动。${reason}\n冲突文件：${files.length ? files.map(file => JSON.stringify(file)).join('、') : '无'}\n`
      + options.map((option, index) => `${index + 1}. ${option}`).join('\n'));
    let release;
    try {
      release = locks.acquire(repoLockKey(record.projectRoot), { roomId, changeId, decision: 'auto_apply' });
    } catch (error) {
      if (error.code !== 'PROJECT_LOCKED') throw error;
      return handoff(error.code, '同仓锁冲突，另一房间或回合正在处理该仓库的落地操作', [],
        ['等待仓库锁释放后，在改动面板重试应用', '保留主工作区现状并作废本变更']);
    }
    try {
      if (!canApply(owned(roomId, changeId))) return;
      if (isShadow(record)) {
        return publish({ ...record, status: 'awaiting', autoMergeReason: '非 Git 工作区需人工确认', updatedAt: store.at() });
      }
      const checkApproved = () => {
        const room = store.room(roomId);
        if (!canApply(owned(roomId, changeId)) || !room.allowMemberWrite || !room.autoReview || !room.autoMerge || room.archived) {
          throw new ControlError(409, 'AUTO_APPLY_CANCELLED', '自动落地已取消，等待人工确认');
        }
      };
      try {
        await revise(changeId, { roomId, memberId: record.memberId });
        await apply(record, signal, checkApproved);
      } catch (error) {
        if (!canApply(owned(roomId, changeId))) return;
        if (error.code === 'AUTO_APPLY_CANCELLED' || signal?.aborted) {
          return publish({ ...record, status: 'awaiting', updatedAt: store.at() }, '自动落地已取消，等待人工确认');
        }
        if (error.code !== 'CHANGE_CONFLICT') throw error;
        const options = ['先提交或暂存主工作区当前未提交改动，再应用本变更（可用 Git stash 保存并移出工作区和暂存区）',
          '若不需要主工作区旧改动，先还原冲突文件再应用', '若当前版本已变化，基于当前版本重新生成并审核补丁',
          '保留主工作区现状并作废本变更'];
        return handoff(error.code, error.message, error.conflictingFiles, options);
      }

      const title = summary?.split(/[\r\n]+/).find(line => line.trim())?.trim().replace(/^(?:@[\w-]+\s+)+/, '') || '应用审核通过的变更';
      const suffix = `（${record.files.length} 个文件）`;
      const suggestedCommit = `feat: ${title.slice(0, 72 - 6 - suffix.length).replace(/[\uD800-\uDBFF]$/, '').trimEnd()}${suffix}`;
      let appliedFingerprint;
      try { appliedFingerprint = record.files.map(({ path }) => fileFingerprint(record.projectRoot, path)); }
      catch { /* If the postimage cannot be verified, revert must fail closed. */ }
      const applied = { ...record, status: 'applied', auto: true, requiresHumanMerge: false, appliedFingerprint,
        suggestedCommit, updatedAt: store.at() };
      store.saveChange(applied);
      let cleanupNote = '';
      try { await cleanup(record); }
      catch { cleanupNote = ' 工作树清理失败，已保留在现场。'; }
      const revertNote = appliedFingerprint ? '如需撤销可在右侧一键回退' : '未能校验落地后的文件，需人工撤销';
      return publish(applied, `变更已自动落地到主工作区（${record.files.length} 个文件，+${record.added}/-${record.removed}）。`
        + `建议本地提交信息：${suggestedCommit}（未自动提交或推送，${revertNote}）${cleanupNote}`);
    } finally { release(); }
  }

  async function decide({ roomId, changeId, decision, locks }) {
    if (!['apply', 'discard'].includes(decision)) throw new ControlError(400, 'INVALID_INPUT', '变更决定无效');
    const { projectRoot } = owned(roomId, changeId);
    const release = locks.acquire(repoLockKey(projectRoot), { roomId, changeId, decision });
    try {
      const record = owned(roomId, changeId);
      if (record.status === 'stale') throw stale();
      if (!canDecideChange(record.status, decision)) {
        throw new ControlError(409, 'CHANGE_NOT_AWAITING', decideRejectMessage(record.status));
      }
      const update = (status, message) => publish({ ...record, status, conflict: undefined, requiresHumanMerge: false, updatedAt: store.at() }, message);
      if (decision === 'discard') {
        await cleanup(record);
        removePatches(changeId);
        return update('discarded');
      }
      if (!exists(record.worktreePath)) {
        update('stale');
        throw stale();
      }
      await apply(record);
      // Record the successful write even if cleanup fails, so a retry cannot apply it twice.
      let summary;
      try { await cleanup(record); }
      finally { summary = update('applied', '变更已应用到主工作区'); }
      return summary;
    } finally {
      release();
    }
  }

  async function revert({ roomId, changeId, locks }) {
    const { projectRoot } = owned(roomId, changeId);
    const release = locks.acquire(repoLockKey(projectRoot), { roomId, changeId, decision: 'revert' });
    try {
      const record = owned(roomId, changeId);
      if (record.status !== 'applied' || record.auto !== true) {
        throw new ControlError(409, 'CHANGE_NOT_REVERTIBLE', '仅可回退仍处于已合入状态的自动变更');
      }
      const patchPath = patchFile(changeId);
      const fingerprints = Array.isArray(record.appliedFingerprint) ? record.appliedFingerprint : [record.appliedFingerprint];
      function checkPostimage() {
        reviewPatch(record);
        if (!fingerprints.length || fingerprints.length !== record.files.length
          || record.files.some(({ path }, index) => fileFingerprint(projectRoot, path) !== fingerprints[index])) throw conflict();
      }
      try {
        checkPostimage();
        await baseFor(projectRoot);
        await git.applyReverseCheck(projectRoot, patchPath);
        const { stdout } = await exec('git', ['diff', '--cached', '--no-renames', '--name-only', '-z', '--'], { cwd: projectRoot, windowsHide: true });
        if (overlappingPaths(projectRoot, stdout.split('\0').filter(Boolean), record.files).length) {
          throw new ControlError(409, 'REVERT_CONFLICT', '目标文件存在已暂存的改动，已拒绝回退');
        }
        checkPostimage();
        await git.applyReversePatch(projectRoot, patchPath);
      } catch (error) {
        if (error instanceof ControlError && error.code === 'REVERT_CONFLICT') throw error;
        throw new ControlError(409, 'REVERT_CONFLICT', '目标文件已变化或补丁校验失败，已拒绝回退');
      }
      const at = store.at();
      return publish({ ...record, status: 'reverted', revertedAt: at, updatedAt: at }, '已回退自动合入的改动');
    } finally { release(); }
  }

  async function removeRoom(roomId) {
    for (const record of store.roomChanges(roomId)) {
      await cleanup(record);
      removePatches(record.changeId);
      rmSync(store.changePath(record.changeId, 'json'), { force: true });
    }
  }

  return { prepare, finalize, abandon, discardRelease: discardEmpty, readDiff, reviewPatch, revise, publish, autoApply, decide, revert, removeRoom, validateProject };
}

export function routeChange({ files = [], added = 0, removed = 0, isBinary = false, escapes = false,
  runCumulative = { added: 0, removed: 0 } } = {}) {
  const lines = added + removed;
  return escapes || isBinary || files.length !== 1 || files[0].status !== 'M' || files[0].binary
    || lines > 200 || runCumulative.added + runCumulative.removed + lines > 200
    ? 'isolated' : 'direct';
}

const invalidWorkspace = () => new ControlError(400, 'INVALID_PATH', '工作区路径必须指向目录内的普通文件或目录');
const fingerprintChanged = path => new ControlError(409, 'CONFLICT', `fingerprint_changed: ${path}`);
const defaultIgnore = ['.git', 'node_modules', '.agentdialogue'];

function workspacePath(root, path) {
  if (typeof path !== 'string' || path.split('/').some(part => !part || part === '.' || part === '..') || path.includes('\\')) {
    throw invalidWorkspace();
  }
  return projectPath(join(root, path));
}

function entryAt(root, path) {
  const target = workspacePath(root, path);
  let parent = root;
  for (const part of path.split('/')) {
    parent = join(parent, part);
    const entry = lstatSync(parent, { throwIfNoEntry: false });
    if (!entry) return { target };
    if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) throw invalidWorkspace();
    if (parent === target) return { target, entry };
    if (!entry.isDirectory()) return { target };
  }
}

function outsideWorkspace(root, artifact) {
  const rel = relative(pathKey(root), pathKey(artifact));
  if (!rel || (!isAbsolute(rel) && !rel.startsWith('..' + sep) && rel !== '..')) {
    throw invalidWorkspace();
  }
}

function atomicFile(target, content, mode) {
  const temp = join(dirname(target), `.agentdialogue-${randomUUID()}.tmp`);
  const fd = fs.openSync(temp, 'wx', mode & 0o777);
  try {
    try {
      fs.writeFileSync(fd, content);
      fs.chmodSync(temp, mode & 0o777);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(temp, target);
  } finally { rmSync(temp, { force: true }); }
}

function directBackup(projectRoot, backupRoot, roomId, changesetId) {
  const folder = safePath(resolve(backupRoot), roomId, changesetId);
  outsideWorkspace(projectRoot, folder);
  return folder;
}

export function applyDirectWrite({ projectRoot, backupRoot, roomId, changesetId, relpath, content }) {
  const root = requireProjectDirectory(projectRoot);
  const { target, entry } = entryAt(root, relpath);
  if (!entry?.isFile()) throw invalidWorkspace();
  const before = readFileSync(target);
  const after = Buffer.from(content);
  const dir = directBackup(root, backupRoot, roomId, changesetId);
  mkdirSync(dirname(dir), { recursive: true });
  mkdirSync(dir);
  const backup = workspacePath(join(dir, 'files'), relpath);
  const manifest = { relpath, sha256Before: hash(before), sha256After: hash(after),
    sizeBefore: before.length, mtimeMs: entry.mtimeMs, mode: entry.mode };
  try {
    writeAtomic(backup, before);
    writeAtomic(join(dir, 'manifest.json'), JSON.stringify(manifest));
    if (hash(readFileSync(target)) !== manifest.sha256Before) throw fingerprintChanged(relpath);
    atomicFile(target, after, entry.mode);
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  return manifest;
}

export function rollbackDirectWrite({ projectRoot, backupRoot, roomId, changesetId }) {
  const root = requireProjectDirectory(projectRoot);
  const dir = directBackup(root, backupRoot, roomId, changesetId);
  const manifest = JSON.parse(readControlFile(join(dir, 'manifest.json')));
  const { relpath, sha256Before, sha256After, mode } = manifest;
  const { target, entry } = entryAt(root, relpath);
  const backup = entryAt(join(dir, 'files'), relpath);
  if (!entry?.isFile() || !backup.entry?.isFile()) throw fingerprintChanged(relpath);
  const original = readFileSync(backup.target);
  const current = hash(readFileSync(target));
  if (hash(original) !== sha256Before || (current !== sha256After && current !== sha256Before)) {
    throw fingerprintChanged(relpath);
  }
  if (current !== sha256Before) atomicFile(target, original, mode ?? entry.mode);
  if (hash(readFileSync(target)) !== sha256Before) throw fingerprintChanged(relpath);
  return manifest;
}
export const rollbackDirect = rollbackDirectWrite;

export async function isGitRepo(projectRoot) {
  try { return pathKey(await git.topLevel(projectRoot)) === pathKey(projectRoot); }
  catch (error) {
    if (error.code === 128 && /not a git repository/i.test(String(error.stderr))) return false;
    throw error;
  }
}

export async function validateProject(projectRoot) {
  const root = requireProjectDirectory(projectRoot);
  return { kind: await isGitRepo(root) ? 'git' : 'non-git', root };
}

function scanWorkspace(root, ignore, visitFile) {
  root = requireProjectDirectory(root);
  const files = [];
  const emptyDirs = [];
  const ignored = new Set(ignore.map(name => name.toLowerCase()));
  let hasIgnoredEntries = false;
  function walk(path) {
    const dir = path ? workspacePath(root, path) : root;
    const entries = fs.readdirSync(dir);
    const names = entries.filter(name => !ignored.has(name.toLowerCase())).sort();
    hasIgnoredEntries ||= entries.length !== names.length;
    if (path && !names.length) emptyDirs.push(path);
    for (const name of names) {
      const child = path ? path + '/' + name : name;
      const target = workspacePath(root, child);
      const entry = lstatSync(target);
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile()) {
        const bytes = readFileSync(target);
        files.push({ path: child, size: bytes.length, mtimeMs: entry.mtimeMs, sha256: hash(bytes), mode: entry.mode });
        visitFile?.(child, bytes, entry);
      } else throw invalidWorkspace();
    }
  }
  walk('');
  const rootHash = workspaceHash(files, emptyDirs);
  return { files, emptyDirs, rootHash, ignore: [...ignore], hasIgnoredEntries };
}

const workspaceHash = (files, emptyDirs) => hash(JSON.stringify([files.map(({ path, sha256 }) => [path, sha256]), emptyDirs]));

function shadowManifest(dir, expectedHash) {
  try {
    const manifest = JSON.parse(readControlFile(join(dir, 'manifest.json')));
    if (Array.isArray(manifest.ignore) && manifest.ignore.every(name => typeof name === 'string')
      && Array.isArray(manifest.files) && Array.isArray(manifest.emptyDirs)
      && workspaceHash(manifest.files, manifest.emptyDirs) === manifest.rootHash
      && (!expectedHash || manifest.rootHash === expectedHash)) return manifest;
  } catch { /* Unreadable and malformed manifests both invalidate the preview. */ }
  throw fingerprintChanged('base manifest');
}

function copyShadowPreview(source, destination, ignore) {
  mkdirSync(destination, { recursive: true });
  const manifest = scanWorkspace(source, ignore, (path, bytes, entry) => {
    const target = workspacePath(destination, path);
    mkdirSync(dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes, { mode: entry.mode, flag: 'wx' });
  });
  for (const path of manifest.emptyDirs) mkdirSync(workspacePath(destination, path), { recursive: true });
}

export function createShadowWorkspace({ projectRoot, shadowDir, ignore = defaultIgnore }) {
  const root = requireProjectDirectory(projectRoot);
  shadowDir = resolve(shadowDir);
  outsideWorkspace(root, shadowDir);
  mkdirSync(dirname(shadowDir), { recursive: true });
  requireProjectDirectory(dirname(shadowDir));
  mkdirSync(shadowDir);
  const filesDir = join(shadowDir, 'files');
  const baseDir = join(shadowDir, 'base');
  try {
    mkdirSync(filesDir);
    mkdirSync(baseDir);
    const manifest = scanWorkspace(root, ignore, (path, bytes, entry) => {
      const editable = workspacePath(filesDir, path);
      const baseline = workspacePath(baseDir, path);
      mkdirSync(dirname(editable), { recursive: true });
      mkdirSync(dirname(baseline), { recursive: true });
      fs.writeFileSync(editable, bytes, { mode: entry.mode });
      try { fs.linkSync(editable, baseline); }
      catch { fs.copyFileSync(editable, baseline); return; }
      // Detach the editable inode before a worker can modify it in place.
      atomicFile(editable, bytes, entry.mode);
    });
    for (const dir of [filesDir, baseDir]) {
      for (const path of manifest.emptyDirs) mkdirSync(workspacePath(dir, path), { recursive: true });
    }
    writeAtomic(join(shadowDir, 'manifest.json'), JSON.stringify(manifest));
    return { ...manifest, manifest, baseDir, filesDir, shadowDir: filesDir };
  } catch (error) {
    rmSync(shadowDir, { recursive: true, force: true });
    throw error;
  }
}

function directoryMap(manifest) {
  const dirs = new Set(manifest.emptyDirs);
  for (const path of [...manifest.emptyDirs, ...manifest.files.map(file => file.path)]) {
    for (let end = path.lastIndexOf('/'); end > 0; end = path.lastIndexOf('/', end - 1)) {
      dirs.add(path.slice(0, end));
    }
  }
  return dirs;
}

function workspaceDelta(before, after) {
  const originals = new Map(before.files.map(file => [file.path, file]));
  const edited = new Map(after.files.map(file => [file.path, file]));
  const files = [];
  for (const path of new Set([...originals.keys(), ...edited.keys()])) {
    const old = originals.get(path);
    const next = edited.get(path);
    if (old?.sha256 !== next?.sha256) files.push({ path, old, next, status: old ? next ? 'M' : 'D' : 'A' });
  }
  const beforeDirs = directoryMap(before);
  const afterDirs = directoryMap(after);
  const removedDirs = [...beforeDirs].filter(path => !afterDirs.has(path)).sort().reverse();
  const addedDirs = [...afterDirs].filter(path => !beforeDirs.has(path)).sort();
  return { files, removedDirs, addedDirs, beforeDirs };
}

async function noIndexDiff(cwd, paths, ...flags) {
  try {
    return (await exec('git', ['-c', 'core.quotepath=false', 'diff', '--no-index', '--no-prefix',
      '--no-ext-diff', '--no-textconv', '--no-renames', ...flags, '--', ...paths], {
      cwd, windowsHide: true, timeout: 30_000, maxBuffer: diffBuffer,
    })).stdout;
  } catch (error) {
    if (error.code === 1) return error.stdout;
    throw error;
  }
}

export async function diffShadowWorkspace({ baseDir, shadowDir, baseManifest, currentShadowDir = shadowDir }) {
  const before = scanWorkspace(baseDir, baseManifest?.ignore ?? defaultIgnore);
  if (baseManifest && before.rootHash !== baseManifest.rootHash) throw fingerprintChanged('base');
  const after = scanWorkspace(currentShadowDir, before.ignore);
  const delta = workspaceDelta(before, after);
  const cwd = dirname(resolve(baseDir));
  const [basePath, shadowPath] = [baseDir, currentShadowDir].map(dir => relative(cwd, resolve(dir)).split(sep).join('/'));
  const basePrefix = basePath + '/';
  const shadowPrefix = shadowPath + '/';
  // Directory diff includes ignored entries created by a worker. Compare only eligible files in that case.
  const pairs = before.hasIgnoredEntries || after.hasIgnoredEntries ? delta.files.map(file => [
    file.old ? basePrefix + file.path : '/dev/null', file.next ? shadowPrefix + file.path : '/dev/null',
  ]) : [[basePath, shadowPath]];
  let numstat = '';
  let patch = '';
  for (const paths of pairs) {
    numstat += await noIndexDiff(cwd, paths, '--numstat', '-z');
    patch += await noIndexDiff(cwd, paths, '--binary');
    if (Buffer.byteLength(patch) > diffBuffer) {
      throw Object.assign(new Error('shadow diff exceeds buffer'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
    }
  }
  if (scanWorkspace(currentShadowDir, before.ignore).rootHash !== after.rootHash
    || scanWorkspace(baseDir, before.ignore).rootHash !== before.rootHash) throw fingerprintChanged('shadow diff');
  const counts = new Map();
  const fields = numstat.split('\0');
  for (let index = 0; index < fields.length - 1; index++) {
    const [, added, removed, path] = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(fields[index]) ?? [];
    if (path === undefined) continue;
    const left = path || fields[++index];
    const right = path || fields[++index];
    const selected = right.startsWith(shadowPrefix) ? right.slice(shadowPrefix.length)
      : left.startsWith(basePrefix) ? left.slice(basePrefix.length) : right;
    counts.set(selected, { added: Number(added) || 0, removed: Number(removed) || 0, binary: added === '-' || removed === '-' });
  }
  const files = delta.files.map(({ path, status }) => ({
    path, status, ...(counts.get(path) ?? { added: 0, removed: 0, binary: false }),
  }));
  const emptyDirs = {
    added: after.emptyDirs.filter(path => !before.emptyDirs.includes(path)),
    removed: before.emptyDirs.filter(path => !after.emptyDirs.includes(path)),
  };
  const dirNotes = [...emptyDirs.removed.map(path => `- empty directory ${path}\n`),
    ...emptyDirs.added.map(path => `+ empty directory ${path}\n`)].join('');
  return { files, emptyDirs, diffText: patch + dirNotes,
    stats: { added: files.reduce((sum, file) => sum + file.added, 0),
      removed: files.reduce((sum, file) => sum + file.removed, 0) },
    shadowHash: after.rootHash, requiresHumanMerge: true };
}

export function mergeShadowWorkspace({ projectRoot, baseManifest, shadowDir, journalPath, expectedShadowHash }) {
  const root = requireProjectDirectory(projectRoot);
  shadowDir = requireProjectDirectory(shadowDir);
  outsideWorkspace(root, shadowDir);
  journalPath = resolve(journalPath);
  outsideWorkspace(root, journalPath);
  outsideWorkspace(shadowDir, journalPath);
  const after = scanWorkspace(shadowDir, baseManifest.ignore ?? defaultIgnore);
  if (expectedShadowHash && after.rootHash !== expectedShadowHash) throw fingerprintChanged('shadow');
  const { files, removedDirs, addedDirs, beforeDirs } = workspaceDelta(baseManifest, after);
  const checked = new Map();
  const originals = new Map(baseManifest.files.map(file => [file.path, file]));
  for (const path of new Set([...files.map(file => file.path), ...removedDirs, ...addedDirs])) {
    const { target, entry } = entryAt(root, path);
    const original = originals.get(path);
    const bytes = entry?.isFile() ? readFileSync(target) : undefined;
    if (original ? !bytes || hash(bytes) !== original.sha256
      : beforeDirs.has(path) ? !entry?.isDirectory() : entry) throw fingerprintChanged(path);
    if (entry) checked.set(path, { bytes, entry });
  }

  const journalDir = dirname(journalPath);
  mkdirSync(journalDir, { recursive: true });
  requireProjectDirectory(journalDir);
  readControlFile(journalPath);
  const backupDir = fs.mkdtempSync(join(journalDir, 'apply-backup-'));
  const journal = fs.openSync(journalPath, 'a', 0o600);
  const applied = [];
  function perform(op, path, next, mutate) {
    const previous = checked.get(path);
    const backupPath = previous?.bytes ? workspacePath(backupDir, path) : null;
    if (backupPath) writeAtomic(backupPath, previous.bytes);
    const row = { op, path, backupPath, sha256Before: previous?.bytes ? hash(previous.bytes) : null,
      sha256After: next?.sha256 ?? null, modeBefore: previous?.entry.mode };
    fs.appendFileSync(journal, JSON.stringify(row) + '\n');
    fs.fsyncSync(journal);
    mutate();
    applied.push(row);
  }
  try {
    for (const { path } of files.filter(file => file.status === 'D')) {
      const target = workspacePath(root, path);
      if (hash(readFileSync(target)) !== originals.get(path).sha256) throw fingerprintChanged(path);
      perform('delete', path, null, () => fs.unlinkSync(target));
    }
    const ignored = new Set((baseManifest.ignore ?? defaultIgnore).map(name => name.toLowerCase()));
    const preservedDirs = new Set();
    for (const path of removedDirs) {
      const target = workspacePath(root, path);
      const children = fs.readdirSync(target);
      if (children.length) {
        if (children.some(name => !ignored.has(name.toLowerCase()) && !preservedDirs.has(path + '/' + name))) {
          throw fingerprintChanged(path);
        }
        preservedDirs.add(path);
        continue;
      }
      perform('rmdir', path, null, () => fs.rmdirSync(target));
    }
    for (const path of addedDirs) {
      const target = workspacePath(root, path);
      perform('mkdir', path, null, () => mkdirSync(target));
    }
    for (const { path, next } of files.filter(file => file.next)) {
      const target = workspacePath(root, path);
      const source = entryAt(shadowDir, path);
      if (!source.entry?.isFile()) throw fingerprintChanged(path);
      const bytes = readFileSync(source.target);
      if (hash(bytes) !== next.sha256) throw fingerprintChanged(path);
      const current = entryAt(root, path).entry;
      const original = originals.get(path);
      if (original ? !current?.isFile() || hash(readFileSync(target)) !== original.sha256 : current) {
        throw fingerprintChanged(path);
      }
      perform(original ? 'replace' : 'add', path, next, () => atomicFile(target, bytes, next.mode));
    }
  } catch (error) {
    const failures = [];
    for (const row of applied.reverse()) {
      try {
        const target = workspacePath(root, row.path);
        if (row.op === 'mkdir') fs.rmdirSync(target);
        else if (row.op === 'rmdir') mkdirSync(target, { mode: row.modeBefore });
        else if (row.op === 'add') fs.unlinkSync(target);
        else {
          const bytes = readControlFile(row.backupPath);
          if (!bytes || hash(bytes) !== row.sha256Before) throw fingerprintChanged(row.path);
          atomicFile(target, bytes, row.modeBefore);
        }
      } catch (failure) { failures.push(failure); }
    }
    if (failures.length) throw new AggregateError([error, ...failures], '合入及回滚失败，备份和日志已保留');
    throw error;
  } finally { fs.closeSync(journal); }
  return { applied: true };
}
