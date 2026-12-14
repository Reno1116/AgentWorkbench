import assert from 'node:assert/strict';
import test from 'node:test';
import { deliverRelease, mergeExistingRelease } from '../lib/control/release-delivery.mjs';

const sha = 'a'.repeat(40);
const baseSha = 'b'.repeat(40);
const branch = 'room/r_demo/1234-abcd';
const ref = 'refs/heads/' + branch;
const origin = 'https://github.com/example/fixture.git';
const link = 'https://github.com/example/fixture/pull/42';
const pr = { url: link, isDraft: false, state: 'OPEN', baseRefName: 'main', headRefName: branch,
  headRefOid: sha, isCrossRepository: false };

async function fixture({ deny, override, options, abort, existing = false } = {}) {
  const actions = [];
  const commands = [];
  const controller = new AbortController();
  const deliver = existing ? mergeExistingRelease : deliverRelease;
  const text = await deliver({
    worktree: { roomId: 'r_demo', worktreePath: 'fixture', baseSha }, snapshot: { branch, sha },
    signal: controller.signal, createPr: true, mergePr: true, link,
    approve: async ({ action, command }) => {
      if (action === abort) controller.abort();
      actions.push({ action, command });
      return action !== deny;
    },
    ...options,
  }, async (program, args, config) => {
    const key = program === 'git' ? args[0] : args[1];
    commands.push({ key, args, config });
    const outputs = {
      remote: origin, config: '', push: '', create: link, ready: '',
      'ls-remote': args.includes('--get-url') ? origin
        : args.includes('refs/heads/main') ? baseSha + '\trefs/heads/main' : sha + '\t' + ref,
      view: args.includes('--jq') ? 'MERGED' : JSON.stringify(pr), merge: '',
    };
    return { stdout: (override?.(key, args, actions) ?? outputs[key]) + '\r\n' };
  });
  return { text, actions, commands, writes: commands.filter(c => ['push', 'create', 'ready', 'merge'].includes(c.key)) };
}

test('逐项确认，推送固定仓库与提交，按同一 PR 和 head 合并并核实状态', async () => {
  const { text, actions, commands, writes } = await fixture();
  assert.deepEqual(actions.map(a => a.action), ['push', 'create', 'merge']);
  assert.deepEqual(writes.map(c => c.key), ['push', 'create', 'merge']);
  for (const { command } of actions) assert.ok(command.includes(sha) && command.includes('example/fixture'));
  assert.ok(commands.every(({ config }) => config.shell === false && config.cwd === 'fixture'));
  assert.deepEqual(writes[0].args.slice(-2), [origin, sha + ':' + ref]);
  assert.deepEqual(writes[1].args.slice(2, 8), ['--repo', 'github.com/example/fixture', '--base', 'main', '--head', branch]);
  assert.ok(writes[2].args.includes(link));
  assert.ok(!writes[1].args.includes('--draft'));
  assert.deepEqual(writes[2].args.slice(-2), ['--match-head-commit', sha]);
  assert.match(text, /已合并到 main/);
});

for (const [i, deny] of ['push', 'create', 'merge'].entries()) {
  test('拒绝 ' + deny + ' 立即停止后续动作', async () => {
    const { text, actions, writes } = await fixture({ deny });
    assert.equal(actions.length, i + 1);
    assert.equal(writes.length, i);
    assert.match(text, /未获批准/);
    if (i) assert.match(text, /已推送/);
    if (i === 2) assert.ok(text.includes(link));
  });
}

test('目标不明确、包含凭据、多个地址或审批后换仓时停止', async () => {
  for (const bad of ['https://wrong.invalid/o/r', 'https://secret@github.com/o/r', origin + '\n' + origin]) {
    const result = await fixture({ override: key => key === 'remote' ? bad : undefined });
    assert.equal(result.actions.length, 0);
    assert.doesNotMatch(result.text, /secret/);
  }
  const result = await fixture({ override: (key, args, actions) =>
    actions.length && key === 'remote' ? 'https://github.com/example/other' : undefined });
  assert.equal(result.writes.length, 0);
});

test('拒绝直接推送主干、删除、强制、其他房间及混入参数', async () => {
  for (const name of ['main', ':main', '+main', 'room/r_other/demo', 'room/r_demo/demo --force']) {
    const result = await fixture({ options: { snapshot: { branch: name, sha } } });
    assert.equal(result.commands.length, 0);
  }
});

test('只推送时不调用 gh，审批中取消时不执行', async () => {
  const pushOnly = await fixture({ options: { createPr: false, mergePr: false } });
  assert.deepEqual(pushOnly.actions.map(a => a.action), ['push']);
  assert.equal((await fixture({ abort: 'push' })).writes.length, 0);
});

