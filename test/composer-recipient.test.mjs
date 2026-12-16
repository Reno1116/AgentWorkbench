import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import ts from '../web/node_modules/typescript/lib/typescript.js'
import * as React from '../web/node_modules/react/index.js'
import { renderToStaticMarkup } from '../web/node_modules/react-dom/server.node.js'
import { mentionPattern, stripCodeAndQuotes } from '../lib/control/relay.mjs'

const read = path => readFile(new URL(path, import.meta.url), 'utf8')
const compile = source => ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.React },
}).outputText
const moduleUrl = source => `data:text/javascript;base64,${Buffer.from(compile(source)).toString('base64')}`
const forwardUrl = moduleUrl(await read('../web/src/lib/forward-draft.ts'))
const { forwardDraft, draftMentions } = await import(forwardUrl)
const { composerRecipient } = await import(moduleUrl((await read('../web/src/lib/composer-recipient.ts'))
  .replace("'./forward-draft'", JSON.stringify(forwardUrl))))
const codex = { id: 'codex-me', label: 'Codex', available: true }
const claude = { id: 'claude', label: 'Claude', available: true }
const custom = { id: '房间成员', label: '成员', displayName: '策划小林', available: true }
const galax = { id: 'galax', label: 'Galax', available: true }
const members = [codex, claude, custom, galax]
const name = member => member.displayName || member.label
const hint = (text, schema = 2, roomMembers = members, directory = members, tray = false) =>
  composerRecipient(text, schema, roomMembers, directory, 'Codex', tray, name)

test('typed and forwarded mentions override the default; deleting or clearing restores it', () => {
  assert.equal(hint('@claude 请检查').label, '点名 Claude')
  assert.equal(hint(forwardDraft('原草稿', 'claude', 2)).label, '点名 Claude')
  for (const text of ['', '普通正文', 'user@claude', 'user.name+tag@claude.com']) {
    assert.equal(hint(text).label, '发给 Codex')
  }
  assert.equal(hint('@claude').label, '点名 Claude')
  assert.equal(hint('').label, '发给 Codex')
})

test('directory alias, room member names, deduplication, multiple names and all', () => {
  assert.equal(hint('@codex @codex-me @codex').label, '点名 Codex')
  const canonical = { id: 'codex', label: '原 Codex' }
  assert.equal(hint('@codex', 2, members, [...members, canonical]).label, '点名 原 Codex')
  assert.equal(hint('@房间成员', 2, [custom], []).label, '点名 策划小林')
  assert.equal(hint('@claude', 2, [codex]).label, '点名 Claude')
  const multiple = hint('@claude @codex @房间成员 @claude')
  assert.equal(multiple.label, '点名 3 人')
  assert.match(multiple.description, /Claude、Codex、策划小林/)
  assert.equal(hint('@all @claude').label, '点名全体')
  assert.match(hint('@all').description, /全体房间成员/)
  assert.equal(hint('@不存在').label, '点名待确认')
  assert.match(hint('@claude @不存在').description, /含未识别点名/)
  assert.doesNotMatch(hint('@claude').description, /已投递|投递成功/)
})

test('schema visibility matches backend code and quote rules without a second parser', () => {
  const drafts = ['> @claude', '`@claude`', '~~~text\n@claude\n~~~',
    '```text\n@claude\n``` trailing\n@codex\n```\n@房间成员',
    '前文 ``@claude ` @codex`` 后文 @房间成员', '`跨行\n@claude`\n@codex',
    '   > @claude\r\n@codex', '`未闭合 @claude', 'user.name+tag@claude.com']
  for (const schema of [undefined, 1, 2]) {
    for (const draft of drafts) {
      const expected = Array.from((schema === 2 ? stripCodeAndQuotes(draft) : draft)
        .matchAll(mentionPattern), match => match[1])
      assert.deepEqual(draftMentions(draft, schema), expected)
    }
  }
  for (const draft of drafts.slice(0, 3)) {
    assert.equal(hint(draft).label, '发给 Codex')
    assert.equal(hint(draft, 1).label, '点名 Claude')
  }
})

test('Galax intent preserves explicit and tray defaults while other members take precedence', () => {
  assert.equal(hint('', 2, members, members, true).label, '发给 galax')
  assert.equal(hint('@galax').label, '点名 Galax')
  assert.equal(hint('@galax @claude').label, '点名 Claude')
  assert.equal(hint('@galax @all').label, '点名全体')
})

