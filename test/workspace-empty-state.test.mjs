import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createElement } from '../web/node_modules/react/index.js'
import { renderToStaticMarkup } from '../web/node_modules/react-dom/server.node.js'
import { createServer } from '../web/node_modules/vite/dist/node/index.js'

const vite = await createServer({
  configFile: false, root: fileURLToPath(new URL('../web/', import.meta.url)),
  optimizeDeps: { noDiscovery: true },
  resolve: { alias: { '@': fileURLToPath(new URL('../web/src', import.meta.url)) } },
  server: { middlewareMode: true, hmr: false, watch: null, ws: false },
})
after(() => vite.close())
const { WorkspaceEmptyState } = await vite.ssrLoadModule('/src/components/shell/WorkspaceEmptyState.tsx')
const { EmptyState } = await vite.ssrLoadModule('/src/components/ui/empty-state.tsx')
const { Sidebar } = await vite.ssrLoadModule('/src/components/shell/Sidebar.tsx')
const { NewWorkspaceDialog } = await vite.ssrLoadModule('/src/components/panels/NewWorkspaceDialog.tsx')
const { TooltipProvider } = await vite.ssrLoadModule('/src/components/ui/tooltip.tsx')
const render = (component, props) => renderToStaticMarkup(createElement(TooltipProvider, null, createElement(component, props)))
const noop = () => {}
const sidebar = patch => render(Sidebar, {
  accounts: [], projects: [], rooms: [], expanded: [], history: [], query: '', mode: 'rooms',
  workspaceReady: true, picking: false, canCreate: false, hasCachedData: false, loading: false,
  selectProject: noop, toggleProject: noop, collapseAll: noop, newWorkspace: noop,
  choose: noop, newRoom: noop, onDelete: noop, onArchive: noop, setQuery: noop, retry: noop, ...patch,
})
const workspaceButtons = html => html.match(/<button[^>]*aria-label="新建工作区"[^>]*>/g) ?? []

test('空工作区使用可用主操作及精简说明，不再引导禁用建房', () => {
  const html = render(WorkspaceEmptyState, { picking: false, chooseFolder: async () => {} })
  assert.match(html, /暂无工作区/)
  assert.match(html, /选择本机文件夹创建工作区，再新建房间。/)
  assert.match(html, /<button(?![^>]* disabled=)[^>]*>新建工作区<\/button>/)
  assert.doesNotMatch(html, /暂无房间|>新建房间<|邀请成员协作/)
})

test('无工作区使用文件夹加号，无房间保留气泡图标', () => {
  const workspace = render(WorkspaceEmptyState, { picking: false, chooseFolder: async () => {} })
  const rooms = render(EmptyState, { variant: 'no-rooms' })
  assert.match(workspace, /<svg[^>]*class="[^"]*lucide-folder-plus\b/)
  assert.doesNotMatch(workspace, /lucide-messages-square/)
  assert.match(rooms, /<svg[^>]*class="[^"]*lucide-messages-square\b/)
  assert.doesNotMatch(rooms, /lucide-folder-plus/)
})

test('等待分支禁用主操作，并保留同一个选取入口', () => {
  let calls = 0
  const chooseFolder = async () => { calls++ }
  const props = { picking: false, chooseFolder }
  WorkspaceEmptyState(props).props.action.onClick()
  assert.equal(calls, 1)
  const html = render(WorkspaceEmptyState, { ...props, picking: true })
  assert.match(html, /<button[^>]*disabled=""[^>]*>等待系统窗口…<\/button>/)
  assert.doesNotMatch(html, />新建工作区<|>新建房间</)
})

test('侧栏仅保留一个工作区图标入口，等待和未就绪时禁用', () => {
  const ready = sidebar()
  assert.equal(workspaceButtons(ready).length, 1)
  assert.doesNotMatch(workspaceButtons(ready)[0], / disabled=/)
  assert.match(ready, /尚未创建工作区/)
  assert.doesNotMatch(ready, />新建工作区<|上方入口/)
  for (const patch of [{ picking: true }, { workspaceReady: false }]) {
    assert.match(workspaceButtons(sidebar(patch))[0], /disabled=""/)
  }
})

test('侧栏加载和失败仍显示原状态，已有工作区仍保留建房入口', () => {
  assert.match(sidebar({ loading: true }), /aria-label="正在加载"/)
  assert.doesNotMatch(sidebar({ loading: true }), /尚未创建工作区/)
  const failed = sidebar({ error: '读取失败' })
  assert.match(failed, /role="alert".*读取失败.*重试/)
  assert.doesNotMatch(failed, /尚未创建工作区/)
  const project = { id: 'fixture', label: '测试目录', root: 'D:/fixture' }
  const existing = sidebar({ projects: [project], expanded: [project.id] })
  assert.match(existing, /测试目录/)
  assert.match(existing, /<button[^>]*disabled=""[^>]*>新建房间<\/button>/)
  assert.doesNotMatch(existing, /尚未创建工作区/)
})

test('现有工作区弹窗保留路径、重选与等待禁用分支', () => {
  const props = { selection: { cancelled: false, token: 'fixture', path: 'D:/fixture' },
    picking: false, pickerError: '', repick: async () => {}, save: async () => {}, close: noop }
  const ready = render(NewWorkspaceDialog, props)
  assert.match(ready, /<dialog[^>]*aria-label="新建工作区"/)
  assert.match(ready, /value="D:\/fixture"/)
  assert.match(ready, /<button(?![^>]* disabled=)[^>]*>重新选择<\/button>/)
  assert.match(ready, /<button(?![^>]* disabled=)[^>]*type="submit"[^>]*>创建工作区<\/button>/)
  const pending = render(NewWorkspaceDialog, { ...props, picking: true })
  assert.match(pending, /<button[^>]*disabled=""[^>]*>等待系统窗口…<\/button>/)
  assert.match(pending, /<button[^>]*disabled=""[^>]*>取消<\/button>/)
  assert.match(pending, /<button[^>]*type="submit"[^>]*disabled=""/)
  assert.match(render(NewWorkspaceDialog, { ...props, pickerError: '选择失败，请重试' }), /role="alert"[^>]*>选择失败，请重试/)
})
