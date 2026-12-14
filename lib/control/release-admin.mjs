// Query the signed-in viewer and this PR together. Repository admin alone does
// not establish that the applicable review policy permits a bypass.
const query = `query($owner:String!, $name:String!, $number:Int!) {
  viewer { login }
  repository(owner:$owner, name:$name) {
    viewerPermission
    ref(qualifiedName:"refs/heads/main") { branchProtectionRule { id } }
    pullRequest(number:$number) {
      url state baseRefName baseRefOid headRefName headRefOid isCrossRepository isDraft
      mergeable mergeStateStatus reviewDecision viewerCanMergeAsAdmin
      commits(last:1) { nodes { commit { oid statusCheckRollup { state } } } }
    }
  }
}`;

async function reviewRules(run, repo) {
  const get = async path => JSON.parse(await run('gh', 'api', '--hostname', 'github.com', 'repos/' + repo + '/' + path));
  const rules = await get('rules/branches/main');
  // Other constraints (e.g. merge queue, signatures or deployments) must
  // never be bypassed by an approval intended solely for missing reviews.
  if (!Array.isArray(rules) || rules.some(rule =>
    !['creation', 'deletion', 'non_fast_forward', 'pull_request'].includes(rule.type))) return;
  const reviews = rules.filter(rule => rule.type === 'pull_request');
  if (!reviews.length) return;
  const ids = [];
  for (const { ruleset_id: id, ruleset_source_type: source, parameters: p } of reviews) {
    if (source !== 'Repository' || !Number.isSafeInteger(id) || id <= 0 ||
        !Number.isInteger(p.required_approving_review_count) || p.required_approving_review_count < 1 ||
        p.required_review_thread_resolution !== false || p.require_code_owner_review !== false ||
        p.required_reviewers?.length || !p.allowed_merge_methods?.includes('merge')) return;
    const set = await get('rulesets/' + id);
    if (set.id !== id || set.target !== 'branch' || set.enforcement !== 'active' ||
        !set.bypass_actors?.some(actor => actor.actor_type === 'RepositoryRole' &&
          actor.actor_id === 5 && actor.bypass_mode === 'always')) return;
    ids.push(id + '（需 ' + p.required_approving_review_count + ' 人批准）');
  }
  return ids.sort().join('、');
}

export async function reviewBarrier(run, slug, link, { branch, sha }) {
  const [, owner, name] = slug.split('/');
  let message = 'GitHub 分支保护阻止了普通合并，请核对 PR 的审核要求与检查状态';
  try {
    const response = JSON.parse(await run('gh', 'api', '--hostname', 'github.com', 'graphql',
      '-f', 'query=' + query, '-f', 'owner=' + owner, '-f', 'name=' + name, '-F', 'number=' + link.split('/').at(-1)));
    if (response.errors?.length) return { message };
    const { repository, viewer } = response.data;
    const pr = repository.pullRequest;
    if (pr.url.toLowerCase() !== link.toLowerCase() || pr.state !== 'OPEN' || pr.isDraft !== false ||
        pr.baseRefName !== 'main' || pr.headRefName !== branch || pr.headRefOid !== sha || pr.isCrossRepository !== false) {
      return { message: 'PR 目标或状态已变化，未执行管理员合并' };
    }
    if (pr.reviewDecision === 'CHANGES_REQUESTED') return { message: '审核人要求修改，请处理审核意见后再合并' };
    if (pr.reviewDecision !== 'REVIEW_REQUIRED') return { message };
    message = '普通合并受阻：main 要求的 PR 审核批准尚未满足（REVIEW_REQUIRED）';
    if (repository.viewerPermission !== 'ADMIN' || pr.viewerCanMergeAsAdmin !== true) {
      return { message: message + '，当前账号无管理员绕过权限' };
    }
    const head = pr.commits.nodes[0].commit;
    if (pr.mergeStateStatus !== 'BLOCKED' || pr.mergeable !== 'MERGEABLE' ||
        repository.ref.branchProtectionRule !== null || !/^[a-f0-9]{40}$/.test(pr.baseRefOid) ||
        !viewer.login || head.oid !== sha || (head.statusCheckRollup !== null && head.statusCheckRollup?.state !== 'SUCCESS')) {
      return { message: message + '，无法确认仅缺审核批准' };
    }
    const rules = await reviewRules(run, owner + '/' + name);
    if (!rules) return { message: message + '，未确认适用的管理员绕过规则' };
    return { message, proof: '账号 ' + viewer.login + ' · 规则集 ' + rules + ' · main ' + pr.baseRefOid };
  } catch {
    return { message: message + '，无法核实管理员合并条件' };
  }
}
