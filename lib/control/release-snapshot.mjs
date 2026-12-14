import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { ControlError, pathKey, projectPath, requireProjectDirectory, roomIdPattern } from './security.mjs';
import { readControlFile } from './store.mjs';

const conflict = message => new ControlError(409, 'RELEASE_CONFLICT', message);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function git(cwd, signal) {
  return (args, patch) => new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const child = execFile('git', args, {
      cwd, signal, windowsHide: true, timeout: 60_000, maxBuffer: 4 * 1024 * 1024,
    }, (error, stdout) => error ? reject(error) : resolve(stdout.replace(/\r?\n$/, '')));
    child.stdin.on('error', reject);
    child.stdin.end(patch);
  });
}

function selected(store, ctx) {
  const records = store.roomChanges(ctx.roomId).filter(record => record.status === 'applied'
    && record.roomId === ctx.roomId && record.projectId === ctx.projectId
    && record.kind === 'git' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(record.baseSha)
    && pathKey(record.projectRoot) === pathKey(ctx.projectRoot))
    .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.changeId.localeCompare(b.changeId));
  // Never add historical changes to a current batch or combine different baselines.
  const current = records.filter(record => record.baseSha === ctx.baseSha);
  if (current.length || !records.length) return current;
  if (new Set(records.map(record => record.baseSha)).size !== 1) {
    throw conflict('存在多个历史验收版本，请在当前主线重新验收后发布');
  }
  return records;
}

export function releaseKey(store, ctx) {
  const entries = selected(store, ctx).map(({ changeId, patchSha256 }) => [changeId, patchSha256]);
  return hash(JSON.stringify([ctx.projectId, ctx.baseSha, entries]));
}

function verifiedPatch(store, record) {
  const bytes = readControlFile(store.changePath(record.changeId, 'patch'));
  if (!bytes || bytes.length !== record.patchBytes || hash(bytes) !== record.patchSha256) {
    throw conflict('已合入补丁缺失或与验收版本不一致，发布已停止');
  }
  return bytes;
}

function pathsFor(record) {
  const paths = record.files.map(({ path }) => path);
  for (const file of paths) {
    if (!file || file.includes('\\') || file.split('/').some(part => !part || /^\.{1,2}$|^\.git$/i.test(part))) {
      throw conflict('验收记录包含无效路径，发布已停止');
    }
  }
  return paths.sort();
}

async function fingerprint(root, file) {
  const target = projectPath(join(root, file));
  try {
    const stat = await lstat(target);
    if (!stat.isFile() || pathKey(await realpath(target)) !== pathKey(target)) {
      throw conflict('验收路径不再是普通文件，发布已停止');
    }
    return hash(await readFile(target)) + ':' + (stat.mode & 0o111);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function replay(store, ctx, records, run) {
  const files = new Set();
  let tree = ctx.baseSha;
  for (const record of records) {
    const paths = pathsFor(record);
    if (!paths.length || paths.some(path => files.has(path))) {
      throw conflict('多次合入涉及相同路径，请核对版本后重新发布');
    }
    if (record.baseSha !== ctx.baseSha) {
      try {
        await run(['merge-base', '--is-ancestor', record.baseSha, ctx.baseSha]);
        await run(['--literal-pathspecs', 'diff', '--quiet', '--no-ext-diff', '--ignore-submodules=none',
          record.baseSha, ctx.baseSha, '--', ...paths]);
      } catch {
        throw conflict('主线与旧验收版本的文件或历史不一致，请在当前主线重新验收');
      }
    }
    const patch = verifiedPatch(store, record);
    // Use the exact bytes we checked. Never stage the main checkout or read its index.
    await run(['apply', '--index', '--binary', '--whitespace=nowarn', '-'], patch);
    const after = await run(['write-tree']);
    const changed = await run(['diff', '--no-renames', '--name-only', '-z', tree, after, '--']);
    if (changed.split('\0').filter(Boolean).sort().join('\0') !== paths.join('\0')) {
      throw conflict('补丁路径与已验收清单不一致，发布已停止');
    }
    tree = after;
    for (const path of paths) {
      if (await fingerprint(ctx.projectRoot, path) !== await fingerprint(ctx.worktreePath, path)) {
        throw conflict(`合入后文件已变动，发布已停止（${path}）`);
      }
      files.add(path);
    }
  }
  return { files: [...files], tree };
}

export async function prepareRelease({ store, worktree: ctx, signal }) {
  try {
    if (ctx.kind !== 'git' || !roomIdPattern.test(ctx.roomId)
      || pathKey(requireProjectDirectory(ctx.projectRoot)) === pathKey(requireProjectDirectory(ctx.worktreePath))) {
      throw conflict('发布需要独立 Git 工作树');
    }
    const records = selected(store, ctx);
    if (!records.length) throw conflict('本房间当前版本没有已合入且可发布的改动');
    const run = git(ctx.worktreePath, signal);
    const main = git(ctx.projectRoot, signal);
    if (await run(['rev-parse', 'HEAD']) !== ctx.baseSha || await main(['rev-parse', 'HEAD']) !== ctx.baseSha
      || await run(['branch', '--show-current']) || await run(['status', '--porcelain', '-z'])) {
      throw conflict('仓库基线变化或临时工作树不干净，发布已停止');
    }
    const { files, tree } = await replay(store, ctx, records, run);
    const branch = `room/${ctx.roomId}/${randomUUID()}`;
    await run(['commit', '-m', `chore(room): 整合房间已验收的 ${files.length} 个文件`]);
    const sha = await run(['rev-parse', 'HEAD']);
    // A project hook may have changed the index during commit.
    if (await run(['show', '-s', '--format=%T %P', sha]) !== tree + ' ' + ctx.baseSha
      || await main(['rev-parse', 'HEAD']) !== ctx.baseSha) {
      throw conflict('本地提交与验收版本或基线不一致，发布已停止');
    }
    await run(['switch', '-c', branch, sha]);
    return { branch, sha, files };
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof ControlError) throw error;
    throw conflict('无法整理已验收变更，请检查补丁冲突、Git 提交配置和仓库检查结果');
  }
}