test('远端提交或 PR 目标变化、异常链接均中止，禁止未确认合并', async () => {
  for (const [target, output, count] of [
    ['config', 'url.other.pushinsteadof', 0], ['ls-remote', 'OTHER', 1], ['create', 'https://github.com/example/other/pull/42', 2],
    ['view', JSON.stringify({ ...pr, baseRefName: 'dev' }), 2],
    ['view', JSON.stringify({ ...pr, headRefOid: 'b'.repeat(40) }), 2],
  ]) {
    const { writes } = await fixture({ override: (key, args) =>
      key === target && !args.includes('--get-url') && !args.includes('refs/heads/main') ? output : undefined });
    assert.equal(writes.length, count);
  }
});

test('本地有未推送提交或远端 main 更新时不得推送', async () => {
  const { text, writes, actions } = await fixture({ override: (key, args) =>
    args.includes('refs/heads/main') ? 'c'.repeat(40) + '\trefs/heads/main' : undefined });
  assert.equal(writes.length, 0);
  assert.equal(actions.length, 1);
  assert.match(text, /远端 main 与验收基线不一致/);
});

test('只要求创建 PR 时提交草稿', async () => {
  const created = [];
  const options = { mergePr: false, onCreated: async item => created.push(item) };
  const { writes } = await fixture({ options });
  assert.ok(writes[1].args.includes('--draft'));
  await fixture({ options, override: key => key === 'create' ? 'https://other.invalid/o/r/pull/42' : undefined });
  assert.deepEqual(created, [{ link }]);
});

test('跨轮合并草稿只询问一次，审批明确披露转正式且不重新发布', async () => {
  let draft = true;
  const { actions, writes, text } = await fixture({ existing: true, override(key, args) {
    if (key === 'ready') draft = false;
    if (key === 'view' && !args.includes('--jq')) return JSON.stringify({ ...pr, isDraft: draft });
  } });
  assert.deepEqual(actions.map(a => a.action), ['merge']);
  assert.match(actions[0].command, /草稿转为正式 PR 并合并到 main/);
  assert.deepEqual(writes.map(w => w.key), ['ready', 'merge']);
  assert.ok(writes.every(w => w.args.includes(link)));
  assert.match(text, /已合并到 main/);
});

test('跨轮合并仅操作匹配的 PR，拒绝或重复合并时不写入', async () => {
  const existing = true;
  const formal = await fixture({ existing });
  assert.deepEqual(formal.writes.map(w => w.key), ['merge']);
  const denied = await fixture({ existing, deny: 'merge' });
  assert.equal(denied.writes.length, 0);
  for (const mismatch of [{ state: 'MERGED' }, { url: link + '1' }, { baseRefName: 'other' },
    { headRefName: 'other' }, { headRefOid: baseSha }, { isCrossRepository: true }]) {
    const result = await fixture({ existing, override: key => key === 'view' ? JSON.stringify({ ...pr, ...mismatch }) : undefined });
    assert.equal(result.actions.length, 0);
    assert.equal(result.writes.length, 0);
  }
  for (const options of [{ link: 'https://github.com/example/other/pull/42' }, { snapshot: { branch: 'room/other/abc', sha } }]) {
    const result = await fixture({ existing, options });
    assert.equal(result.actions.length, 0);
    assert.equal(result.writes.length, 0);
  }
});

test('审批后或转正式后发生变更立即停止合并', async () => {
  for (const changeAt of [2, 3]) {
    let seen = 0;
    const result = await fixture({ existing: true, override(key) {
      if (key === 'view') return JSON.stringify({ ...pr, isDraft: ++seen < 3, headRefOid: seen < changeAt ? sha : baseSha });
    } });
    assert.equal(result.actions.length, 1);
    assert.deepEqual(result.writes.map(w => w.key), changeAt === 2 ? [] : ['ready']);
    assert.match(result.text, /未合并/);
  }
});

test('部分成功保留 PR 链接，不回显底层报错，不将排队视为已合并', async () => {
  const failed = await fixture({ override: key => { if (key === 'merge') throw new Error('secret'); } });
  assert.ok(failed.text.includes(link));
  assert.doesNotMatch(failed.text, /secret/);
  assert.match(failed.text, /合并 PR失败/);
  const queued = await fixture({ override: (key, args) => args.includes('--jq') ? 'OPEN' : undefined });
  assert.match(queued.text, /尚未确认合并完成/);
});

