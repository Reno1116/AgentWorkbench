import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { reviewBarrier } from './release-admin.mjs';

const exec = promisify(execFile);
const github = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([a-z\d][a-z\d-]*\/[a-z\d_.-]+?)(?:\.git)?$/i;

function repository(url) {
  const name = github.exec(url)?.[1];
  if (!name || /\/(?:\.|\.\.)$/.test(name)) throw new Error('Invalid repository');
  return name;
}

async function destination(run) {
  const origin = await run('git', 'remote', 'get-url', '--all', 'origin');
  const url = await run('git', 'remote', 'get-url', '--push', '--all', 'origin');
  const repo = repository(url);
  if (repository(origin).toLowerCase() !== repo.toLowerCase()) throw new Error('Ambiguous repository');
  // A literal URL on the command line may itself be rewritten by Git.
  const effective = await run('git', 'ls-remote', '--get-url', url);
  let rewrite;
  try {
    rewrite = await run('git', 'config', '--name-only', '--get-regexp', '^url\\..*\\.pushinsteadof$');
  } catch (error) {
    if (error.code !== 1) throw error; // No matching keys.
  }
  if (effective !== url || rewrite) throw new Error('Unexpected push rewrite');
  return { url, repo };
}

function validSnapshot(worktree, { branch, sha }) {
  return typeof branch === 'string' && /^room\/[a-z0-9_-]+\/[a-zA-Z0-9_-]+$/.test(branch)
    && branch.split('/')[1] === worktree.roomId && typeof sha === 'string' && /^[a-f0-9]{40}$/.test(sha);
}

function validLink(slug, link) {
  const prefix = 'https://' + slug + '/pull/';
  return typeof link === 'string' && link.toLowerCase().startsWith(prefix.toLowerCase())
    && /^[1-9]\d*$/.test(link.slice(prefix.length));
}

