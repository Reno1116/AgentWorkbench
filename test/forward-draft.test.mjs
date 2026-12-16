import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import ts from '../web/node_modules/typescript/lib/typescript.js'
import { mentionPattern, stripCodeAndQuotes } from '../lib/control/relay.mjs'

const app = await readFile(new URL('../web/src/App.tsx', import.meta.url), 'utf8')
const helper = await readFile(new URL('../web/src/lib/forward-draft.ts', import.meta.url), 'utf8')
const compile = source => ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
}).outputText
const { forwardDraft } = await import(`data:text/javascript;base64,${Buffer.from(compile(helper)).toString('base64')}`)

test('forward preserves the entire draft, including other mentions and whitespace', () => {
  for (const draft of ['', '第一行\n第二行', '  第一行\r\n\t第二行  \n', ' \n\t ', '@codex 请看看\n保留这一行']) {
    assert.equal(forwardDraft(draft, 'claude'), `@claude ${draft}`)
  }
})

test('complete existing mentions prevent duplicates anywhere in the draft', () => {
  for (const target of ['claude', 'claude-gala', '自定义_成员']) {
    for (const draft of [`@${target}`, ` \n@${target} 请看\n`, `请（@${target}）检查`, `@codex \n@${target}\t内容`]) {
      assert.equal(forwardDraft(draft, target), draft)
    }
  }
})

test('emails and similar member prefixes do not count as the target mention', () => {
  for (const draft of ['user@claude', 'user.name+tag@claude.com', '@claude-gala 请看', '@claude2', '@claude_extra', '@claud', '@@claude']) {
    assert.equal(forwardDraft(draft, 'claude'), `@claude ${draft}`)
  }
  assert.equal(forwardDraft('@claude 请看', 'claude-gala'), '@claude-gala @claude 请看')
})

test('repeated forwarding is idempotent and keeps prior target mentions', () => {
  const draft = ' \n两行\n草稿  '
  const first = forwardDraft(draft, 'claude')
  assert.equal(forwardDraft(first, 'claude'), first)
  const second = forwardDraft(first, 'codex')
  assert.equal(second, `@codex ${first}`)
  assert.equal(forwardDraft(second, 'claude'), second)
})

test('schema-2 ordinary drafts retain the original behavior', () => {
  const drafts = ['', '第一行\n第二行', '  第一行\r\n\t第二行  \n', ' \n\t ', '@codex 请看',
    '@claude', '请（@claude）检查', 'user@claude', '@claude-gala', '@claude2', '@claude_extra']
  for (const draft of drafts) {
    assert.equal(forwardDraft(draft, 'claude', 2), forwardDraft(draft, 'claude', 1))
  }
})

test('forwarding agrees with server mention visibility for both room schemas', () => {
  const drafts = [
    '> @codex 这是引用',
    '~~~text\n@codex\n~~~',
    '> @claude 这是被引用的点名',
    '正文里 `@claude`',
    '```text\n@claude\n```',
    '  > @codex\r\n正文\r\n',
    '\t> @codex\n@claude 请看',
    '   ~~~~text\n@codex\n~~~\n@claude\n~~~~\n@deepseek',
    '```text\n@codex\n``` trailing\n@claude\n```\n@deepseek',
    '~~~text\n@claude\n```\n@codex',
    '前文 ``@claude ` @codex`` 后文 @deepseek',
    '`@claude` 和 `@codex`\n@deepseek',
    '`跨行\n@claude\n@codex`\n@deepseek',
    '`未闭合 @claude',
    '> ```\n@deepseek\n> @claude',
    '\n~~~text\n@claude\n~~~\n@codex',
    '> @codex\n@deepseek\n\n手写正文  ',
    '~~~text\n@codex\n~~~\n@claude 正文',
  ]
  const ids = (draft, schema) => new Set(Array.from(
    (schema === 2 ? stripCodeAndQuotes(draft) : draft).matchAll(mentionPattern), match => match[1],
  ))
  for (const schema of [undefined, 1, 2]) {
    for (const draft of drafts) {
      for (const target of ['claude', 'codex']) {
        const before = ids(draft, schema)
        const result = forwardDraft(draft, target, schema)
        assert.deepEqual(ids(result, schema), new Set([...before, target]), JSON.stringify({ schema, draft, target }))
        assert.ok(result.endsWith(draft), 'original draft must remain byte-for-byte intact')
        if (before.has(target)) assert.equal(result, draft)
        assert.equal(forwardDraft(result, target, schema), result, 'repeated forwarding must not stack')
      }
    }
  }
})

// Execute the actual App handler without mounting the application or starting a server.
const source = ts.createSourceFile('App.tsx', app, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
let quote
function findQuote(node) {
  if (ts.isFunctionDeclaration(node) && node.name?.text === 'quote') quote = node.getText(source)
  ts.forEachChild(node, findQuote)
}
findQuote(source)
assert.ok(quote, 'App.quote must remain covered by the regression test')

test('App forwarding uses the latest queued draft, keeps the source, focuses, and never sends', () => {
  let draft = '旧草稿'
  let reply
  let focus = 0
  const updates = []
  const room = { schema: 2 }
  const handler = new Function('setText', 'setReply', 'setFocusSignal', 'forwardDraft', 'normalizeSnippet', 'room',
    `${compile(quote)}; return quote`)(
    update => updates.push(update), value => { reply = value }, update => { focus = update(focus) },
    forwardDraft, value => value.trim().replace(/\s+/g, ' '),
    room,
  )
  const message = { id: 'codex-message', text: '@claude 请检查会话页' }
  handler(message, 'claude')
  handler(message, 'claude')
  draft = '  用户第一行\n@codex 用户第二行  '
  for (const update of updates) {
    assert.equal(typeof update, 'function', 'must compose queued updates against the latest draft')
    draft = update(draft)
  }
  assert.equal(draft, '@claude   用户第一行\n@codex 用户第二行  ')
  assert.deepEqual(reply, message)
  assert.equal(focus, 2)
  updates.length = 0
  handler(message, undefined, '  部分\n 引用  ')
  assert.deepEqual(reply, { id: message.id, text: '部分 引用' })
  assert.equal(updates.length, 0, 'ordinary quotes must not write to the draft')
  handler(message)
  assert.deepEqual(reply, message)
  assert.equal(updates.length, 0)
  assert.equal(focus, 4)
  assert.match(app, /clearReply=\{\(\) => setReply\(undefined\)\}/)
  assert.match(app, /onForward=\{room\.archived \? undefined : \(id, message\) => quote\(message, id\)\}/)
  for (const schema of [2, 1]) {
    room.schema = schema
    updates.length = 0
    handler(message, 'claude')
    const quotedDraft = '> @claude 引用\n> @codex 引用'
    assert.equal(updates[0](quotedDraft), schema === 2 ? `@claude \n${quotedDraft}` : quotedDraft)
  }
})
