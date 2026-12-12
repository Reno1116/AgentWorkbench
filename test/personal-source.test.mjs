import assert from 'node:assert/strict'
import test from 'node:test'
import { createPersonalAdapter } from '../lib/personal-quota.mjs'
import { normalizePersonal, QuotaError } from '../lib/quotas.mjs'
import { verifyPortal } from '../web/src/lib/portalQuota.ts'

const sample = { state: 'available', sampled_at: 1800000000,
  windows: { five_hour: { used: 0 }, seven_day: { used: 100 } } }
const local = { schema: 'agent-dialogue.personal-quota.v1', updatedAt: '2026-12-12T00:00:00Z',
  windows: [{ minutes: 300, usedPercent: 15 }] }
const config = { mode: 'remote', host: 'example-workstation' }
function fixture(settings, run, paths = []) {
  return createPersonalAdapter({ dataRoot: 'data', home: 'home', normalizePersonal, QuotaError, run,
    read: async path => {
      paths.push(path)
      return JSON.stringify(path.endsWith('claude-quota.json') ? settings : local)
    } })
}
test('remote sampling uses only the fixed command, preserves time, never runs during bootstrap', async () => {
  let calls = 0
  const adapter = fixture(config, async (_, argv) => {
    calls++
    assert.deepEqual(argv.slice(-2), [config.host, 'python3 -I /opt/safe-code/desktop-api/claude_usage.py'])
    return JSON.stringify({ ...sample, extra: 'hidden' })
  })
  assert.equal(await adapter({ passive: true }), null)
  const result = await adapter()
  assert.equal(calls, 1)
  assert.equal(Date.parse(result.updatedAt), sample.sampled_at * 1000)
  assert.deepEqual(result.windows.map(w => w.remainingPercent), [100, 0])
  assert.doesNotMatch(JSON.stringify(result), /hidden|example-workstation/)
})
test('local subscription reads only local statusLine even when a remote probe is present', async () => {
  const paths = []
  const result = await fixture({ mode: 'local' }, () => assert.fail(), paths)()
  assert.equal(result.windows[0].remainingPercent, 85)
  assert.ok(paths.some(path => path.startsWith('home') && path.endsWith('personal-quota.json')))
})
test('invalid hosts, bad upstream data and timeouts never fall back to another account', async () => {
  for (const host of ['-oBad', 'foo bar', 'host;other', '', 'example\n']) {
    await assert.rejects(fixture({ ...config, host }, () => assert.fail())(), { code: 'format' })
  }
  for (const run of [async () => JSON.stringify({ ...sample, windows: { five_hour: { used: null } } }),
    async () => { throw Object.assign(new Error('private'), { killed: true }) }]) {
    const paths = []
    await assert.rejects(fixture(config, run, paths)(), e => e instanceof QuotaError && !e.message.includes('private'))
    assert.ok(paths.every(p => p.endsWith('claude-quota.json')))
  }
})
test('a response arriving after a server switch is discarded', async () => {
  const changed = { ...config }
  await assert.rejects(fixture(changed, async () => {
    changed.host = 'other'
    return JSON.stringify(sample)
  })(), { code: 'missing' })
})
test('portal accepts zero, rejects different budgets and stale values', () => {
  const now = Date.now()
  const bar = { generalLimit: '300', generalRemaining: '8.5', limit: '500', remaining: '0',
    updatedAt: new Date(now).toISOString(), resetsAt: null }
  const account = { id: 'claude-gala', status: 'ready', budgets: [{ limit: '300', remaining: '8.5' }] }
  assert.equal(verifyPortal(bar, account, now).budgets[0].remaining, '0')
  assert.equal(verifyPortal({ ...bar, generalRemaining: '8' }, account, now).status, 'error')
  assert.equal(verifyPortal(bar, account, now + 61000).status, 'error')
})
