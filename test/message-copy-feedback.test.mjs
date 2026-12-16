import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { fileURLToPath } from 'node:url'
import { renderToStaticMarkup } from '../web/node_modules/react-dom/server.node.js'
import { createServer } from '../web/node_modules/vite/dist/node/index.js'

// Same lightweight hook harness as appearance-color: actual component handlers,
// stubbed clipboard and timers, no DOM service or browser driver.
const vite = await createServer({
  configFile: false, root: fileURLToPath(new URL('../web/', import.meta.url)),
  optimizeDeps: { noDiscovery: true },
  resolve: { alias: { '@': fileURLToPath(new URL('../web/src', import.meta.url)) } },
  plugins: [{
    name: 'copy-feedback-hooks', enforce: 'pre',
    resolveId(id) { if (id.startsWith('virtual:copy-')) return `\0${id}` },
    load(id) {
      if (id === '\0virtual:copy-hooks') return `
        export { Fragment } from 'react';
        export const useState = value => globalThis.__copyHooks.state(value);
        export const useRef = value => globalThis.__copyHooks.ref(value);
        export const useLayoutEffect = (fn, deps) => globalThis.__copyHooks.effect(fn, deps);
        export const useMemo = fn => fn();
        export const useCallback = fn => fn;
      `
      if (id === '\0virtual:copy-portal') return 'export const createPortal = node => node;'
    },
    transform(code, id) {
      if (/\/(MessageList|CopyFeedback|MessageContextMenu)\.tsx$/.test(id)) {
        return code.replace("from 'react'", "from 'virtual:copy-hooks'")
          .replace("from 'react-dom'", "from 'virtual:copy-portal'")
      }
    },
  }],
  server: { middlewareMode: true, hmr: false, watch: null, ws: false },
})
after(() => { delete globalThis.__copyHooks; return vite.close() })
const { RoomMessages } = await vite.ssrLoadModule('/src/components/room/MessageList.tsx')

function elements(node) {
  if (!node || typeof node !== 'object') return []
  if (Array.isArray(node)) return node.flatMap(elements)
  return [node, ...elements(node.props?.children)]
}

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function harness(t) {
  const writes = [], focus = [], quotes = [], timers = new Map(), slots = new Map()
  let current, cursor, tree, nextTimer = 0, stateWrites = 0
  const clipboard = { writeText(text) {
    const pending = deferred()
    writes.push({ text, ...pending })
    return pending.promise
  } }
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard } })
  const documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { body: {} } })
  t.after(() => {
    if (navigatorDescriptor) Object.defineProperty(globalThis, 'navigator', navigatorDescriptor)
    else delete globalThis.navigator
    if (documentDescriptor) Object.defineProperty(globalThis, 'document', documentDescriptor)
    else delete globalThis.document
  })
  t.mock.method(globalThis, 'setTimeout', (fn, delay) => {
    const id = ++nextTimer
    timers.set(id, { fn, delay })
    return id
  })
  t.mock.method(globalThis, 'clearTimeout', id => timers.delete(id))
  t.mock.method(globalThis, 'ResizeObserver', class { observe() {} disconnect() {} })

  const slot = initial => {
    const index = cursor++
    if (!(index in current)) current[index] = initial()
    return [current, index]
  }
  globalThis.__copyHooks = {
    state(initial) {
      const [state, index] = slot(() => initial)
      return [state[index], value => {
        stateWrites++
        state[index] = typeof value === 'function' ? value(state[index]) : value
      }]
    },
    ref(initial) { const [state, index] = slot(() => ({ current: initial })); return state[index] },
    effect(fn, deps) {
      const [state, index] = slot(() => ({}))
      const old = state[index]
      if (!old.deps || deps.some((dep, i) => dep !== old.deps[i])) {
        old.cleanup?.()
        state[index] = { deps, cleanup: fn() }
      }
    },
  }
  const invoke = (key, fn) => {
    if (!slots.has(key)) slots.set(key, [])
    current = slots.get(key); cursor = 0
    return fn()
  }
  const message = { id: 'm1', role: 'member', text: '全文\n保留换行', memberId: 'worker' }
  const render = () => {
    const list = invoke('room', () => RoomMessages({
      messages: [message], members: [], allMembers: [], onQuote: (...args) => quotes.push(args),
    }))
    tree = invoke('list', () => list.type(list.props))
  }
  const find = predicate => elements(tree).find(predicate)
  const status = () => {
    const node = find(n => n.type?.name === 'CopyFeedback')
    return node.type(node.props)
  }
  const open = () => {
    find(n => n.type?.name === 'MessageRow').props.onOpenMenu({
      target: message, row: { focus: options => focus.push(options) },
      x: 5, y: 5, selectedText: '选中\n内容', selectionInMessage: true,
    })
    render()
  }
  const click = label => {
    open()
    const menu = find(n => n.type?.name === 'MessageContextMenu')
    const node = invoke('menu', () => menu.type(menu.props))
    elements(node).find(n => n.props?.children === label).props.onClick()
    render()
    assert.equal(find(n => n.type?.name === 'MessageContextMenu'), undefined)
  }
  const unmount = () => {
    for (const state of slots.values()) for (const value of state) value?.cleanup?.()
    slots.clear()
  }
  t.after(unmount)
  render()
  return {
    writes, focus, quotes, timers, click, render, status, unmount,
    html: () => renderToStaticMarkup(status()),
    flush: async () => { await Promise.resolve(); await Promise.resolve(); render() },
    stateWrites: () => stateWrites,
    tree: () => tree,
  }
}

