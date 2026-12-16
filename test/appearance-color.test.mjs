import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { fileURLToPath } from 'node:url'
import { renderToStaticMarkup } from '../web/node_modules/react-dom/server.node.js'
import { createServer } from '../web/node_modules/vite/dist/node/index.js'
import { normalizeColorInput } from '../web/src/theme/appearance-color.ts'

// Reuse the settings hook harness pattern: real handlers, no DOM or browser service.
const vite = await createServer({
  configFile: false, root: fileURLToPath(new URL('../web/', import.meta.url)),
  optimizeDeps: { noDiscovery: true },
  resolve: { alias: { '@': fileURLToPath(new URL('../web/src', import.meta.url)) } },
  plugins: [{
    name: 'appearance-color-hooks', enforce: 'pre',
    resolveId(id) { if (id === 'virtual:color-hooks') return '\0color-hooks' },
    load(id) {
      if (id === '\0color-hooks') return `
        export const useState = initial => globalThis.__colorHooks.state(initial);
        export const useSyncExternalStore = (_, snapshot) => snapshot();
      `
    },
    transform(code, id) {
      if (id.endsWith('/theme/AppearanceSettingsCard.tsx')) {
        return code.replace("from 'react'", "from 'virtual:color-hooks'")
      }
    },
  }],
  server: { middlewareMode: true, hmr: false, watch: null, ws: false },
})
after(() => { delete globalThis.__colorHooks; return vite.close() })
const { AppearanceSettingsCard } = await vite.ssrLoadModule('/src/theme/AppearanceSettingsCard.tsx')
const { getAppearanceSnapshot, resetAppearance } = await vite.ssrLoadModule('/src/theme/appearance.ts')

function elements(node) {
  if (!node || typeof node !== 'object') return []
  if (Array.isArray(node)) return node.flatMap(elements)
  return [node, ...elements(node.props?.children), ...elements(node.props?.action)]
}

function harness(t) {
  const data = new Map(), tokens = new Map(), writes = []
  const oldWindow = globalThis.window, oldDocument = globalThis.document
  globalThis.window = { localStorage: {
    setItem(key, value) { writes.push(value); data.set(key, value) },
    removeItem(key) { data.delete(key) },
  } }
  globalThis.document = { documentElement: { style: { setProperty: tokens.set.bind(tokens) } } }
  t.after(() => {
    if (oldWindow === undefined) delete globalThis.window
    else globalThis.window = oldWindow
    if (oldDocument === undefined) delete globalThis.document
    else globalThis.document = oldDocument
  })
  resetAppearance()
  const slots = new Map()
  let current, cursor, tree, fields, generation
  const invoke = (key, fn) => {
    if (!slots.has(key)) slots.set(key, [])
    current = slots.get(key); cursor = 0
    return fn()
  }
  globalThis.__colorHooks = { state(initial) {
    const state = current, index = cursor++
    if (!(index in state)) state[index] = initial
    return [state[index], value => { state[index] = typeof value === 'function' ? value(state[index]) : value }]
  } }
  const render = () => {
    tree = invoke('root', AppearanceSettingsCard)
    const group = elements(tree).find(n => n.props?.className === 'appearance-fields')
    if (generation !== group.key) {
      for (const key of slots.keys()) if (key !== 'root') slots.delete(key)
      generation = group.key
    }
    fields = new Map(elements(tree).filter(n => n.props?.colorKey).map(n =>
      [n.props.colorKey, invoke(n.props.colorKey, () => n.type(n.props))]))
  }
  const input = key => elements(fields.get(key)).find(n => n.props?.type === 'text')
  const change = (value, key = 'heading') => {
    input(key).props.onChange({ currentTarget: { value } }); render()
  }
  const blur = (key = 'heading') => { input(key).props.onBlur(); render() }
  const press = (key, color = 'heading', isComposing = false) => {
    const event = { key, nativeEvent: { isComposing }, prevented: false, stopped: false,
      preventDefault() { this.prevented = true }, stopPropagation() { this.stopped = true } }
    input(color).props.onKeyDown(event); render()
    return event
  }
  const swatch = (value, key = 'heading') => {
    elements(fields.get(key)).find(n => n.props?.type === 'color')
      .props.onChange({ currentTarget: { value } }); render()
  }
  const reset = () => {
    elements(tree).find(n => n.props?.children === '恢复默认').props.onClick(); render()
  }
  render()
  return { change, blur, press, swatch, reset, input, data, tokens, writes,
    field: key => fields.get(key), html: key => renderToStaticMarkup(fields.get(key)),
    applied: () => getAppearanceSnapshot().color.heading }
}

test('三/六位 HEX 大小写按原规则规范化；无效格式不接受', () => {
  for (const [input, expected] of [['#AbC', '#aabbcc'], ['#abc', '#aabbcc'], ['#ABCDEF', '#abcdef'], ['#123456', '#123456']]) {
    assert.equal(normalizeColorInput(input), expected)
  }
  for (const input of ['', '#zzzzzz', '#12', '#abcd', '#12345678', 'red', 'abcdef', ' #abc', '#abc ']) {
    assert.equal(normalizeColorInput(input), undefined)
  }
})

