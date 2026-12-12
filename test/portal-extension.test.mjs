import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const source = file => readFileSync(new URL('../integrations/portal-quota/' + file, import.meta.url), 'utf8')
const target = 'http://litellm.wckj.com/portal/?tab=access'
const origin = 'http://127.0.0.1:4520'
const start = Date.parse('2026-12-31T23:00:00+08:00')
const sample = {
  limit: '500', remaining: '0', generalLimit: '300', generalRemaining: '18.780959383',
  updatedAt: new Date(start).toISOString(), resetsAt: '2027-01-03T16:00:00.000Z'
}
const plain = value => JSON.parse(JSON.stringify(value))

test('extension has no cookie, history, tabs, scripting, storage or broad host permissions', () => {
  const manifest = JSON.parse(source('manifest.json'))
  assert.equal(manifest.manifest_version, 3)
  assert.deepEqual(manifest.permissions ?? [], [])
  assert.deepEqual(manifest.host_permissions, ['http://litellm.wckj.com/*'])
  assert.deepEqual(manifest.content_scripts.flatMap(v => v.include_globs), [
    origin + '/*', 'http://localhost:4520/*', target
  ])
})

test('only the requested visible bar pair is sampled, preserving zero, precision and year rollover', () => {
  let listener, output
  const bar = (n, max) => ({
    getClientRects: () => [{}], checkVisibility: () => true,
    getAttribute: key => ({ 'aria-valuenow': n, 'aria-valuemax': max })[key],
    parentElement: { parentElement: { innerText: '01/04 00:00 重置' } }
  })
  const window = {}
  window.top = window
  const exclusive = [bar('0', '500')]
  const general = [bar('18.780959383', '300')]
  const location = { href: target }
  runInNewContext(source('portal.js'), {
    chrome: { runtime: { id: 'ext', onMessage: { addListener: fn => { listener = fn } } } },
    document: { querySelectorAll: selector => selector.includes('专享额度') ? exclusive : general },
    window, location, Date: class extends Date { static now() { return start } }
  })
  function read() {
    output = undefined
    listener({ type: 'read-bars' }, { id: 'ext' }, value => { output = value })
    return output
  }
  assert.deepEqual(plain(read()), sample)
  exclusive.push(bar('1', '500'))
  assert.equal(read(), null)
  exclusive.pop()
  exclusive[0].checkVisibility = () => false
  assert.equal(read(), null)
  for (const invalid of ['1e2', null, '501', '-1', '']) {
    exclusive[0] = bar(invalid, '500')
    assert.equal(read(), null)
  }
  exclusive[0] = bar('123.45', '500')
  exclusive[0].parentElement.parentElement.innerText = '03/05 00:00 重置'
  assert.equal(read().resetsAt, null)
  location.href = target + '#other'
  assert.equal(read(), undefined)
})

test('bridge acknowledges valid same-window UUIDs immediately and ignores foreign messages', async () => {
  const messages = []
  let listener
  const window = {
    addEventListener: (_, fn) => { listener = fn },
    postMessage: (payload, to) => { assert.equal(to, origin); messages.push(plain(payload)) }
  }
  window.top = window
  runInNewContext(source('bridge.js'), {
    window, location: { origin }, chrome: { runtime: { sendMessage: async () => ({ sample }) } }
  })
  const id = '12345678-abcd-1234-1234-0123456789ab'
  const request = { origin, source: window, data: { type: 'awb-quota-request', id } }
  await listener({ ...request, origin: 'http://localhost:4520' })
  await listener({ ...request, source: {} })
  await listener({ ...request, data: { ...request.data, id: 'not-an-id' } })
  assert.equal(messages.length, 0)
  const done = listener(request)
  assert.deepEqual(messages, [{ type: 'awb-quota-accepted', id }])
  await done
  assert.deepEqual(messages[1], { type: 'awb-quota-result', id, sample })
})

function worker() {
  const state = { created: [], removed: [], now: start, sample, tab: { id: 7, url: target, status: 'complete', active: false } }
  const tab = state.tab
  const tabs = {
    create: async options => { state.created.push(plain(options)); return tab },
    get: async id => { assert.equal(id, tab.id); return tab },
    remove: async id => { state.removed.push(id) },
    sendMessage: async () => { state.beforeReturn?.(); return state.sample },
    onActivated: {
      addListener: fn => { state.activate = fn },
      removeListener: fn => { assert.equal(state.activate, fn); state.activate = undefined }
    }
  }
  const runtime = { id: 'ext', onMessage: { addListener: fn => { state.listener = fn } } }
  runInNewContext(source('worker.js'), {
    chrome: { tabs, runtime }, AbortController, Date: { now: () => state.now },
    setTimeout: (fn, ms) => {
      if (ms === 12_000) state.expire = fn
      else { state.expire(); fn() }
    },
    clearTimeout() {}
  })
  state.sender = { origin, frameId: 0, tab: { id: 2 }, id: 'ext' }
  state.read = () => new Promise(resolve => {
    assert.equal(state.listener({ type: 'read-quota' }, state.sender, answer => resolve(plain(answer))), true)
  })
  return state
}

test('worker refuses other origins and frames, coalesces active requests and reuses results for 10 seconds', async () => {
  const w = worker()
  for (const wrong of [{ origin: 'http://localhost:3000' }, { frameId: 1 }, { id: 'other' }]) {
    assert.equal(w.listener({ type: 'read-quota' }, { ...w.sender, ...wrong }, assert.fail), undefined)
  }
  assert.deepEqual(await Promise.all([w.read(), w.read()]), [{ sample }, { sample }])
  w.now += 9999
  assert.deepEqual(await w.read(), { sample })
  assert.deepEqual(w.created, [{ active: false, url: target }])
  assert.deepEqual(w.removed, [7])
  w.now++
  await w.read()
  assert.deepEqual(w.removed, [7, 7])
})

test('redirected, navigating, or user-activated temporary tabs are left alone', async () => {
  const login = worker()
  login.tab.url = 'http://litellm.wckj.com/'
  assert.deepEqual(await login.read(), { error: 'login' })
  assert.deepEqual(login.removed, [])
  const taken = worker()
  taken.beforeReturn = () => { taken.activate({ tabId: 7 }) }
  assert.deepEqual(await taken.read(), { error: 'unavailable' })
  assert.deepEqual(taken.removed, [])
  const leaving = worker()
  leaving.beforeReturn = () => { leaving.tab.pendingUrl = 'about:blank' }
  await leaving.read()
  assert.deepEqual(leaving.removed, [])
})

test('timeout does not leave an unattended portal tab or return a fake zero', async () => {
  const w = worker()
  w.sample = null
  assert.deepEqual(await w.read(), { error: 'unavailable' })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(w.removed, [7])
})
