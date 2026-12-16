import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import ts from '../web/node_modules/typescript/lib/typescript.js'
import * as React from '../web/node_modules/react/index.js'

const read = path => readFile(new URL(path, import.meta.url), 'utf8')
const compile = source => ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.React },
}).outputText
// Execute the actual App handler with controlled state and a deferred transport.
const app = await read('../web/src/App.tsx')
const source = ts.createSourceFile('App.tsx', app, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
let sendSource
function visit(node) {
  if (ts.isFunctionDeclaration(node) && node.name?.text === 'send') sendSource = node.getText(source)
  ts.forEachChild(node, visit)
}
visit(source)
assert.ok(sendSource)
const originalText = '@codex-me 请按这份引用修改'
const originalReply = { id: 'quote-1', text: '对应引用' }
function harness() {
  const state = { text: originalText, reply: originalReply, error: undefined, sending: '' }
  const room = { id: 'fixture', schema: 2, memberIds: ['codex-me'] }
  const calls = []
  let resolve, reject
  const setter = key => value => { state[key] = typeof value === 'function' ? value(state[key]) : value }
  const bindings = {
    room, boot: { token: 'fixture' }, roomPending: false, allMembers: [],
    setText: setter('text'), setReply: setter('reply'), setMessageError: setter('error'), setSendingId: setter('sending'),
    sendRoomMessage: (...args) => {
      calls.push(args)
      return new Promise((done, fail) => { resolve = done; reject = fail })
    },
  }
  const send = options => new Function(...Object.keys(bindings), 'text', 'reply',
    `${compile(sendSource)}; return send`)(...Object.values(bindings), state.text, state.reply)(options)
  return { state, calls, send, resolve: value => resolve(value), reject: error => reject(error) }
}
const receipt = outcome => ({ route: 'interject', outcome, message: `投递结果：${outcome}` })

// Follow the repository's lightweight Composer harness: real JSX/handlers, inert peripheral controls.
const composerBody = compile(await read('../web/src/components/room/Composer.tsx'))
  .replace(/^import .*$/gm, '').replace('export function Composer', 'function Composer')
const bindings = {
  React, useState: initial => [initial, () => {}], useRef: initial => ({ current: initial }),
  useId: () => 'fixture', useEffect() {}, useLayoutEffect() {},
  composerRecipient: () => ({ label: '点名 Codex', description: '点名意图：Codex' }),
  memberName: member => member.label, formatCount: String, statusText: {},
  useGalaxTray: () => [{ enabled: false }, () => {}, undefined, false],
}
for (const name of ['Icon', 'Plus', 'ImagePlus', 'LoaderCircle', 'Avatar', 'AccountBadge', 'Button',
  'DropdownMenu', 'DropdownMenuTrigger', 'DropdownMenuContent', 'DropdownMenuItem', 'Tooltip',
  'TooltipTrigger', 'TooltipContent', 'GalaxTray', 'ApprovalMenu', 'GalaxStudioDrawer']) bindings[name] = name
const Composer = new Function(...Object.keys(bindings), `${composerBody}; return Composer`)(...Object.values(bindings))
function elements(node) {
  if (!node || typeof node !== 'object') return []
  if (Array.isArray(node)) return node.flatMap(elements)
  return [node, ...elements(node.props?.children)]
}
function composer(h) {
  const member = { id: 'codex-me', label: 'Codex', available: true }
  return elements(Composer({
    text: h.state.text, setText: text => { h.state.text = text }, reply: h.state.reply, clearReply() {},
    members: [member], allMembers: [member], recipient: 'Codex', running: true, runningMembers: [member],
    room: { id: 'fixture', schema: 2 }, token: 'fixture', send: h.send,
    error: h.state.error?.text ?? '', sending: Boolean(h.state.sending), blocked: false, focusSignal: 0,
  }))
}

test('无附件明确拒绝保留正文、点名、引用和 alert，返回失败；仅手动重试', async () => {
  const h = harness()
  const pending = h.send()
  assert.equal(h.state.sending, 'fixture')
  h.resolve(receipt('rejected'))
  assert.equal(await pending, false)
  assert.equal(h.state.text, originalText)
  assert.equal(h.state.reply, originalReply)
  assert.equal(h.state.sending, '')
  const tree = composer(h)
  assert.equal(tree.find(n => n.props?.role === 'alert').props.children, receipt('rejected').message)
  assert.ok(tree.some(n => n.props?.children === originalReply.text))
  const button = tree.find(n => n.props?.type === 'submit')
  assert.equal(button.props.children[0], '插话')
  assert.equal(button.props.disabled, false)
  const input = tree.find(n => n.type === 'textarea')
  assert.equal(input.props.value, originalText)
  input.props.onChange({ target: { value: originalText + '，手动补充', selectionStart: 0 } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.calls.length, 1, '拒绝后不自动重发')
  const retry = h.send()
  assert.equal(h.calls.length, 2)
  assert.deepEqual(h.calls[1][2], { text: h.state.text, replyTo: originalReply.id })
  h.resolve(receipt('injected'))
  assert.equal(await retry, true)
  assert.equal(h.state.text, '')
  assert.equal(h.state.reply, undefined)
})

test('拒绝回执迟到时不恢复旧快照、不清空新正文或新引用', async () => {
  for (const nextReply of [originalReply, { id: 'quote-2', text: '新引用' }, undefined]) {
    const h = harness()
    const pending = h.send()
    h.state.text = '@codex-me 等待期间的新输入'
    h.state.reply = nextReply
    h.resolve(receipt('rejected'))
    assert.equal(await pending, false)
    assert.equal(h.state.text, '@codex-me 等待期间的新输入')
    assert.equal(h.state.reply, nextReply)
    assert.equal(h.calls.length, 1)
  }
})

test('附件拒绝、两种 uncertain、成功回执和普通消息维持原行为', async () => {
  for (const attachments of [undefined, [], ['image-1']]) {
    for (const result of [receipt('rejected'), receipt('uncertain'), receipt('injected'), receipt('queued'),
      receipt('queued_local'), { route: 'message', routed: ['codex-me'] }]) {
      const h = harness()
      const options = attachments === undefined ? undefined : { attachments }
      const pending = h.send(options)
      h.resolve(result)
      const retained = result.route === 'interject' &&
        (result.outcome === 'rejected' || (result.outcome === 'uncertain' && Boolean(attachments?.length)))
      assert.equal(await pending, !retained)
      assert.equal(h.state.text, retained ? originalText : '')
      assert.equal(h.state.reply, retained ? originalReply : undefined)
      assert.equal(h.state.error?.text, ['rejected', 'uncertain'].includes(result.outcome) ? result.message : undefined)
      assert.equal(h.state.sending, '')
      assert.equal(h.calls.length, 1)
      assert.deepEqual(h.calls[0][2], { text: originalText, replyTo: originalReply.id, ...options })
    }
  }
})

test('HTTP 异常继续返回失败并保留草稿与引用', async () => {
  const h = harness()
  const pending = h.send()
  h.reject(new Error('HTTP 409 fixture'))
  assert.equal(await pending, false)
  assert.equal(h.state.text, originalText)
  assert.equal(h.state.reply, originalReply)
  assert.equal(h.state.error.text, 'HTTP 409 fixture')
  assert.equal(h.state.sending, '')
  assert.equal(h.calls.length, 1)
})
