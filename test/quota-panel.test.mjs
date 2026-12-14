import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createElement } from '../web/node_modules/react/index.js'
import { renderToStaticMarkup } from '../web/node_modules/react-dom/server.node.js'
import { createServer } from '../web/node_modules/vite/dist/node/index.js'
import { createQuotaQuery } from '../web/src/lib/quota-api.ts'

test('each quota query selects the requested id and force only on manual refresh', async () => {
  const signal = new AbortController().signal
  const calls = []
  const query = createQuotaQuery(async (url, init) => {
    calls.push(url)
    assert.equal(init.signal, signal)
    return { accounts: [{ id: 'codex' }, { id: 'claude-me' }] }
  }, () => assert.fail('personal accounts must not access a company portal'))
  assert.equal((await query('claude-me', false, signal)).id, 'claude-me')
  assert.equal((await query('codex', true, signal)).id, 'codex')
  assert.deepEqual(calls, ['/api/quotas?id=claude-me', '/api/quotas?id=codex&refresh=1'])
  await assert.rejects(query('deepseek', false, signal), /缺少该账号/)
})

test('portal verification only queries general budget, legacy snapshot is a fallback when unavailable', async () => {
  const calls = []
  const request = async url => {
    calls.push(url)
    return { accounts: [{ id: 'claude-gala' }, { id: 'codex-gala', status: 'stale' }] }
  }
  const query = createQuotaQuery(request, async (refresh, general) => {
    if (!refresh) return undefined
    assert.equal((await general()).id, 'claude-gala')
    return { id: 'codex-gala', status: 'error', message: '账号不匹配' }
  })
  const controller = new AbortController()
  assert.equal((await query('codex-gala', true, controller.signal)).message, '账号不匹配')
  assert.equal((await query('codex-gala', false, controller.signal)).status, 'stale')
  controller.abort()
  await assert.rejects(query('codex-gala', false, controller.signal), { name: 'AbortError' })
  assert.deepEqual(calls, ['/api/quotas?id=claude-gala&refresh=1', '/api/quotas?id=codex-gala'])
})

const web = fileURLToPath(new URL('../web/', import.meta.url))
const vite = await createServer({
  configFile: false, root: web, optimizeDeps: { noDiscovery: true },
  resolve: { alias: { '@': fileURLToPath(new URL('../web/src', import.meta.url)) } },
  server: { middlewareMode: true, hmr: false, watch: null, ws: false },
})
after(() => vite.close())
const { accounts, displayQuota, galaxSample } = await vite.ssrLoadModule('/src/lib/quota-display.ts')
const { saveHidden, parseHidden } = await vite.ssrLoadModule('/src/lib/quota-preferences.ts')
const { QuotaFooter } = await vite.ssrLoadModule('/src/components/shell/QuotaFooter.tsx')
const { TooltipProvider } = await vite.ssrLoadModule('/src/components/ui/tooltip.tsx')
const updatedAt = new Date().toISOString()
const ready = { status: 'ready', updatedAt }
const render = initial => renderToStaticMarkup(createElement(TooltipProvider, null, createElement(QuotaFooter, { initial })))

test('all 64 visibility combinations preserve independent accounts and omit an empty footer', () => {
  assert.deepEqual(accounts.map(a => a.id), ['claude-gala', 'claude-me', 'codex-gala', 'codex', 'deepseek', 'galax'])
  for (let mask = 0; mask < 64; mask++) {
    const hidden = accounts.filter((_, i) => mask & (1 << i)).map(a => a.id)
    saveHidden(hidden)
    const html = render([])
    assert.equal((html.match(/<button/g) ?? []).length, 6 - hidden.length)
    assert.equal(html.includes('账号额度'), mask !== 63)
    for (const a of accounts) assert.equal(html.includes(a.short), !hidden.includes(a.id))
  }
  saveHidden([])
  assert.deepEqual(parseHidden('bad'), [])
  assert.deepEqual(parseHidden('["galax",1]'), ['galax'])
})

test('footer distinguishes zero and unknown and keeps exact numbers outside visible text', () => {
  const html = render([
    { id: 'claude-me', mode: 'remote', ...ready, windows: [
      { minutes: 300, remainingPercent: 0 }, { minutes: 10080, remainingPercent: 84, resetsAt: '2099-01-01T00:00:00Z' },
    ] },
    { id: 'claude-gala', ...ready, budgets: [{ label: '每周', remaining: '50', limit: '300' }] },
    { id: 'deepseek', ...ready, balances: [{ currency: 'CNY', total: '0.00' }] },
  ])
  for (const value of ['远程', '5 小时剩余 0%', '84%', '重置', '50 / 300', '¥0.00', 'var(--color-danger)', 'var(--color-t3)']) {
    assert.ok(html.includes(value), value)
  }
  assert.doesNotMatch(html, /已到保留线/)
  assert.doesNotMatch(html.replace(/<[^>]*>/g, ''), /¥|%|300/)
})

test('old values are historical; changed or missing account does not retain numbers', () => {
  const html = render([
    { id: 'codex', ...ready, windows: [{ minutes: 10080, remainingPercent: 97, resetsAt: '2020-01-01T00:00:00Z' }] },
    { id: 'claude-gala', status: 'error', message: '连接失败', budgets: [{ remaining: '12', limit: '300' }] },
    { id: 'deepseek', status: 'unconfigured', balances: [{ currency: 'CNY', total: '86.00' }] },
  ])
  for (const value of ['非当前值', '97%', '数据已过期', '12 / 300', '连接失败']) assert.ok(html.includes(value), value)
  assert.doesNotMatch(html, /86\.00|<progress|stroke-dasharray/)
})

test('currency reference, limits, partial data and expiration', () => {
  for (const [total, ratio] of [['0', 0], ['-1', 0], ['0.01', .0001], ['50', .5], ['100', 1], ['156', 1], [null, null]]) {
    const sample = { ...ready, balances: [{ currency: 'CNY', total }] }
    assert.equal(displayQuota('deepseek', sample).outer, ratio)
    assert.equal(displayQuota('deepseek', sample, Date.parse(updatedAt) + 600000).outer, null)
  }
  const usd = displayQuota('deepseek', { ...ready, balances: [{ currency: 'USD', total: '42' }] })
  assert.equal(usd.outer, null)
  assert.match(usd.details, /USD 42/)
  const sample = galaxSample({ ...ready, fetchedAt: updatedAt, week: { remain: 40, limit: 80 },
    month: { remain: 80, limit: null }, concurrency: { used: 1, limit: 3 }, rateLimit: { used: 2, limit: 10, windowSeconds: 60 } })
  const view = displayQuota('galax', sample)
  assert.equal(view.outer, null)
  assert.equal(view.inner, .5)
  assert.match(view.details, /并发使用 1 \/ 3/)
  assert.equal(displayQuota('galax').inner, null)
  assert.equal(displayQuota('codex', { ...ready, windows: [{ minutes: 300, remainingPercent: 15 }] }).outer, null)
  const company = displayQuota('claude-gala', { ...ready, budgets: ['week', 'day', 'month'].map((period, i) =>
    ({ period, remaining: String(i + 1), limit: '10' })) })
  assert.equal(company.outer, .3)
  assert.equal(company.inner, .2)
  assert.equal(displayQuota('claude-gala', { ...ready, budgets: [{ remaining: '1', limit: '0' }] }).outer, null)
})
