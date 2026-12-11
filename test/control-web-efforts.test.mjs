import assert from 'node:assert/strict'
import test from 'node:test'
import {
  effortLabel, effortsForModel, isKnownEfforts, joinAgyModel, parseAgyModel, selectAgyEffort, splitAgyModel,
} from '../web/src/lib/efforts.ts'

test('Gemini catalog keeps unique model names and sorts unique efforts', () => {
  const catalog = [
    'claude-opus-5-5-high', 'claude-opus-5-5-low', 'claude-opus-5-5-medium',
    'gemini-4-neon-xhigh', 'gemini-4-neon-low', 'gemini-4-neon-high', 'gemini-4-neon-medium',
    'gemini-pro-orchestrator', 'gemini-pro-orchestrator', 'gemini-4-neon-low',
  ]
  const { models, effortsByBase } = splitAgyModel(catalog)
  assert.deepEqual(models, ['claude-opus-5-5', 'gemini-4-neon', 'gemini-pro-orchestrator'])
  assert.deepEqual([...effortsByBase], [
    ['claude-opus-5-5', ['low', 'medium', 'high']],
    ['gemini-4-neon', ['low', 'medium', 'high', 'xhigh']],
    ['gemini-pro-orchestrator', []],
  ])
  for (const fullModel of catalog) {
    const { base, effort } = parseAgyModel(fullModel)
    assert.equal(joinAgyModel(base, effort), fullModel)
  }
})

test('Gemini parses only supported terminal efforts and preserves bare models', () => {
  assert.deepEqual(parseAgyModel('gemini-4-neon-medium'), { base: 'gemini-4-neon', effort: 'medium' })
  assert.deepEqual(parseAgyModel('gemini-pro-orchestrator'), { base: 'gemini-pro-orchestrator', effort: '' })
  assert.deepEqual(parseAgyModel('gemini-4-high-preview'), { base: 'gemini-4-high-preview', effort: '' })
})

test('Gemini model switches preserve compatible effort or choose medium, first, or empty', () => {
  assert.equal(selectAgyEffort(['low', 'medium', 'high'], 'high'), 'high')
  assert.equal(selectAgyEffort(['low', 'medium'], 'xhigh'), 'medium')
  assert.equal(selectAgyEffort(['high', 'xhigh'], 'medium'), 'high')
  assert.equal(selectAgyEffort([], 'high'), '')
})

const member = {
  defaultModel: 'preferred',
  supportedEfforts: ['medium', 'high'],
  modelEfforts: { preferred: ['none', 'ultra'], 'claude-mimo': [] },
}

test('known per-model efforts include authoritative empty lists', () => {
  assert.deepEqual(effortsForModel(member, 'preferred'), ['none', 'ultra'])
  assert.equal(isKnownEfforts(member, 'preferred'), true)
  assert.deepEqual(effortsForModel(member, 'claude-mimo'), [])
  assert.equal(isKnownEfforts(member, 'claude-mimo'), true)
})

test('unmapped models and older member payloads fall back to channel efforts', () => {
  for (const model of ['unknown', 'toString']) {
    assert.deepEqual(effortsForModel(member, model), ['medium', 'high'])
    assert.equal(isKnownEfforts(member, model), false)
  }
  const legacy = { supportedEfforts: ['low'] }
  assert.deepEqual(effortsForModel(legacy, 'preferred'), ['low'])
  assert.equal(isKnownEfforts(legacy, 'preferred'), false)
  assert.deepEqual(effortsForModel({}), [])
})

test('omitted or empty model uses the default model', () => {
  for (const model of [undefined, '']) {
    assert.deepEqual(effortsForModel(member, model), ['none', 'ultra'])
    assert.equal(isKnownEfforts(member, model), true)
  }
})

test('effort labels cover all supported values and preserve unfamiliar values', () => {
  assert.deepEqual(['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'custom'].map(effortLabel),
    ['关闭思考', '低', '中', '高', '超高', '最高', '极限', 'custom'])
})