test('常态与错误态保留同一控件行，格式提示使用标签侧预留空间', t => {
  const h = harness(t)
  const rows = key => {
    const field = h.field(key)
    return field.type(field.props).props.children.filter(Boolean)
  }
  for (const key of ['heading', 'body', 'inlineCode', 'inlineCodeBg', 'codeBlock', 'muted', 'link']) {
    assert.equal(rows(key).length, 1)
    const row = elements(rows(key)[0])
    assert.ok(row.some(n => n.type === 'label'))
    assert.deepEqual(row.filter(n => n.props?.type).map(n => n.props.type), ['color', 'text'])
    assert.equal(h.field(key).props.action.props.className, 'flex items-center gap-2')
    assert.match(h.input(key).props.className, /\bw-23\b/)
    const label = h.field(key).props.label
    assert.equal(label.props.className, 'block min-h-8 leading-4')
    const hint = elements(label).find(n => n.props?.id?.endsWith('-error'))
    assert.equal(hint.props.className, 'block min-h-4 text-caption leading-4 text-danger')
    assert.equal(hint.props.children, null)
  }
  for (const key of ['heading', 'inlineCodeBg']) {
    const cleanLabel = h.field(key).props.label
    h.change('#zzzzzz', key); h.blur(key)
    assert.equal(rows(key).length, 1, '错误不增加 Field 的独占行')
    const label = h.field(key).props.label
    assert.equal(label.props.className, cleanLabel.props.className)
    assert.equal(label.props.children[0].props.children, cleanLabel.props.children[0].props.children)
    const hint = elements(label).find(n => n.props?.role === 'alert')
    assert.equal(hint.props.children, '#RGB / #RRGGBB')
    assert.equal(hint.props.className, cleanLabel.props.children[1].props.className)
    assert.equal(h.input(key).props['aria-describedby'], hint.props.id)
    assert.equal(rows('body').length, 1)
  }
})

test('无效值失焦/Enter 保留原文且关联本字段错误，不写色块、预览或存储', t => {
  const h = harness(t)
  for (const submit of [() => h.blur(), () => h.press('Enter')]) {
    h.change('#zzzzzz'); submit()
    assert.equal(h.input('heading').props.value, '#zzzzzz')
    assert.equal(h.input('heading').props['aria-invalid'], true)
    const html = h.html('heading')
    assert.match(html, /aria-describedby="appearance-color-heading-hex-error"/)
    assert.match(html, /id="appearance-color-heading-hex-error" role="alert"[^>]*>#RGB \/ #RRGGBB/)
    assert.match(html, /type="color" value="#ffffff"/)
    assert.equal(h.input('body').props['aria-invalid'], undefined)
    assert.equal(h.applied(), '#ffffff')
    assert.equal(h.tokens.get('--aw-c-heading'), '#ffffff')
    assert.equal(h.writes.length, 0); assert.equal(h.data.size, 0)
  }
})

test('合法修正提交小写六位并清错，其他字段错误不被清除', t => {
  const h = harness(t)
  h.change('#oops', 'body'); h.blur('body')
  for (const value of ['#AbC', '#ABCDEF', '#123', '#abcdef']) {
    h.change('#zzzzzz'); h.blur()
    h.change(value)
    if (value.length === 4) h.blur()
    else h.press('Enter')
    const expected = normalizeColorInput(value)
    assert.equal(h.applied(), expected)
    assert.equal(h.input('heading').props.value, expected)
    assert.equal(h.input('heading').props['aria-invalid'], undefined)
    assert.equal(h.input('heading').props['aria-describedby'], undefined)
    assert.equal(h.tokens.get('--aw-c-heading'), expected)
    assert.equal(JSON.parse(h.writes.at(-1)).color.heading, expected)
    assert.equal(h.input('body').props['aria-invalid'], true)
  }
})

test('Esc 只撤销当前草稿/错误并阻止设置关闭；干净字段继续正常 Esc', t => {
  const h = harness(t)
  h.swatch('#123456')
  for (const invalid of [false, true]) {
    h.change(invalid ? '#zzzzzz' : '#aBc')
    if (invalid) h.blur()
    const event = h.press('Escape')
    assert.equal(event.prevented, true); assert.equal(event.stopped, true)
    assert.equal(h.input('heading').props.value, '#123456')
    assert.equal(h.input('heading').props['aria-invalid'], undefined)
    h.blur()
    assert.equal(h.writes.length, 1)
    const clean = h.press('Escape')
    assert.equal(clean.prevented, false); assert.equal(clean.stopped, false)
  }
  h.change('#abc'); h.press('Enter', 'heading', true)
  assert.equal(h.writes.length, 1, '输入法组合中的 Enter 不提交')
})

test('色块选色含相同值、恢复默认含原本默认均清除相应草稿与错误', t => {
  const h = harness(t)
  for (const value of ['#ffffff', '#123456']) {
    h.change('#zzzzzz'); h.blur(); h.swatch(value)
    assert.equal(h.input('heading').props.value, value)
    assert.equal(h.input('heading').props['aria-invalid'], undefined)
  }
  for (let i = 0; i < 2; i++) {
    h.change('#zzzzzz'); h.blur()
    h.change('#oops', 'body'); h.blur('body'); h.reset()
    assert.equal(h.input('heading').props.value, '#ffffff')
    assert.equal(h.input('heading').props['aria-invalid'], undefined)
    assert.equal(h.input('body').props['aria-invalid'], undefined)
    assert.equal(h.data.size, 0)
  }
})
