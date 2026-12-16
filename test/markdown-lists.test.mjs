import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { marked } from '../web/node_modules/marked/lib/marked.esm.js'

const css = readFileSync(new URL('../web/src/styles/app.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')

function declarations(selector) {
  const rule = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .find(([, value]) => value.trim() === selector)
  assert.ok(rule, `Missing scoped list rule: ${selector}`)
  return Object.fromEntries(rule[2].trim().split(';').filter(Boolean).map(value => value.trim().split(/:\s*/)))
}

test('message lists restore native markers with scalable hanging gutters and inherited appearance', () => {
  assert.deepEqual(declarations('.message-body .markdown :is(ul, ol)'), {
    'list-style-position': 'outside',
  })
  assert.deepEqual(declarations('.message-body .markdown ol'), {
    'list-style-type': 'decimal', 'padding-inline-start': '1.25em',
  })
  assert.deepEqual(declarations('.message-body .markdown ol:is([start]:not([start="1"]), :has(> li:nth-child(10)))'), {
    'padding-inline-start': '2.5em',
  })
  assert.deepEqual(declarations('.message-body .markdown ul'), {
    'list-style-type': 'disc', 'padding-inline-start': '1.25em',
  })
  assert.doesNotMatch(css, /\.markdown[^{}]*::(?:before|marker)\s*\{[^}]*content\s*:/)
  assert.deepEqual(declarations('.markdown > *'), { 'margin-block': '0 8px' })
})

test('Markdown keeps non-default starts and three nested levels as semantic lists', () => {
  const sentence = '长句换行时正文继续对齐并保留标记空间'.repeat(12)
  for (const start of [3, 99, 100]) {
    const indent = ' '.repeat(String(start).length + 2)
    const html = marked.parse(`${start}. ${sentence}\n${indent}- 子项\n${indent}  100. 三级步骤\n${indent}  101. 后续步骤\n${start + 1}. 下一步`)
    assert.match(html, new RegExp(`^<ol start="${start}">`))
    assert.match(html, /<ul>\s*<li>子项\s*<ol start="100">/)
    assert.equal((html.match(/<li>/g) ?? []).length, 5)
    assert.match(html, /<\/ol>\s*<\/li>\s*<\/ul>\s*<\/li>\s*<li>下一步/)
  }
})

test('compact nested lists and lists reaching 100 keep their native numbering inputs', () => {
  const nested = marked.parse('1. 第一层\n   1. 第二层\n      1. 第三层长句换行后仍需对齐')
  assert.equal((nested.match(/<ol>/g) ?? []).length, 3)
  assert.doesNotMatch(nested, /start=/)
  for (const count of [9, 10, 100]) {
    const text = Array.from({ length: count }, (_, i) => `${i + 1}. 步骤`).join('\n')
    const [list] = marked.lexer(text)
    assert.equal(list.start, 1)
    assert.equal(list.items.length, count)
  }
})
