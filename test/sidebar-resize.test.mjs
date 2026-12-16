import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from '../web/node_modules/typescript/lib/typescript.js'
import * as jsxRuntime from '../web/node_modules/react/jsx-runtime.js'

const source = readFileSync(new URL('../web/src/components/shell/AppShell.tsx', import.meta.url), 'utf8')
const script = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText
const widthKey = 'wb.sidebar.width'

// Exercise the actual component handlers with lightweight hook slots, without a DOM or service.
// Browser focus traversal, responsive visibility and Radix positioning remain browser acceptance items.
function mount({ stored, blockRead = false, blockWrite = false, data = new Map() } = {}) {
  if (stored !== undefined) data.set(widthKey, stored)
  let cursor = 0
  const slots = []
  const hooks = {
    useState(initial) {
      const index = cursor++
      if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial
      return [slots[index], value => { slots[index] = typeof value === 'function' ? value(slots[index]) : value }]
    },
    useRef(initial) {
      const index = cursor++
      return slots[index] ??= { current: initial }
    },
    useEffect() {},
  }
  const exports = {}
  const body = { style: { userSelect: 'text' } }
  runInNewContext(script, {
    exports,
    require(name) {
      if (name === 'react') return hooks
      if (name === 'react/jsx-runtime') return jsxRuntime
      if (name === '../ui/tooltip') return Object.fromEntries(
        ['Tooltip', 'TooltipContent', 'TooltipProvider', 'TooltipTrigger'].map(name => [name, name]),
      )
      throw new Error(`Unexpected dependency: ${name}`)
    },
    localStorage: {
      getItem(key) { if (blockRead) throw new Error('read denied'); return data.get(key) ?? null },
      setItem(key, value) { if (blockWrite) throw new Error('write denied'); data.set(key, value) },
    },
    document: { body },
  })
  const props = { toolbar: '工具栏', sidebar: '最后一个链接', children: '新建房间', overlays: null, inspectorPushed: false }
  function nodes(node) {
    if (Array.isArray(node)) return node.flatMap(nodes)
    if (!node?.props) return []
    return [node, ...nodes(node.props.children)]
  }
  function render(patch = {}) {
    Object.assign(props, patch)
    cursor = 0
    const tree = exports.AppShell(props)
    return nodes(tree)
  }
  const separator = () => render().find(node => node.props.role === 'separator')?.props
  function key(key, modifiers = {}) {
    let prevented = false
    let stopped = false
    separator().onKeyDown({
      key, ...modifiers,
      preventDefault() { prevented = true }, stopPropagation() { stopped = true },
    })
    return { prevented, stopped }
  }
  return { render, separator, key, data, body }
}

test('separator follows sidebar content, exposes width and keeps the desktop boundary and focus hint', () => {
  const app = mount()
  const nodes = app.render()
  const aside = nodes.find(node => node.type === 'aside')
  const separator = app.separator()
  assert.equal(aside.props.children[0], '最后一个链接')
  assert.ok(nodes.indexOf(aside) < nodes.findIndex(node => node.props.role === 'separator'))
  assert.ok(nodes.findIndex(node => node.props.role === 'separator') < nodes.findIndex(node => node.type === 'main'))
  assert.match(aside.props.className, /hidden.*min-\[1100px\]:block/)
  assert.equal(separator.tabIndex, 0)
  assert.equal(separator['aria-label'], '调整会话侧栏宽度')
  assert.equal(separator['aria-orientation'], 'vertical')
  assert.equal(separator['aria-valuemin'], 220)
  assert.equal(separator['aria-valuemax'], 460)
  assert.equal(separator['aria-valuenow'], 240)
  assert.equal(separator['aria-valuetext'], '240 像素')
  assert.match(separator.className, /w-1\.5.*focus-visible:bg-accent\/40.*focus-visible:outline-accent/)
  const hint = nodes.find(node => node.type === 'TooltipContent')
  assert.equal(hint.props.children.join(''), '240 像素 · 拖动或 ← → 调宽 · 双击或回车复位')
  assert.equal(separator.title, undefined)
  assert.match(hint.props.className, /pointer-events-none/)
  assert.equal(app.render({ sidebar: null }).some(node => node.props.role === 'separator'), false)
  assert.equal(app.render({ sidebar: null }).some(node => node.type === 'TooltipContent'), false)
})