function runner(worktree, signal, execute) {
  return async (program, ...args) => {
    signal?.throwIfAborted();
    const { stdout } = await execute(program, args, {
      cwd: worktree.worktreePath, windowsHide: true, shell: false, signal, timeout: 120_000,
      env: { ...process.env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' },
    });
    return stdout.replace(/\r?\n$/, '');
  };
}

async function mergeVerified({ run, approve, slug, url, link, snapshot: { branch, sha }, results }) {
  const inspect = async () => {
    const pr = JSON.parse(await run('gh', 'pr', 'view', link, '--repo', slug, '--json',
      'url,state,baseRefName,headRefName,headRefOid,isCrossRepository,isDraft'));
    if (pr.state !== 'OPEN' || pr.baseRefName !== 'main' || pr.headRefName !== branch
      || pr.headRefOid !== sha || pr.isCrossRepository !== false || typeof pr.isDraft !== 'boolean'
      || pr.url?.toLowerCase() !== link.toLowerCase()) return null;
    return pr;
  };
  const changed = 'PR 目标或状态已变化，未合并';
  const before = await inspect();
  if (!before) return changed;
  const merge = ['pr', 'merge', link, '--repo', slug, '--merge', '--match-head-commit', sha];
  const label = before.isDraft ? '将草稿转为正式 PR 并合并到 main' : '合并到 main';
  if (await approve({ action: 'merge', command: label + ' · gh ' + merge.join(' ') }) !== true) {
    return '未获批准，未合并 PR';
  }
  if ((await destination(run)).url !== url) return '仓库地址已变化，未合并';
  if ((await inspect())?.isDraft !== before.isDraft) return changed;
  if (before.isDraft) {
    await run('gh', 'pr', 'ready', link, '--repo', slug);
    results.push('草稿已转为正式 PR');
    if ((await inspect())?.isDraft !== false) return changed;
  }
  try {
    await run('gh', ...merge);
  } catch (error) {
    // Never retry an ambiguous write (for example a gateway timeout) with elevated privileges.
    if (!/base branch policy|protected branch|review required|required approving review|approving review is required|repository rule violations/i.test(error.stderr ?? '')) throw error;
    const diagnose = () => reviewBarrier(run, slug, link, { branch, sha });
    const barrier = await diagnose();
    if (!barrier.proof) return barrier.message;
    results.push(barrier.message);
    const admin = [...merge, '--admin'];
    const command = ['使用管理员权限合并，将绕过本次审核要求，仓库保护规则保持不变。',
      barrier.proof, 'gh ' + admin.join(' ')].join('\n');
    if (await approve({ action: 'merge_admin', command }) !== true) return '未获管理员合并授权，未合并 PR';
    if ((await destination(run)).url !== url || (await diagnose()).proof !== barrier.proof) {
      return '仓库、PR、审核要求或管理员权限已变化，未执行管理员合并';
    }
    try {
      await run('gh', ...admin);
    } catch {
      return '管理员合并未确认成功，请在 GitHub 核对该 PR 状态';
    }
  }
  const state = await run('gh', 'pr', 'view', link, '--repo', slug, '--json', 'state', '--jq', '.state');
  return state === 'MERGED' ? '已合并到 main' : '已提交合并请求，尚未确认合并完成';
}

export async function mergeExistingRelease({ worktree, snapshot, approve, signal, link }, execute = exec) {
  if (!validSnapshot(worktree, snapshot)) return '发布目标无效，已停止';
  const run = runner(worktree, signal, execute);
  const results = [];
  try {
    const { url, repo } = await destination(run);
    const slug = 'github.com/' + repo;
    if (!validLink(slug, link)) return 'PR 地址与当前仓库不匹配，未合并';
    results.push('已有 PR ' + link);
    const message = await mergeVerified({ run, approve, slug, url, link, snapshot, results });
    results.push(message);
  } catch {
    results.push(signal?.aborted ? '合并已取消' : '合并失败，请核对 GitHub 仓库状态和本机 Git、gh 配置');
  }
  return results.join('\n');
}

export async function deliverRelease({ worktree, snapshot, approve, signal, createPr, mergePr, onCreated }, execute = exec) {
  if (!validSnapshot(worktree, snapshot) || (mergePr && !createPr)) return '发布目标无效，已停止';
  const { branch, sha } = snapshot;
  const run = runner(worktree, signal, execute);
  const results = ['本地分支 ' + branch + '（' + sha.slice(0, 12) + '）'];
  const report = message => [...results, message].join('\n');
  let stage = '校验 GitHub origin 仓库';
  try {
    const { url, repo } = await destination(run);
    const slug = 'github.com/' + repo;
    const ref = 'refs/heads/' + branch;
    const push = ['push', '--no-follow-tags', '--recurse-submodules=no', url, sha + ':' + ref];
    stage = '推送分支';
    if (await approve({ action: 'push', command: 'git ' + push.join(' ') }) !== true) return report('未获批准，未推送');
    if ((await destination(run)).url !== url) return report('仓库地址已变化，未推送');
    stage = '校验远端 main 基线';
    const base = await run('git', 'ls-remote', '--refs', url, 'refs/heads/main');
    if (base !== worktree.baseSha + '\trefs/heads/main') {
      return report('远端 main 与验收基线不一致，可能包含未推送提交或远端更新，未推送');
    }
    stage = '推送分支';
    await run('git', ...push);
    results.push('已推送到 ' + slug);
    if (!createPr) return results.join('\n');

    stage = '创建 PR';
    const create = ['pr', 'create', '--repo', slug, '--base', 'main', '--head', branch,
      '--title', '整合房间已验收改动', '--body', '已验收提交 ' + sha];
    if (!mergePr) create.push('--draft');
    if (await approve({ action: 'create', command: 'gh ' + create.join(' ') }) !== true) {
      return report('未获批准，未创建 PR');
    }
    const remoteHead = await run('git', 'ls-remote', '--refs', url, ref);
    if (remoteHead !== sha + '\t' + ref) return report('远端分支与审批提交不一致，未创建 PR');
    const link = await run('gh', ...create);
    if (!validLink(slug, link)) {
      return report('无法核实 PR 地址，请检查仓库，已停止后续操作');
    }
    results.push('已创建 PR ' + link);
    stage = '记录 PR 地址';
    await onCreated?.({ link });
    if (!mergePr) return results.join('\n');

    stage = '合并 PR';
    return report(await mergeVerified({ run, approve, slug, url, link, snapshot, results }));
  } catch {
    return report(stage + (signal?.aborted ? '已取消' : '失败') + '，请核对 GitHub 仓库状态和本机 Git、gh 配置');
  }
}
