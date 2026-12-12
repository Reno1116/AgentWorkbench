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
async function render(initial) {
  const { QuotaPanel } = await vite.ssrLoadModule('/src/components/panels/QuotaPanel.tsx')
  return renderToStaticMarkup(createElement(QuotaPanel, { initial }))
}

test('panel shows independent refresh controls, two windows, zero balance and reserve threshold', async () => {
  const html = await render([
    { id: 'claude-me', mode: 'remote', status: 'ready', windows: [
      { label: '5 小时', remainingPercent: 0 }, { label: '每周', remainingPercent: 84, resetsAt: '2099-01-01T00:00:00Z' },
    ] },
    { id: 'claude-gala', status: 'ready', budgets: [{ label: '每周', remaining: '50', limit: '300' }] },
    { id: 'deepseek', status: 'ready', balances: [{ currency: 'CNY', total: '0.00' }] },
  ])
  assert.equal((html.match(/aria-label="刷新[^"]+额度"/g) ?? []).length, 5)
  for (const value of ['全部刷新', '远程', '5 小时剩余', '>0%<', '84%', '重置', '50 / 300', '已到保留线', '¥0.00']) {
    assert.ok(html.includes(value), value)
  }
})

test('old values are visibly historical; changed or missing account does not retain numbers', async () => {
  const html = await render([
    { id: 'codex', status: 'ready', windows: [{ label: '每周', remainingPercent: 97, resetsAt: '2020-01-01T00:00:00Z' }] },
    { id: 'claude-gala', status: 'error', message: '连接失败', budgets: [{ remaining: '12', limit: '300' }] },
    { id: 'deepseek', status: 'unconfigured', balances: [{ currency: 'CNY', total: '86.00' }] },
  ])
  assert.equal((html.match(/非当前值/g) ?? []).length, 2)
  for (const value of ['97%', '数据已过期', '12 / 300', '连接失败']) assert.ok(html.includes(value), value)
  assert.doesNotMatch(html, /已到保留线|86\.00|<progress/)
})
