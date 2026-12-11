(() => {
  try {
    const saved = JSON.parse(localStorage.getItem('aw.ui.appearance.v1'))
    if (saved?.v !== 1) return
    const style = document.documentElement.style
    const bounds = { h1: [14, 32], h2: [13, 28], h3: [12, 24], body: [12, 20], code: [11, 20], meta: [10, 18] }
    const colors = { heading: 'heading', body: 'body', inlineCode: 'inline-code', inlineCodeBg: 'inline-code-bg', codeBlock: 'code-block', muted: 'muted', link: 'link' }
    for (const [key, [min, max]] of Object.entries(bounds)) {
      const value = saved.font?.[key]
      if (Number.isFinite(value)) style.setProperty('--aw-fs-' + key, Math.min(max, Math.max(min, Math.round(value))) + 'px')
    }
    for (const [key, token] of Object.entries(colors)) {
      const value = saved.color?.[key]
      if (typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value)) style.setProperty('--aw-c-' + token, value.toLowerCase())
    }
  } catch {
    // CSS supplies defaults when storage is unavailable.
  }
})()