// Render the actual Composer with inert peripheral controls, without a browser or service.
const composerSource = await read('../web/src/components/room/Composer.tsx')
const body = compile(composerSource).replace(/^import .*$/gm, '').replace('export function Composer', 'function Composer')
const passthrough = ({ children }) => children
const tooltipDescriptions = []
const bindings = {
  React, useEffect: React.useEffect, useId: React.useId, useLayoutEffect: React.useLayoutEffect,
  useRef: React.useRef, useState: React.useState, composerRecipient, memberName: name, formatCount: String,
  Icon: () => null, Plus: () => null, ImagePlus: () => null, LoaderCircle: () => null,
  Avatar: () => null, AccountBadge: () => null, statusText: {},
  Button: ({ children, type, disabled, className, ...props }) => React.createElement('button', {
    type, disabled, className, 'aria-label': props['aria-label'],
  }, children),
  DropdownMenu: passthrough, DropdownMenuTrigger: passthrough, DropdownMenuContent: () => null,
  DropdownMenuItem: () => null, Tooltip: passthrough, TooltipTrigger: passthrough,
  TooltipContent: ({ children }) => { tooltipDescriptions.push(children); return null },
  GalaxTray: () => null, ApprovalMenu: () => null, GalaxStudioDrawer: () => null,
  useGalaxTray: () => [{ enabled: false }, () => {}, undefined, false],
}
const Composer = new Function(...Object.keys(bindings), `${body}; return Composer`)(...Object.values(bindings))
const render = (text, overrides = {}) => renderToStaticMarkup(React.createElement(Composer, {
  text, setText() {}, members, allMembers: members, recipient: 'Codex', running: false, runningMembers: [],
  room: { id: 'fixture', schema: 2 }, token: '', clearReply() {}, send: async () => true,
  error: '', sending: false, blocked: false, focusSignal: 0, onUpdatePermissions: async () => {}, ...overrides,
}))

test('Composer renders the current hint and accessible full names, independently of the quote bar', () => {
  const markup = render('@claude')
  assert.match(markup, /点名 Claude/)
  assert.doesNotMatch(markup, /发给 Codex/)
  assert.match(markup, /aria-describedby="[^"]+"/)
  assert.equal(tooltipDescriptions.at(-1), '点名意图：Claude；实际投递以发送结果为准')
  assert.match(markup, /composer-recipient-tag relative min-w-0 overflow-hidden/)
  assert.match(markup, /send-button shrink-0/)
  assert.match(render('', { reply: { id: 'quote', text: '@claude 引用' } }), /发给 Codex/)
  assert.match(render('> @claude'), /发给 Codex/)
  assert.match(render(forwardDraft('原草稿', 'claude', 2)), /点名 Claude/)
  const long = '这是一位名称非常长的成员完整显示名'
  assert.match(render('@房间成员', { members: [{ ...custom, displayName: long }] }), new RegExp(`<span class="sr-only">点名意图：${long}；`))
  assert.match(render('@claude @codex'), /点名 2 人/)
  assert.match(render('@claude @codex'), /Claude、Codex/)
})

test('long recipient contains its absolute hidden description and keeps one full-name tooltip', () => {
  const long = '产品协作与联调验收负责人兼多端体验设计师'
  const markup = render('@claude', { members: [{ ...claude, displayName: long }] })
  const tag = /<span id="([^"]+)" tabindex="0" class="composer-recipient-tag relative min-w-0 overflow-hidden">/.exec(markup)
  assert.ok(tag, 'only the recipient tag establishes a positioning and clipping boundary')
  assert.ok(markup.includes(`aria-describedby="${tag[1]}"`), 'textarea retains its full-name description')
  assert.ok(markup.includes(`<span class="sr-only">点名意图：${long}；实际投递以发送结果为准</span>`))
  assert.equal(tooltipDescriptions.at(-1), `点名意图：${long}；实际投递以发送结果为准`)
  assert.doesNotMatch(markup, /title="点名意图：/)
  assert.doesNotMatch(markup, /class="(?:composer|composer-actions|send-button) [^"]*overflow-hidden/)
  assert.match(markup, /send-button shrink-0/)
})

test('running descriptions and insertion labels remain intact across draft changes', () => {
  const props = { running: true, runningMembers: [claude] }
  const interject = render('@claude', props)
  assert.match(interject, /data-mode="interject"/)
  assert.match(interject, /插话/)
  assert.match(interject, /@claude 运行中；单独 @ 运行中成员可纠偏/)
  assert.match(interject, /点名意图：Claude/)
  assert.match(render('', props), /发给 Codex/)
  assert.match(render('@codex', props), /data-mode="side"/)
})
