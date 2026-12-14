import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createElement } from '../web/node_modules/react/index.js'
import { renderToStaticMarkup } from '../web/node_modules/react-dom/server.node.js'
import { createServer } from '../web/node_modules/vite/dist/node/index.js'

const vite = await createServer({
  configFile: false, root: fileURLToPath(new URL('../web/', import.meta.url)), optimizeDeps: { noDiscovery: true },
  resolve: { alias: { '@': fileURLToPath(new URL('../web/src', import.meta.url)) } },
  server: { middlewareMode: true, hmr: false, watch: null, ws: false },
})
after(() => vite.close())
const { subscribeDesktopUpdate, requestUpdate } = await vite.ssrLoadModule('/src/lib/desktop-update.ts')
const { DesktopUpdateSettings } = await vite.ssrLoadModule('/src/components/panels/DesktopUpdateSettings.tsx')
const { Toolbar } = await vite.ssrLoadModule('/src/components/shell/Toolbar.tsx')
const { TooltipProvider } = await vite.ssrLoadModule('/src/components/ui/tooltip.tsx')
const panel = props => renderToStaticMarkup(createElement(DesktopUpdateSettings, props))
const toolbar = () => renderToStaticMarkup(createElement(TooltipProvider, null, createElement(Toolbar, { connection: 'online' })))

test('桌面更新由宿主快照驱动，普通浏览器和无响应的旧版不显示更新入口', t => {
  assert.equal(panel(), '')
  const webview = new EventTarget()
  const sent = []
  webview.postMessage = message => sent.push(message.type)
  globalThis.chrome = { webview }
  const unsubscribe = subscribeDesktopUpdate(() => {})
  const unsubscribeOther = subscribeDesktopUpdate(() => {})
  t.after(() => { unsubscribe(); unsubscribeOther(); delete globalThis.chrome })
  assert.deepEqual(sent, ['update:status'])
  const push = patch => webview.dispatchEvent(new MessageEvent('message', { data: {
    type: 'update:status', state: 'behind', branch: 'feature', upstream: 'origin/feature',
    ahead: 0, behind: 3, canApply: true, dirty: false, checkedAt: '2026-12-14T10:12:00+08:00', ...patch,
  } }))
  push({ type: 'other' })
  push({ behind: null })
  assert.equal(panel(), '')
  assert.doesNotMatch(toolbar(), /有可用更新/)
  push({})
  assert.match(toolbar(), /有可用更新/)
  assert.match(panel(), /origin\/feature.*落后 3 个提交.*上次检查/)
  assert.match(panel({ unsaved: true }), /请先保存设置.*disabled=""[^>]*>立即更新/)
  assert.doesNotMatch(panel(), /disabled=""/)
  requestUpdate('check')
  requestUpdate('check')
  requestUpdate('apply')
  assert.deepEqual(sent, ['update:status', 'update:check'])
  assert.match(panel(), /正在检查更新/)
  push({ state: 'dirty', canApply: false, dirty: true, reason: '保留现场' })
  requestUpdate('apply')
  assert.match(panel(), /保留现场.*disabled=""[^>]*>立即更新/)
  assert.equal(sent.length, 2)
  push({ state: 'failed', behind: 0 })
  assert.match(panel(), /重试更新/)
  requestUpdate('apply')
  requestUpdate('apply')
  assert.deepEqual(sent, ['update:status', 'update:check', 'update:apply'])
  assert.match(panel(), /正在更新/)
  push({ state: 'current', behind: 0, canApply: false })
  assert.doesNotMatch(toolbar(), /有可用更新/)
  assert.match(panel(), /已是最新版本/)
  webview.postMessage = () => { throw Error('offline') }
  requestUpdate('check')
  assert.match(panel(), /未能发送请求/)
})
