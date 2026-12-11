import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import {
  DEFAULT_APPEARANCE, applyAppearance, getAppearanceSnapshot, initAppearance,
  loadAppearance, normalizeAppearance, resetAppearance, setAppearance, subscribeAppearance,
} from '../web/src/theme/appearance.ts'

const KEY = 'aw.ui.appearance.v1'
const storedAppearance = {
  v: 1,
  font: { h1: 10, h2: 40, h3: 15.6, body: '19', code: 11, meta: 18 },
  color: { heading: '#ABCDEF', body: 'white', inlineCode: '#abc', link: '#123456' },
}

test('normalizes font sizes and rejects invalid stored colors', () => {
  const result = normalizeAppearance(storedAppearance)
  assert.deepEqual(result.font, { h1: 14, h2: 28, h3: 16, body: 14, code: 11, meta: 18 })
  assert.deepEqual(result.color, { ...DEFAULT_APPEARANCE.color, heading: '#abcdef', link: '#123456' })
  assert.deepEqual(normalizeAppearance({ font: { body: Infinity }, color: null }), DEFAULT_APPEARANCE)
})

test('initializes once, persists changes, syncs storage changes and removes storage on reset', t => {
  const data = new Map([[KEY, JSON.stringify(storedAppearance)]])
  const tokens = new Map()
  const localStorage = {
    getItem: key => data.get(key),
    setItem: (key, value) => data.set(key, value),
    removeItem: key => data.delete(key),
  }
  const window = new EventTarget()
  window.localStorage = localStorage
  t.mock.method(window, 'addEventListener')
  globalThis.window = window
  globalThis.document = { documentElement: { style: { setProperty: tokens.set.bind(tokens) } } }
  t.after(() => {
    delete globalThis.window
    delete globalThis.document
  })
  const listener = t.mock.fn()
  const unsubscribe = subscribeAppearance(listener)
  t.after(unsubscribe)

  initAppearance()
  initAppearance()
  assert.equal(window.addEventListener.mock.callCount(), 1)
  assert.equal(listener.mock.callCount(), 1)
  assert.equal(tokens.get('--aw-fs-h1'), '14px')
  assert.equal(tokens.get('--aw-c-heading'), '#abcdef')
  assert.deepEqual(getAppearanceSnapshot(), loadAppearance())

  const updated = { ...DEFAULT_APPEARANCE, font: { ...DEFAULT_APPEARANCE.font, body: 20 } }
  setAppearance(updated)
  assert.deepEqual(JSON.parse(data.get(KEY)), updated)
  assert.equal(tokens.get('--aw-fs-body'), '20px')
  data.set(KEY, JSON.stringify(storedAppearance))
  window.dispatchEvent(Object.assign(new Event('storage'), { key: KEY, storageArea: localStorage }))
  assert.equal(tokens.get('--aw-fs-body'), '14px')
  assert.equal(tokens.get('--aw-c-heading'), '#abcdef')

  resetAppearance()
  assert.equal(data.has(KEY), false)
  assert.equal(getAppearanceSnapshot(), DEFAULT_APPEARANCE)
  assert.equal(tokens.get('--aw-c-heading'), '#ffffff')
  assert.equal(listener.mock.callCount(), 4)
})

test('head script and runtime apply the same token values before and after mount', t => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8')
  assert.match(html, /<head>[\s\S]*?<script src="\/appearance-boot\.js"><\/script>[\s\S]*?<\/head>/)
  for (const [, attributes, content] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    assert.match(attributes, /\bsrc\s*=/i)
    assert.equal(content.trim(), '')
  }
  const script = readFileSync(new URL('../web/public/appearance-boot.js', import.meta.url), 'utf8')

  const initialTokens = new Map()
  const runtimeTokens = new Map()
  globalThis.document = {
    documentElement: { style: { setProperty: runtimeTokens.set.bind(runtimeTokens) } },
  }
  t.after(() => { delete globalThis.document })
  applyAppearance(DEFAULT_APPEARANCE)
  for (const item of runtimeTokens) initialTokens.set(...item)
  runInNewContext(script, {
    localStorage: { getItem: key => key === KEY ? JSON.stringify(storedAppearance) : null },
    document: { documentElement: { style: { setProperty: initialTokens.set.bind(initialTokens) } } },
  })
  applyAppearance(normalizeAppearance(storedAppearance))
  assert.deepEqual(initialTokens, runtimeTokens)
})