// Node has no ResizeObserver. This stub only supports MessageList's existing effect.
globalThis.ResizeObserver = class { observe() {} disconnect() {} }
after(() => { delete globalThis.ResizeObserver })

test('菜单全文/选中复制成功或失败均可见，单一播报，2 秒消退并可重试', async t => {
  const h = harness(t)
  assert.equal(h.html().includes('已复制'), false)
  for (const [label, text, ok] of [
    ['复制全文', '全文\n保留换行', true],
    ['复制选中内容', '选中\n内容', false],
    ['复制选中内容', '选中\n内容', true],
  ]) {
    h.click(label)
    assert.equal(h.writes.at(-1).text, text)
    assert.equal(h.timers.size, 0)
    if (ok) h.writes.at(-1).resolve()
    else h.writes.at(-1).reject(new Error('clipboard denied'))
    await h.flush()
    const html = h.html()
    assert.match(html, new RegExp(ok ? '已复制' : '复制失败'))
    assert.match(html, new RegExp(ok ? 'text-ok' : 'text-danger'))
    assert.equal((html.match(/role="status"/g) ?? []).length, 1)
    assert.doesNotMatch(html, /sr-only|role="alert"|tabindex|<button/)
    assert.match(html, /pointer-events-none absolute inset-x-0 bottom-12/)
    assert.equal(h.timers.size, 1)
    const [id, timer] = [...h.timers][0]
    assert.equal(timer.delay, 2000)
    h.timers.delete(id); timer.fn(); h.render()
    assert.doesNotMatch(h.html(), /已复制|复制失败/)
  }
  assert.deepEqual(h.focus, Array(3).fill({ preventScroll: true }))
  h.click('引用选中内容')
  assert.equal(h.quotes[0][1], '选中\n内容')
  assert.equal(h.writes.length, 3)
})

test('反馈远离首行日期，使用实底和留白，短消息与长列表均不占布局或操作', async t => {
  const h = harness(t)
  h.click('复制全文'); h.writes[0].resolve(); await h.flush()
  const timeline = elements(h.tree()).find(n => n.props?.className === 'timeline')
  for (const scrollTop of [4600, 100]) {
    timeline.props.onScroll({ currentTarget: { scrollHeight: 5000, clientHeight: 400, scrollTop } })
    h.render()
    const html = h.html()
    assert.match(html, /已复制/)
    assert.match(html, /pointer-events-none absolute inset-x-0 bottom-12 z-10/)
    assert.doesNotMatch(html, /top-2|bg-hover|sr-only|tabindex/)
    assert.match(html, /whitespace-nowrap border border-line bg-raised px-2 py-1/)
    assert.equal(elements(timeline).some(n => n.type?.name === 'CopyFeedback'), false)
    assert.equal(elements(h.tree()).some(n => n.props?.className === 'latest-button'), scrollTop === 100)
  }
})

test('迟到成功/失败与旧计时器不能覆盖或清掉最新结果，重复成功重启寿命', async t => {
  const h = harness(t)
  h.click('复制全文')
  h.writes[0].resolve(); await h.flush()
  const staleTimer = [...h.timers.values()][0].fn
  const firstId = h.status().props.children.key
  h.click('复制全文')
  assert.doesNotMatch(h.html(), /已复制|复制失败/)
  h.writes[1].resolve(); await h.flush()
  assert.notEqual(h.status().props.children.key, firstId)
  staleTimer(); h.render()
  assert.match(h.html(), /已复制/)
  for (const oldOk of [true, false]) {
    h.click('复制全文')
    const old = h.writes.at(-1)
    h.click('复制选中内容')
    if (oldOk) h.writes.at(-1).reject(new Error('latest failed'))
    else h.writes.at(-1).resolve()
    await h.flush()
    if (oldOk) old.resolve()
    else old.reject(new Error('old failed'))
    await h.flush()
    assert.match(h.html(), oldOk ? /复制失败/ : /已复制/)
    assert.doesNotMatch(h.html(), oldOk ? /已复制/ : /复制失败/)
    assert.equal(h.timers.size, 1)
  }
})

test('切房/卸载使在途结果和旧计时器失效，最新按钮与提示分处独立层', async t => {
  const h = harness(t)
  h.click('复制全文'); h.writes[0].resolve(); await h.flush()
  const oldTimer = [...h.timers.values()][0].fn
  h.unmount()
  assert.equal(h.timers.size, 0)
  h.render()
  h.click('复制全文')
  const pending = h.writes.at(-1)
  h.unmount()
  const count = h.stateWrites()
  pending.resolve(); await Promise.resolve(); await Promise.resolve()
  oldTimer()
  assert.equal(h.stateWrites(), count)
  assert.equal(h.timers.size, 0)
  h.render()
  const timeline = elements(h.tree()).find(n => n.props?.className === 'timeline')
  timeline.props.onScroll({ currentTarget: { scrollHeight: 5000, clientHeight: 400, scrollTop: 100 } })
  h.render()
  assert.ok(elements(h.tree()).some(n => n.props?.className === 'latest-button'))
  assert.ok(h.status())
  assert.equal(elements(timeline).some(n => n.type?.name === 'CopyFeedback'), false)
  assert.doesNotMatch(h.html(), /已复制|复制失败/)
})
