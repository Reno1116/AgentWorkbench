(() => {
  const origin = location.origin
  if (window !== window.top || !['http://127.0.0.1:4520', 'http://localhost:4520'].includes(origin)) return
  const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
  window.addEventListener('message', async event => {
    if (event.origin !== origin || event.source !== window || event.data?.type !== 'awb-quota-request') return
    const id = event.data.id
    if (typeof id !== 'string' || !uuid.test(id)) return
    window.postMessage({ type: 'awb-quota-accepted', id }, origin)
    let result
    try {
      result = await chrome.runtime.sendMessage({ type: 'read-quota' })
    } catch {
      // E.g. extension reloaded while the previous content script is still present.
    }
    window.postMessage({
      type: 'awb-quota-result', id,
      ...(result?.sample ? { sample: result.sample } : { error: result?.error === 'login' ? 'login' : 'unavailable' })
    }, origin)
  })
})()
