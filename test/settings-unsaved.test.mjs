import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createElement } from '../web/node_modules/react/index.js'
import { renderToStaticMarkup } from '../web/node_modules/react-dom/server.node.js'
import { createServer } from '../web/node_modules/vite/dist/node/index.js'

// Exercise the component's handlers and state without a DOM or browser dependency.
const vite = await createServer({
  configFile: false, root: fileURLToPath(new URL('../web/', import.meta.url)), optimizeDeps: { noDiscovery: true },
  resolve: { alias: { '@': fileURLToPath(new URL('../web/src', import.meta.url)) } },
  plugins: [{
    name: 'settings-hook-harness',
    enforce: 'pre',
    resolveId(id) { if (id === 'virtual:settings-test-hooks') return '\0settings-test-hooks' },
    load(id) {
      if (id === '\0settings-test-hooks') return `
        export const useState = initial => globalThis.__settingsHooks.state(initial);
        export const useRef = initial => globalThis.__settingsHooks.ref(initial);
        export const useMemo = fn => fn();
        export const useEffect = (fn, deps) => globalThis.__settingsHooks.effect(fn, deps);
      `
    },
    transform(code, id) {
      if (id.endsWith('/panels/SettingsDialog.tsx')) return code.replace("from 'react'", "from 'virtual:settings-test-hooks'")
    },
  }],
  server: { middlewareMode: true, hmr: false, watch: null, ws: false },
})
after(() => { delete globalThis.__settingsHooks; return vite.close() })
const { SettingsDialog } = await vite.ssrLoadModule('/src/components/panels/SettingsDialog.tsx')
const { UnsavedSettingsDialog } = await vite.ssrLoadModule('/src/components/panels/UnsavedSettingsDialog.tsx')
const { settingsDraftKey } = await vite.ssrLoadModule('/src/components/panels/settings-draft.ts')
const settings = {
  schema: 1, defaultMemberIds: ['a', 'b'], defaultChair: 'a', dailyBudget: 60,
  memberOverrides: { a: { model: 'old', effort: '' } }, memberProfiles: { a: { name: '原名' } },
}
const members = ['a', 'b'].map(id => ({ id, label: id, supportedModels: [], configState: 'configured' }))
function elements(node) {
  if (!node || typeof node !== 'object') return []
  if (Array.isArray(node)) return node.flatMap(elements)
  return [node, ...elements(node.props?.children)]
}
function harness(save = async () => {}) {
  const slots = []
  const effects = [], scheduled = []
  let cursor = 0, tree, closes = 0
  const hooks = {
    state(initial) {
      const index = cursor++
      if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial
      return [slots[index], value => { slots[index] = typeof value === 'function' ? value(slots[index]) : value }]
    },
    ref(initial) { return hooks.state(() => ({ current: initial }))[0] },
    effect(fn, deps) {
      const index = cursor++
      if (!effects[index] || deps.some((value, i) => value !== effects[index].deps[i])) {
        scheduled.push(() => { effects[index]?.cleanup?.(); effects[index] = { deps, cleanup: fn() } })
      }
    },
  }
  const props = { settings, members, rooms: [], token: '', refresh: async () => {}, save, close: () => closes++ }
  const render = () => {
    globalThis.__settingsHooks = hooks
    cursor = 0
    tree = SettingsDialog(props)
    scheduled.splice(0).forEach(fn => fn())
    return tree
  }
  const find = predicate => elements(tree).find(predicate)
  const button = text => find(node => node.props?.children === text)
  const budget = value => {
    find(node => node.props?.type === 'number').props.onChange({ target: { value } })
    render()
  }
  const exit = () => find(node => node.type === UnsavedSettingsDialog)
  const dismiss = () => find(node => node.props?.label === '工作台设置').props.onDismiss()
  const submit = () => find(node => node.props?.id === 'workbench-settings-form').props.onSubmit({ preventDefault() {} })
  render()
  const unmount = () => effects.forEach(effect => effect?.cleanup?.())
  const replayEffects = () => { unmount(); effects.length = 0; render() }
  return { render, find, button, budget, exit, dismiss, submit, props, unmount, replayEffects, get closes() { return closes } }
}
const settle = () => new Promise(resolve => setImmediate(resolve))

