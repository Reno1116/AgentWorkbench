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
const { CollapsibleCard, writeCardOpen } = await vite.ssrLoadModule('/src/components/ui/collapsible-card.tsx')

function render(props = {}) {
  return renderToStaticMarkup(createElement(CollapsibleCard, {
    title: 'Title', summary: 'Summary', ...props,
  }, 'Body'))
}

function checkRegion(html) {
  const trigger = html.match(/<button[^>]* id="([^"]+)"/)[1]
  const panel = html.match(/aria-controls="([^"]+)"/)[1]
  assert.ok(html.includes(`id="${panel}" role="region" aria-labelledby="${trigger}"`))
}

test('expanded by default with a labelled region and independent action', () => {
  const html = render({ action: createElement('button', { type: 'button' }, 'Action') })
  checkRegion(html)
  assert.match(html, /aria-expanded="true"/)
  assert.match(html, /aria-hidden="true"/)
  assert.match(html, /Title.*<\/button>.*<button[^>]*>Action<\/button>.*Body/)
  assert.doesNotMatch(html, /Summary| hidden=/)
})

test('collapsed summary replaces children without dangling controls', () => {
  const html = render({ defaultOpen: false })
  assert.match(html, /aria-expanded="false".*Summary/)
  assert.doesNotMatch(html, /aria-controls|role="region"|Body/)
})

test('keepMounted hides a connected region and controlled open wins over defaults', () => {
  const html = render({ id: 'example', open: false, keepMounted: true })
  checkRegion(html)
  assert.match(html, /aria-expanded="false".*Summary.*hidden="".*Body/)
  assert.match(html, /id="example-panel"/)
  assert.match(render({ defaultOpen: false, open: true }), /aria-expanded="true"/)
})

function storage(t, value) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous)
    else delete globalThis.localStorage
  })
  if (value) Object.defineProperty(globalThis, 'localStorage', { configurable: true, value })
  else delete globalThis.localStorage
}

test('preferences round-trip independently and never override controlled state', t => {
  const data = new Map()
  storage(t, { getItem: key => data.get(key) ?? null, setItem: (key, raw) => data.set(key, raw) })
  writeCardOpen('members', false)
  writeCardOpen('flow', true)
  assert.equal(data.get('wb.card.members'), 'false')
  assert.equal(data.get('wb.card.flow'), 'true')
  assert.doesNotMatch(render({ storageKey: 'members' }), /Body/)
  assert.match(render({ storageKey: 'flow', defaultOpen: false }), /Body/)
  assert.match(render({ storageKey: 'members', open: true }), /Body/)
})

test('missing, malformed and non-boolean values respect both defaults', t => {
  let raw
  storage(t, { getItem: () => raw })
  for (raw of [null, '{', '"false"', '1', 'null', '[]', '{}']) {
    assert.match(render({ storageKey: 'status' }), /Body/)
    assert.doesNotMatch(render({ storageKey: 'status', defaultOpen: false }), /Body/)
  }
})

for (const kind of ['absent', 'blocked']) {
  test(`storage is ${kind}: rendering and writing remain safe`, t => {
    const fail = () => { throw new Error('disabled') }
    storage(t, kind === 'blocked' ? { getItem: fail, setItem: fail } : undefined)
    assert.match(render({ storageKey: 'flow' }), /Body/)
    assert.doesNotMatch(render({ storageKey: 'flow', defaultOpen: false }), /Body/)
    assert.doesNotThrow(() => writeCardOpen('flow', false))
  })
}