test('arrows use equal steps, clamp at limits, Home/End jump and Enter resets with persistence', () => {
  const app = mount()
  for (const [key, width] of [
    ['ArrowRight', 250], ['ArrowRight', 260], ['ArrowLeft', 250],
    ['Home', 220], ['ArrowLeft', 220], ['End', 460], ['ArrowRight', 460], ['Enter', 240],
  ]) {
    assert.deepEqual(app.key(key), { prevented: true, stopped: true })
    assert.equal(app.separator()['aria-valuenow'], width)
    assert.equal(app.data.get(widthKey), String(width))
  }
  app.key('ArrowRight')
  assert.equal(mount({ data: app.data }).separator()['aria-valuenow'], 250)
  for (const key of ['Tab', 'ArrowUp', 'ArrowDown', 'Escape', ' ', 'a']) {
    assert.deepEqual(app.key(key), { prevented: false, stopped: false })
  }
  assert.deepEqual(app.key('Tab', { shiftKey: true }), { prevented: false, stopped: false })
  for (const modifier of ['ctrlKey', 'altKey', 'metaKey', 'shiftKey']) {
    assert.deepEqual(app.key('ArrowRight', { [modifier]: true }), { prevented: false, stopped: false })
  }
  assert.equal(app.separator()['aria-valuenow'], 250)
})

test('storage remains optional and saved input is bounded', () => {
  for (const [stored, width] of [['', 240], ['bad', 240], ['Infinity', 240], ['200', 220], ['900', 460], ['315', 315]]) {
    assert.equal(mount({ stored }).separator()['aria-valuenow'], width)
  }
  const app = mount({ blockRead: true, blockWrite: true })
  assert.equal(app.separator()['aria-valuenow'], 240)
  app.key('ArrowRight')
  assert.equal(app.separator()['aria-valuenow'], 250)
  app.key('End')
  assert.equal(app.separator()['aria-valuenow'], 460)
  app.separator().onDoubleClick()
  assert.equal(app.separator()['aria-valuenow'], 240)
})

test('drag owns width until released, retains capture, clamps and persists on every termination path', () => {
  for (const finish of ['onPointerUp', 'onPointerCancel', 'onLostPointerCapture']) {
    const app = mount()
    const captures = []
    const pointer = (pointerId, clientX, button = 0) => ({
      pointerId, clientX, button, currentTarget: { setPointerCapture: id => captures.push(id) },
    })
    app.separator().onPointerDown(pointer(2, 100, 1))
    assert.equal(captures.length, 0)
    app.separator().onPointerDown(pointer(1, 100))
    assert.deepEqual(captures, [1])
    assert.equal(app.body.style.userSelect, 'none')
    app.separator().onPointerMove(pointer(2, 300))
    assert.equal(app.separator()['aria-valuenow'], 240)
    app.separator().onPointerMove(pointer(1, 150))
    assert.equal(app.separator()['aria-valuenow'], 290)
    for (const key of ['ArrowRight', 'ArrowLeft', 'Home', 'End', 'Enter']) app.key(key)
    app.separator().onDoubleClick()
    assert.equal(app.separator()['aria-valuenow'], 290)
    assert.equal(app.data.has(widthKey), false)
    app.separator().onPointerMove(pointer(1, 999))
    assert.equal(app.separator()['aria-valuenow'], 460)
    app.separator()[finish](pointer(1, 999))
    assert.equal(app.body.style.userSelect, 'text')
    assert.equal(app.data.get(widthKey), '460')
    app.key('ArrowLeft')
    assert.equal(app.separator()['aria-valuenow'], 450)
    app.separator().onDoubleClick()
    assert.equal(app.separator()['aria-valuenow'], 240)
    assert.equal(app.data.get(widthKey), '240')
  }
})