test('Esc、叉号、关闭统一保护，取消保留草稿；无修改或改回原值直接关闭', () => {
  for (const trigger of [h => h.dismiss(), h => h.find(n => n.props?.['aria-label'] === '关闭设置').props.onClick(), h => h.button('关闭').props.onClick()]) {
    const h = harness()
    h.budget('90')
    assert.ok(h.find(n => n.props?.children === '有未保存的修改'))
    trigger(h); h.render()
    assert.ok(h.exit()); assert.equal(h.closes, 0)
    h.exit().props.cancel(); h.render()
    assert.equal(h.exit(), undefined)
    assert.equal(h.find(n => n.props?.type === 'number').props.value, '90')
    h.budget('60'); trigger(h)
    assert.equal(h.closes, 1)
  }
  const clean = harness(); clean.dismiss(); assert.equal(clean.closes, 1)
})

test('放弃不请求；重开读取原值；即时项不制造草稿；页签切换保留草稿', () => {
  let writes = 0
  const h = harness(async () => { writes++ })
  h.props.settings = { ...settings, showUnconfiguredMembers: true }
  h.render(); h.dismiss(); assert.equal(h.closes, 1)
  h.budget('90')
  const tabs = () => h.find(n => n.props?.label === '设置页签')
  tabs().props.onChange('personalization'); h.render()
  assert.ok(h.find(n => n.props?.children === '有未保存的修改'))
  tabs().props.onChange('workbench'); h.render()
  assert.equal(h.find(n => n.props?.type === 'number').props.value, '90')
  h.dismiss(); h.render(); h.exit().props.discard()
  assert.equal(writes, 0)
  assert.equal(harness().find(n => n.props?.type === 'number').props.value, '60')
})

test('保存并关闭复用保存动作；同步锁阻止重复请求、Esc、放弃与误关', async () => {
  let resolve, writes = []
  const h = harness(value => { writes.push(value); return new Promise(done => { resolve = done }) })
  h.budget('90'); h.dismiss(); h.render()
  const confirmation = h.exit().props
  confirmation.save(); confirmation.save(); confirmation.cancel(); confirmation.discard(); h.dismiss()
  h.render()
  assert.equal(writes.length, 1); assert.equal(writes[0].dailyBudget, 90)
  assert.equal(h.closes, 0); assert.equal(h.exit().props.pending, true)
  resolve(); await settle(); h.render()
  assert.equal(h.closes, 1)
})

test('无效值跨页签仍不写；失败保留输入与可见错误，允许重试', async () => {
  let writes = 0
  const h = harness(async () => { if (++writes === 1) throw Error('保存失败，请重试') })
  for (const value of ['', '-1', '1.5', '9007199254740992']) {
    h.budget(value)
    h.find(n => n.props?.label === '设置页签').props.onChange('personalization'); h.render()
    h.dismiss(); h.render(); h.exit().props.save(); h.render()
    assert.match(h.exit().props.error, /正整数/); assert.equal(writes, 0)
    h.exit().props.cancel(); h.render()
    h.find(n => n.props?.label === '设置页签').props.onChange('workbench'); h.render()
  }
  h.budget('90'); h.dismiss(); h.render(); h.exit().props.save(); await settle(); h.render()
  assert.match(h.exit().props.error, /保存失败/); assert.equal(h.closes, 0)
  assert.equal(h.find(n => n.props?.type === 'number').props.value, '90')
  h.exit().props.save(); await settle(); assert.equal(writes, 2); assert.equal(h.closes, 1)
})

test('原保存设置留在当前页，成功立即消除草稿且支持后续再次编辑', async () => {
  const h = harness()
  h.budget('90'); h.submit(); await settle(); h.render()
  assert.equal(h.closes, 0)
  assert.ok(h.find(n => n.props?.children === '设置已保存'))
  assert.equal(h.find(n => n.props?.children === '有未保存的修改'), undefined)
  h.dismiss(); assert.equal(h.closes, 1)
  h.budget('100'); h.dismiss(); h.render(); assert.ok(h.exit())
})

test('模型和显示名改回原值不算草稿；规范化与原保存 payload 相符', () => {
  const draft = { roster: { memberIds: ['a', 'b'], chair: 'a' }, switches: { autoStart: false, onlyChairReads: false },
    dailyBudget: '060', overrides: { a: { model: 'old', effort: '' }, b: { model: '', effort: '' } },
    profiles: { a: { name: ' 原名 ' }, b: { avatar: null, name: '' } } }
  assert.equal(settingsDraftKey(settings, draft), settingsDraftKey(settings))
  draft.overrides.a.model = 'new'
  assert.notEqual(settingsDraftKey(settings, draft), settingsDraftKey(settings))
  draft.overrides.a.model = 'old'; draft.profiles.a.name = '新名'
  assert.notEqual(settingsDraftKey(settings, draft), settingsDraftKey(settings))
})