function blocked({ modify = () => {}, stderr = 'the base branch policy prohibits the merge', ...options } = {}) {
  return fixture({ ...options, override(key, args, actions) {
    if (key === 'merge' && !args.includes('--admin')) throw Object.assign(new Error('private'), { stderr });
    if (args[0] !== 'api') return;
    const pullRequest = { ...pr, baseRefOid: baseSha, viewerCanMergeAsAdmin: true,
      mergeStateStatus: 'BLOCKED', mergeable: 'MERGEABLE', reviewDecision: 'REVIEW_REQUIRED',
      commits: { nodes: [{ commit: { oid: sha, statusCheckRollup: null } }] } };
    const repository = { viewerPermission: 'ADMIN', ref: { branchProtectionRule: null }, pullRequest };
    const viewer = { login: 'operator' };
    const rule = { type: 'pull_request', ruleset_source_type: 'Repository', ruleset_id: 7,
      parameters: { required_approving_review_count: 1, required_review_thread_resolution: false,
        require_code_owner_review: false, allowed_merge_methods: ['merge'] } };
    const rules = [{ type: 'creation' }, { type: 'deletion' }, { type: 'non_fast_forward' }, rule];
    const set = { id: 7, target: 'branch', enforcement: 'active',
      bypass_actors: [{ actor_type: 'RepositoryRole', actor_id: 5, bypass_mode: 'always' }] };
    modify({ repository, viewer, pullRequest, rules, set }, actions.at(-1).action === 'merge_admin');
    if (args.includes('graphql') && args.includes('number=42')) return JSON.stringify({ data: { repository, viewer } });
    if (args.includes('repos/example/fixture/rules/branches/main')) return JSON.stringify(rules);
    if (args.includes('repos/example/fixture/rulesets/7')) return JSON.stringify(set);
    throw new Error('unexpected api request');
  } });
}

test('新建及已有 PR 均先普通合并，审批受阻后单独授权并锁定同一提交', async () => {
  for (const existing of [false, true]) {
    const { text, actions, writes } = await blocked({ existing });
    assert.deepEqual(actions.slice(-2).map(a => a.action), ['merge', 'merge_admin']);
    assert.match(actions.at(-1).command, /operator.*规则集 7.*需 1 人批准/);
    assert.ok(actions.at(-1).command.includes(link) && actions.at(-1).command.includes(sha));
    assert.deepEqual(writes.slice(-2).map(w => w.args.includes('--admin')), [false, true]);
    assert.deepEqual(writes.at(-1).args, [...writes.at(-2).args, '--admin']);
    assert.match(text, /REVIEW_REQUIRED[\s\S]*已合并到 main/);
  }
});

test('仅缺审核且管理员绕过权限明确才可提示，网络失败不重试', async () => {
  for (const modify of [
    x => { x.repository.viewerPermission = 'WRITE'; },
    x => { x.pullRequest.viewerCanMergeAsAdmin = false; },
    x => { x.set.bypass_actors = []; },
    x => { x.set.bypass_actors[0].actor_id = 4; },
    x => { x.set.enforcement = 'disabled'; },
    x => { x.rules.push({ type: 'required_status_checks' }); },
    x => { x.repository.ref.branchProtectionRule = { id: 'classic' }; },
    x => { x.pullRequest.commits.nodes[0].commit.statusCheckRollup = { state: 'FAILURE' }; },
  ]) {
    const result = await blocked({ modify, existing: true });
    assert.match(result.text, /审核批准尚未满足/);
    assert.equal(result.actions.length, 1);
    assert.equal(result.writes.length, 1);
  }
  const failed = await blocked({ existing: true, stderr: 'HTTP 504 private' });
  assert.equal(failed.actions.length, 1);
  assert.doesNotMatch(failed.text, /private/);
  assert.ok(!failed.commands.some(c => c.args[0] === 'api'));
});

test('拒绝、取消或二次确认后目标、账号、规则改变都不得执行管理员合并', async () => {
  for (const options of [
    { deny: 'merge_admin' }, { abort: 'merge_admin' },
    ...[x => { x.viewer.login = 'other'; }, x => { x.pullRequest.headRefOid = baseSha; },
      x => { x.pullRequest.baseRefOid = sha; }, x => { x.set.bypass_actors = []; },
      x => { x.pullRequest.reviewDecision = 'CHANGES_REQUESTED'; },
      x => { x.pullRequest.viewerCanMergeAsAdmin = false; },
    ].map(change => ({ modify: (x, confirmed) => { if (confirmed) change(x); } })),
  ]) {
    const result = await blocked({ existing: true, ...options });
    assert.equal(result.actions.at(-1).action, 'merge_admin');
    assert.equal(result.writes.length, 1);
    assert.doesNotMatch(result.text, /已合并到 main/);
  }
});
