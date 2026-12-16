import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createElement } from '../web/node_modules/react/index.js'
import { renderToStaticMarkup } from '../web/node_modules/react-dom/server.node.js'
import { createServer } from '../web/node_modules/vite/dist/node/index.js'
import { roomRoster } from '../lib/control/room-inputs.mjs'

const web = fileURLToPath(new URL('../web/', import.meta.url))
const vite = await createServer({
  configFile: false,
  root: web,
  build: { assetsInlineLimit: 0 }, // Keep SVG URLs as in web/vite.config.ts.
  optimizeDeps: { noDiscovery: true },
  resolve: { alias: { '@': fileURLToPath(new URL('../web/src', import.meta.url)) } },
  server: { middlewareMode: true, hmr: false, watch: null, ws: false },
})
after(() => vite.close())
const { filterEligible, isMemberEligible, memberBadgeState, resolveChair, resolveMessageAuthor } =
  await vite.ssrLoadModule('/src/lib/memberEligibility.ts')

const members = [
  { id: 'legacy', label: '旧渠道' },
  { id: 'claude-gala', label: 'Claude', enabled: true, configState: 'configured', status: 'offline' },
  { id: 'disabled', label: '停用渠道', enabled: false, configState: 'unconfigured' },
  { id: 'unconfigured', label: '待配置渠道', displayName: '自定义名称', configState: 'unconfigured' },
]
const tombstones = { removed: { label: '已删除渠道' } }

test('filterEligible preserves order and includes legacy and configured offline members', () => {
  const result = filterEligible(['removed', 'legacy', 'disabled', 'claude-gala', 'unconfigured', 'unknown'], members, tombstones)
  assert.deepEqual(result, {
    kept: ['legacy', 'claude-gala'],
    skipped: [
      { id: 'removed', label: '已删除渠道', reason: 'removed' },
      { id: 'disabled', label: '停用渠道', reason: 'disabled' },
      { id: 'unconfigured', label: '自定义名称', reason: 'unconfigured' },
      { id: 'unknown', label: 'unknown', reason: 'removed' },
    ],
  })
  assert.deepEqual(members.map(isMemberEligible), [true, true, false, false])
  assert.equal(isMemberEligible(undefined), false)
  assert.deepEqual([...members, undefined].map(member => memberBadgeState(member)?.label),
    [undefined, undefined, '已停用', '需配置', '已移除'])
})

test('chair is kept or falls back to Claude, first eligible member, or empty', () => {
  const { kept } = filterEligible(['legacy', 'removed', 'claude-gala'], members, tombstones)
  assert.equal(resolveChair(kept, 'legacy'), 'legacy')
  assert.equal(resolveChair(kept, 'removed'), 'claude-gala')
  assert.equal(resolveChair(filterEligible(['legacy', 'disabled'], members).kept, 'disabled'), 'legacy')
  assert.equal(resolveChair(filterEligible(['removed'], members).kept, 'removed'), '')
})

test('message author uses stored label, current name, tombstone, sender, then ID', () => {
  const message = { role: 'member', memberId: 'removed', from: '旧发送者' }
  const member = { ...members[3], id: 'removed' }
  assert.deepEqual(resolveMessageAuthor({ ...message, memberLabel: '发送时名称' }, member, tombstones),
    { label: '发送时名称', removed: false })
  assert.deepEqual(resolveMessageAuthor(message, member, tombstones), { label: '自定义名称', removed: false })
  assert.deepEqual(resolveMessageAuthor({ ...message, memberLabel: '发送时名称' }, undefined, tombstones),
    { label: '发送时名称', removed: true })
  assert.deepEqual(resolveMessageAuthor(message, undefined, tombstones), { label: '已删除渠道', removed: true })
  assert.deepEqual(resolveMessageAuthor(message), { label: '旧发送者', removed: true })
  assert.deepEqual(resolveMessageAuthor({ ...message, from: '' }), { label: 'removed', removed: true })
  assert.deepEqual(resolveMessageAuthor({ role: 'user', memberId: 'removed' }), { label: 'removed', removed: false })
  assert.deepEqual(resolveMessageAuthor({ role: 'member' }), { label: '', removed: false })
})

