(() => {
  const target = 'http://litellm.wckj.com/portal/?tab=access'
  if (window !== window.top || location.href !== target) return

  function readBar(name) {
    const bars = document.querySelectorAll('span[role="progressbar"][aria-label="剩余额度 · ' + name + '"]')
    const visible = Array.from(bars).filter(bar => bar.getClientRects().length &&
      bar.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }))
    if (visible.length !== 1) return
    const [bar] = visible
    const remaining = bar.getAttribute('aria-valuenow')
    const limit = bar.getAttribute('aria-valuemax')
    const decimal = /^\d{1,16}(?:\.\d{1,20})?$/
    if (!decimal.test(remaining) || !decimal.test(limit) || Number(limit) <= 0 || Number(remaining) > Number(limit)) return
    return { remaining, limit, bar }
  }

  function nextReset(bar, now) {
    const text = bar.parentElement?.parentElement?.innerText || ''
    const match = text.match(/\b(\d{1,2})\/(\d{1,2})\s+(\d{1,2}):(\d{2})\s*重置/)
    if (!match) return null
    const [, month, day, hour, minute] = match.map(Number)
    const offset = 8 * 3600_000
    const year = new Date(now + offset).getUTCFullYear()
    for (const y of [year, year + 1]) {
      const local = new Date(Date.UTC(y, month - 1, day, hour, minute))
      if (local.getUTCMonth() + 1 !== month || local.getUTCDate() !== day || hour >= 24 || minute >= 60) continue
      const reset = local.getTime() - offset
      if (reset > now && reset - now <= 7 * 86400_000) return new Date(reset).toISOString()
    }
    return null
  }

  chrome.runtime.onMessage.addListener((request, sender, respond) => {
    if (sender.id !== chrome.runtime.id || request?.type !== 'read-bars' || location.href !== target) return
    const general = readBar('通用额度')
    const exclusive = readBar('专享额度')
    if (!general || !exclusive) return respond(null)
    const now = Date.now()
    respond({
      remaining: exclusive.remaining, limit: exclusive.limit,
      generalRemaining: general.remaining, generalLimit: general.limit,
      updatedAt: new Date(now).toISOString(), resetsAt: nextReset(exclusive.bar, now)
    })
  })
})()
