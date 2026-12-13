const target = 'http://litellm.wckj.com/portal/?tab=access'
const origins = ['http://127.0.0.1:4520', 'http://localhost:4520']
const unavailable = { error: 'unavailable' }
let pending
let lastResult
let lastAt

async function readTemporaryTab(cancelled) {
  const tab = await chrome.tabs.create({ url: target, active: false })
  if (!Number.isInteger(tab.id)) return unavailable
  let released = false
  const onActivated = ({ tabId }) => { if (tabId === tab.id) released = true }
  chrome.tabs.onActivated.addListener(onActivated)
  try {
    while (!cancelled.aborted && !released) {
      const current = await chrome.tabs.get(tab.id)
      if (current.active || released) return unavailable
      if (current.status === 'complete' && !current.pendingUrl) {
        if (current.url !== target) return { error: 'login' }
        const sample = await chrome.tabs.sendMessage(tab.id, { type: 'read-bars' }, { frameId: 0 })
          .catch(() => null) // document_idle may run after the first complete event
        if (sample && !released && !cancelled.aborted) return { sample }
      }
      await new Promise(resolve => setTimeout(resolve, 250))
    }
    return unavailable
  } finally {
    try {
      const current = await chrome.tabs.get(tab.id)
      // A user-activated, redirected or navigating tab no longer belongs to us.
      if (!released && !current.active && !current.pendingUrl && current.url === target) {
        await chrome.tabs.remove(tab.id)
      }
    } catch {
      // The temporary tab may already have been closed by the user.
    } finally {
      chrome.tabs.onActivated.removeListener(onActivated)
    }
  }
}

function query() {
  if (pending) return pending
  if (lastResult && Date.now() - lastAt >= 0 && Date.now() - lastAt < 10_000) return Promise.resolve(lastResult)
  const controller = new AbortController()
  let timer
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => {
      controller.abort()
      resolve(unavailable)
    }, 12_000)
  })
  pending = Promise.race([readTemporaryTab(controller.signal), timeout])
    .catch(() => unavailable)
    .then(result => {
      lastAt = Date.now()
      lastResult = result
      return result
    }).finally(() => {
      clearTimeout(timer)
      pending = undefined
    })
  return pending
}

chrome.runtime.onMessage.addListener((request, sender, respond) => {
  if (request?.type !== 'read-quota' || sender.id !== chrome.runtime.id || sender.frameId !== 0 ||
      !sender.tab || !origins.includes(sender.origin)) return
  query().then(respond)
  return true
})