test('chair handover revokes dispatch and undo restores every seat through roomRoster', async () => {
  const { buildRoleChange } = await vite.ssrLoadModule('/src/components/panels/MembersPanel.tsx')
  const room = { memberIds: ['a', 'b', 'c'], chair: 'a', roster: {
    a: { tier: 1, alwaysReply: true, canDispatch: true, instruction: '主持' },
    b: { tier: 2, instruction: '编写' },
    c: { tier: 1, canDispatch: true, instruction: '独立授权' },
  } }
  const original = structuredClone(room)
  const { patch, reverse } = buildRoleChange(room, 'b', '总控')
  const next = { ...room, chair: patch.chair }
  next.roster = roomRoster(next, patch.roster, room.roster)
  assert.equal(next.chair, 'b')
  assert.equal(next.roster.a.canDispatch, false)
  assert.deepEqual(next.roster.a, { tier: 1, alwaysReply: false, canDispatch: false, instruction: '主持' })
  assert.deepEqual(next.roster.b, { tier: 1, alwaysReply: true, canDispatch: true, instruction: '编写' })
  assert.deepEqual(next.roster.c, original.roster.c)
  assert.deepEqual(reverse, { chair: original.chair, roster: original.roster })
  const restored = { ...next, chair: reverse.chair }
  restored.roster = roomRoster(restored, reverse.roster, next.roster)
  assert.deepEqual(restored, original)
  assert.deepEqual(room, original)
  assert.equal(buildRoleChange(room, 'a', '开发'), undefined)
})

test('ordinary changes clear dispatch and legacy undo restores default seats', async () => {
  const { buildRoleChange } = await vite.ssrLoadModule('/src/components/panels/MembersPanel.tsx')
  const room = { memberIds: ['a', 'b'], chair: 'a' }
  for (const [role, tier] of [['策划', 1], ['开发', 2]]) {
    const roster = { b: { tier: 3 - tier, canDispatch: true, alwaysReply: true, instruction: '保留' } }
    const { patch } = buildRoleChange({ ...room, roster }, 'b', role)
    assert.deepEqual(patch.roster.b, { tier, alwaysReply: false, canDispatch: false, instruction: '保留' })
  }
  assert.deepEqual(buildRoleChange(room, 'b', '总控').reverse, { chair: 'a', roster: roomRoster(room) })
})

test('member drawer groups seats, hides empty roles and locks busy or archived assignments', async () => {
  const { MembersPanel } = await vite.ssrLoadModule('/src/components/panels/MembersPanel.tsx')
  const room = { memberIds: ['legacy', 'claude-gala'], chair: 'claude-gala', roster: { legacy: { tier: 2 } } }
  const panel = props => renderToStaticMarkup(createElement(MembersPanel, {
    members, room, save: async () => room, ...props,
  }))
  const idle = panel({})
  assert.match(idle, /总控 · 1.*Claude.*开发 · 1.*旧渠道/)
  assert.doesNotMatch(idle, /策划 ·|房间成员<|Claude · 切换角色/)
  assert.match(idle, /旧渠道 · 切换角色/)
  assert.match(panel({ running: true }), /旧渠道 · 接力执行中，结束后可改/)
  assert.match(panel({ room: { ...room, archived: true } }), /旧渠道 · 已归档，无法修改角色/)
  for (const status of ['working', 'awaiting']) {
    const html = panel({ members: [{ ...members[0], status }, members[1]] })
    assert.match(html, /旧渠道 · 执行中，结束后可改/)
    assert.match(html, /停止 旧渠道/)
  }
})