test('确认框复用 400px 原语，安全焦点优先，反馈可见，等待中只取消本层', () => {
  let cancels = 0
  const props = { pending: false, error: '保存失败', cancel: () => cancels++, discard() {}, save() {} }
  const node = UnsavedSettingsDialog(props)
  assert.equal(node.props.size, 'sm')
  node.props.onDismiss(); assert.equal(cancels, 1)
  UnsavedSettingsDialog({ ...props, pending: true }).props.onDismiss(); assert.equal(cancels, 1)
  const html = renderToStaticMarkup(createElement(UnsavedSettingsDialog, props))
  assert.match(html, /w-\(--size-dialog-sm\)/)
  assert.match(html, /max-w-\[calc\(100%_-_32px\)\]/)
  assert.match(html, /autofocus=""[^>]*>继续编辑/)
  assert.match(html, /role="alert">保存失败/)
  assert.equal((renderToStaticMarkup(createElement(UnsavedSettingsDialog, { ...props, pending: true })).match(/disabled=""/g) ?? []).length, 3)
})

test('渠道子层开启时父层 Esc 不退出、不额外打开未保存确认', () => {
  const h = harness()
  h.budget('90'); h.button('+ 添加').props.onClick(); h.render(); h.dismiss(); h.render()
  assert.equal(h.exit(), undefined); assert.equal(h.closes, 0)
  const child = h.find(n => n.props?.close && n.props?.members)
  child.props.close(); h.render(); h.dismiss(); h.render(); assert.ok(h.exit())
})

test('双层放弃或保存成功卸载后，焦点恢复实际入口，晚于子层焦点清理', async t => {
  const oldDocument = globalThis.document, oldElement = globalThis.HTMLElement
  class FocusTarget {
    isConnected = true
    focus(options) { globalThis.document.activeElement = this; this.options = options }
  }
  globalThis.HTMLElement = FocusTarget
  globalThis.document = { activeElement: null }
  t.after(() => {
    if (oldDocument === undefined) delete globalThis.document
    else globalThis.document = oldDocument
    if (oldElement === undefined) delete globalThis.HTMLElement
    else globalThis.HTMLElement = oldElement
  })
  for (const action of ['discard', 'save']) {
    // An arbitrary element, with no selector, label or button-name assumptions.
    const opener = new FocusTarget(), field = new FocusTarget(), child = new FocusTarget()
    opener.focus()
    const h = harness()
    field.focus(); h.replayEffects(); await settle()
    assert.equal(document.activeElement, field, 'StrictMode effect replay must not steal focus')
    h.budget('90'); h.dismiss(); h.render(); child.focus()
    h.exit().props.cancel(); h.render(); field.focus(); await settle()
    assert.equal(document.activeElement, field, 'continue editing keeps the settings-layer focus')
    h.dismiss(); h.render(); child.focus()
    h.exit().props[action](); await settle()
    assert.equal(h.closes, 1)
    h.unmount()
    // Reproduce the nested Dialog cleanup restoring its former settings input last.
    field.focus(); field.isConnected = false
    await settle()
    assert.equal(document.activeElement, opener)
    assert.deepEqual(opener.options, { preventScroll: true })
  }
  const removedOpener = new FocusTarget(), other = new FocusTarget()
  removedOpener.focus(); const h = harness(); removedOpener.isConnected = false
  other.focus(); h.unmount(); await settle()
  assert.equal(document.activeElement, other, 'a removed opener must not receive focus')
})

test('失败反馈只在最上层可见；返回编辑可重试，底栏按钮始终成组', async () => {
  let writes = 0
  const h = harness(async () => { if (++writes === 1) throw Error('写入失败，请重试') })
  h.budget('90'); h.dismiss(); h.render(); h.exit().props.save(); await settle(); h.render()
  assert.equal(h.find(n => n.props?.role === 'alert'), undefined)
  assert.equal(h.find(n => n.props?.children === '有未保存的修改'), undefined)
  assert.ok(elements(UnsavedSettingsDialog(h.exit().props)).find(n => n.props?.role === 'alert'))
  h.exit().props.cancel(); h.render()
  assert.equal(h.find(n => n.props?.role === 'alert').props.children, '写入失败，请重试')
  assert.equal(h.find(n => n.props?.children === '有未保存的修改'), undefined)
  const group = h.find(n => n.type === 'div' && n.props.className === 'ml-auto flex shrink-0 items-center gap-2')
  assert.ok(group)
  assert.deepEqual(group.props.children.map(n => n.props.children), ['关闭', '保存设置'])
  assert.match(h.find(n => n.props?.role === 'alert').props.className, /min-w-0.*break-words/)
  h.submit(); await settle(); h.render()
  assert.equal(writes, 2); assert.ok(h.find(n => n.props?.children === '设置已保存'))
})
