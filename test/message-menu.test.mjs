import test from 'node:test'
import assert from 'node:assert/strict'
import { clampToViewport, normalizeSnippet } from '../web/src/lib/message-menu.ts'

test('clampToViewport preserves a position with enough space', () => {
  assert.deepEqual(clampToViewport(50, 40, 80, 60, 300, 200, 8), { x: 50, y: 40 })
})

test('clampToViewport handles overflow at all four corners', () => {
  assert.deepEqual(clampToViewport(-5, -5, 80, 60, 300, 200, 8), { x: 8, y: 8 })
  assert.deepEqual(clampToViewport(295, -5, 80, 60, 300, 200, 8), { x: 212, y: 8 })
  assert.deepEqual(clampToViewport(-5, 190, 80, 60, 300, 200, 8), { x: 8, y: 130 })
  assert.deepEqual(clampToViewport(295, 195, 80, 60, 300, 200, 8), { x: 212, y: 132 })
})

test('clampToViewport handles a viewport smaller than the menu', () => {
  assert.deepEqual(clampToViewport(20, 30, 80, 60, 50, 40, 8), { x: 0, y: 0 })
  assert.deepEqual(clampToViewport(20, 30, 80, 60, 84, 64, 8), { x: 2, y: 2 })
})

test('normalizeSnippet trims and folds whitespace', () => {
  assert.equal(normalizeSnippet('  第一行\n\t第二行   第三行  '), '第一行 第二行 第三行')
  assert.equal(normalizeSnippet(' \r\n\t '), '')
  assert.equal(normalizeSnippet(''), '')
})

test('normalizeSnippet truncates after 160 characters and appends an ellipsis', () => {
  const limit = '字'.repeat(159) + '😀'
  assert.equal(normalizeSnippet(limit), limit)
  assert.equal(normalizeSnippet(limit + '后续'), limit + '…')
})