test('room forms, sidebar and settings show the roster appropriate to each view', async () => {
  const { RoomFormDialog, RosterFields } = await vite.ssrLoadModule('/src/components/panels/RoomFormDialog.tsx')
  const { MembersPanel } = await vite.ssrLoadModule('/src/components/panels/MembersPanel.tsx')
  const memberIds = ['removed', 'legacy', 'disabled', 'unconfigured']
  const room = { memberIds, chair: 'removed' }
  const defaults = { defaultMemberIds: memberIds, defaultChair: room.chair }
  const render = (component, props) => renderToStaticMarkup(createElement(component, props))
  const form = { members, tombstones, defaults, projects: [] }
  const candidateCount = html => (html.match(/class="shrink-0 accent-accent"/g) ?? []).length

  const created = render(RoomFormDialog, form)
  assert.match(created, /<option value="full" selected="">完整权限/)
  assert.match(created, /确认完整权限并创建房间/)
  assert.match(created, /已跳过：已删除渠道（已移除）、停用渠道（已停用）、自定义名称（需配置）/)
  assert.match(created, /<option value="legacy" selected="">/)
  assert.equal(candidateCount(created), 2)
  assert.doesNotMatch(created, /去配置/)

  assert.doesNotMatch(created, /配置模型渠道/)
  const limited = members.slice(2)
  const empty = render(RoomFormDialog, { ...form, members: limited })
  assert.doesNotMatch(empty, /aria-label="房间成员"[^>]*tabindex/i)
  assert.match(created, /grid-cols-2 gap-2"><label[^>]*min-w-0[^>]*>房间名称/)
  assert.match(empty, /可选 0 名，还缺 2 名.*停用或未配置不可选.*配置模型渠道/s)
  const single = render(RoomFormDialog, { ...form, members: members.slice(1) })
  assert.match(single, /可选 1 名，还缺 1 名/)
  assert.match(single, /<button[^>]*disabled[^>]*>确认完整权限并创建房间/)
  assert.doesNotMatch(render(RoomFormDialog, { ...form, members: limited, room }), /配置模型渠道/)

  const edited = render(RoomFormDialog, { ...form, room })
  assert.doesNotMatch(edited, /确认完整权限并创建房间/)
  assert.doesNotMatch(edited, /已跳过/)
  assert.match(edited, /<option value="removed" selected="">已删除渠道<\/option>/)
  assert.equal(candidateCount(edited), 5)

  const panel = render(MembersPanel, { members, tombstones, room, accounts: [] })
  for (const label of ['已删除渠道', '已移除', '已停用', '需配置']) assert.ok(panel.includes(label), label)
  assert.doesNotMatch(panel, /aria-label="停止 已删除渠道"/)
  const choices = render(MembersPanel, { members, accounts: [] })
  assert.match(choices, /Claude/)
  assert.doesNotMatch(choices, /停用渠道|自定义名称/)

  const settings = render(RosterFields, { members, roster: { memberIds: ['disabled', 'unconfigured'], chair: 'disabled' } })
  assert.equal(candidateCount(settings), members.length)
  assert.match(settings, /<option value="disabled" selected="">停用渠道<\/option>/)
})

test('room permission entry shows actual mode, read-only overrides and channel restrictions', async () => {
  const { roomMode, permissionPatch, memberPermission } = await vite.ssrLoadModule('/src/lib/roomPermissions.ts')
  const { ApprovalMenu } = await vite.ssrLoadModule('/src/components/room/ApprovalMenu.tsx')
  for (const mode of ['read_only', 'auto', 'full']) {
    assert.equal(roomMode(permissionPatch(mode)), mode)
  }
  const room = { allowMemberWrite: true, approvalTier: 'full', roster: { a: { tier: 1 } } }
  const render = (patch, readOnce = false) => renderToStaticMarkup(createElement(ApprovalMenu, {
    room: { ...room, ...patch }, members: [], readOnce,
  }))
  assert.match(render({}), />完整权限</)
  assert.match(render({ allowMemberWrite: false }), />只读模式</)
  assert.match(render({ archived: true }), />只读模式</)
  assert.match(render({ approvalTier: 'auto' }), />自动批准</)
  assert.match(render({ discussion: true }), />讨论只读</)
  assert.match(render({}, true), />仅本条只读</)
  const member = { id: 'a', available: true, writeCapable: true }
  assert.equal(memberPermission(room, member), '支持工作区写入')
  assert.equal(memberPermission({ ...room, discussion: true }, member), '讨论只读')
  assert.equal(memberPermission(room, { ...member, writeCapable: false, writeTransport: 'none' }), '渠道不支持写入')
  assert.equal(memberPermission(room, { ...member, enabled: false }), '渠道已停用')
  assert.equal(memberPermission(room, { ...member, gated: true }), '渠道已暂停')
})

test('额外目录须选择后确认，降级后仍可查看和撤销已有授权', async () => {
  const { AuthorizedRootsDialog } = await vite.ssrLoadModule('/src/components/room/AuthorizedRootsDialog.tsx')
  const render = patch => renderToStaticMarkup(createElement(AuthorizedRootsDialog, {
    room: { title: '房间', allowMemberWrite: true, approvalTier: 'full', authorizedRoots: ['D:/assets'], ...patch },
  }))
  const current = render({})
  assert.match(current, /修改不计入工作树补丁/)
  assert.match(current, /选择目录/)
  assert.doesNotMatch(current, /确认授权读写/)
  const restricted = render({ allowMemberWrite: false })
  assert.match(restricted, /仅完整权限时生效/)
  assert.match(restricted, /D:\/assets.*撤销授权/)
  assert.doesNotMatch(restricted, /选择目录/)
})

test('审批展示原因、目标路径和命令，保留 R6 逐次确认', async () => {
  const { ApprovalCard } = await vite.ssrLoadModule('/src/components/room/ApprovalCard.tsx')
  const render = patch => renderToStaticMarkup(createElement(ApprovalCard, {
    member: '成员', fullTier: true, approval: {
      tier: 'auto', kind: 'tool_call', decision: 'pending', tool: { name: 'Shell', command: 'npm ci', target: 'D:/src' }, ...patch,
    },
  }))
  assert.match(render({}), /超出自动批准范围.*D:\/src.*npm ci/)
  assert.match(render({ reason: 'bypass_sandbox' }), /沙箱外执行/)
  assert.match(render({ rule: 'R6', tier: 'full' }), /修改授权控制配置.*确认本次修改控制配置/)
})

test('room settings and member lists keep built-in marks when only a saved ID remains', async () => {
  const { RosterFields } = await vite.ssrLoadModule('/src/components/panels/RoomFormDialog.tsx')
  const { MembersPanel } = await vite.ssrLoadModule('/src/components/panels/MembersPanel.tsx')
  const room = { memberIds: ['gala', 'galax', 'removed'], chair: 'gala' }
  const shared = { members: [], tombstones }
  for (const element of [
    createElement(RosterFields, { ...shared, roster: room, existingMemberIds: room.memberIds }),
    createElement(MembersPanel, { ...shared, room, accounts: [] }),
  ]) {
    const html = renderToStaticMarkup(element)
    assert.match(html, /<img [^>]*src="[^"]*\/gala\.svg"/)
    assert.match(html, /<img [^>]*src="[^"]*\/galax\.svg"/)
    assert.equal(html.match(/<img /g)?.length, 2)
    assert.match(html, /已删除渠道/)
    assert.equal(html.match(/已移除/g)?.length, 3)
  }
})

test('a custom avatar takes priority and clearing it restores the transparent model mark', async () => {
  const { Avatar } = await vite.ssrLoadModule('/src/components/Identity.tsx')
  const render = src => renderToStaticMarkup(createElement(Avatar, { id: 'gala', src }))
  const custom = render('/my-avatar.png')
  assert.match(custom, /<img [^>]*src="\/my-avatar\.png"/)
  assert.match(custom, /class="avatar-custom"/)
  const restored = render('')
  assert.match(restored, /<img [^>]*src="[^"]*\/gala\.svg"/)
  assert.doesNotMatch(restored, /avatar-custom/)
})
