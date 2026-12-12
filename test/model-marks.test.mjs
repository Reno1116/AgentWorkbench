import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'

// Resolve this module's SVG imports to local URLs as Vite would do. No browser or service is needed.
const svg = registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith('.svg')) return nextLoad(url, context)
    return { format: 'module', source: 'export default import.meta.url', shortCircuit: true }
  },
})
const { defaultAvatar } = await import('../web/src/lib/avatars.ts').finally(() => svg.deregister())

test('built-in identities keep a transparent brand mark even if only their ID is available', () => {
  for (const [name, ids] of Object.entries({
    claude: ['claude-me', 'claude-gala'], codex: ['codex-me', 'codex-gala'],
    deepseek: ['deepseek'], gemini: ['gemini'], glm: ['glm'], gala: ['gala'], galax: ['galax'],
  })) {
    const url = new URL('../web/src/assets/' + name + '.svg', import.meta.url)
    for (const id of ids) assert.equal(defaultAvatar({ id }), url.href)
    const source = readFileSync(url, 'utf8')
    assert.doesNotMatch(source, /<rect\b|<image\b|background\s*:/i, name + ' should not have an avatar tile')
    assert.match(source, /<path\b/)
  }
})

test('Gala gateway and the Galax studio keep distinct marks in member lists and history', () => {
  const gateway = defaultAvatar({ id: 'gala' })
  const studio = defaultAvatar({ id: 'galax' })
  assert.notEqual(gateway, studio)
  assert.equal(defaultAvatar({ vendor: 'gateway' }), gateway)
  assert.equal(defaultAvatar({ vendor: 'galax' }), studio)
  assert.equal(defaultAvatar({ id: 'galax', vendor: 'gateway' }), studio)
  for (const id of ['claude-gala', 'codex-gala']) {
    assert.notEqual(defaultAvatar({ id, vendor: 'gateway' }), gateway)
  }
})

test('provider aliases resolve consistently and unknown members keep the generic fallback', () => {
  for (const [vendor, id] of [['openai', 'codex-me'], ['anthropic', 'claude-me'], ['zhipu', 'glm']]) {
    const expected = defaultAvatar({ id })
    assert.ok(expected)
    for (const accountKind of ['company', 'personal', 'third-party']) {
      assert.equal(defaultAvatar({ id: 'new-account', vendor, accountKind }), expected)
    }
  }
  assert.equal(defaultAvatar({ id: 'claude-me', vendor: 'codex' }), defaultAvatar({ id: 'claude-gala' }))
  assert.equal(defaultAvatar({ id: 'unknown', vendor: 'custom', accountKind: 'company' }), undefined)
  assert.equal(defaultAvatar({}), undefined)
})

test('the documented interface values follow the production theme', () => {
  const css = readFileSync(new URL('../web/src/styles/tokens.css', import.meta.url), 'utf8')
  const guide = readFileSync(new URL('../design/DESIGN-WORKBENCH.md', import.meta.url), 'utf8')
  const swatches = [...css.matchAll(/--color-([\w-]+):\s*(#[a-f\d]+);/gi)]
  assert.ok(swatches.length)
  for (const [, name, value] of swatches) {
    const line = guide.split('\n').find(row => row.includes('`--color-' + name + '`') && row.includes('`' + value + '`'))
    assert.ok(line, 'Missing documented value for ' + name + ' ' + value)
  }
})
