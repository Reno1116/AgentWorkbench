const extensions = /\.(?:md|txt|json|ts|tsx|js|mjs|cjs|py|go|java|rs|css|scss|html|yml|yaml|toml|sh|ps1|bat|sql|csv|xml|log|env|ini|conf|png|jpg|jpeg|gif|webp|svg|pdf|zip)$/i
const localPrefix = /^(?:file:\/\/|[a-z]:[\\/])/i
const explicitRelativePrefix = /^(?:\.\.?|~)[\\/][^\s]*[a-z0-9]/i

function looksLocalLink(path: string) {
  if (localPrefix.test(path)) return true
  if (/^(?:[a-z][a-z\d+.-]*:|\/\/|\\\\|#)/i.test(path)) return false
  return /[\\/]/.test(path) || extensions.test(path)
}

function looksInlineFileRef(path: string) {
  if (localPrefix.test(path)) return true
  if (/^(?:[a-z][a-z\d+.-]*:|\/\/|\\\\|#)/i.test(path)) return false
  if (extensions.test(path)) return true
  return explicitRelativePrefix.test(path)
}

export function fileLinkPath(href: string) {
  if (/^file:\/\//i.test(href)) return href
  try {
    const path = decodeURIComponent(href)
    return looksLocalLink(path) ? path : undefined
  } catch { return undefined }
}

export function fileName(path: string) {
  let name = path.split(/[\\/]/).pop() || path
  if (/^file:\/\//i.test(path)) {
    try { name = decodeURIComponent(new URL(path).pathname.split('/').pop() || name) } catch { /* Keep the raw name. */ }
  }
  return name
}

export type FileRef = { path: string; start: number; end: number }

export function linkifyFileRefs(text: string, ancestors: readonly string[] = []): FileRef[] {
  if (ancestors.some(tag => tag === 'pre' || tag === 'a' || tag === 'textarea')) return []
  if (ancestors.includes('code') && /\s/.test(text)) return []
  // A standalone spaced filename is ambiguous in prose. Require an explicit link for it.
  if (/^\s*[a-z]\s+[\w-]+\.[a-z0-9]+\s*$/i.test(text)) return []
  const refs: FileRef[] = []
  const tokens = /"([^"\r\n]+)"|'([^'\s]+)'|`([^`\r\n]+)`|[^\s<>"'`，。；：！？、（）【】《》]+/gu
  for (const match of text.matchAll(tokens)) {
    const quoted = match[1] ?? match[2] ?? match[3]
    const raw = quoted ?? match[0]
    const path = quoted ?? raw.replace(/^[([{（]+/, '').replace(/[)\]}.,;:!?]+$/, '')
    if (!path || /\s/.test(path) || path.length > (quoted || /^file:\/\//i.test(path) ? 260 : 120) || !looksInlineFileRef(path)) continue
    const start = match.index + (quoted ? 1 : raw.indexOf(path))
    refs.push({ path, start, end: start + path.length })
  }
  return refs
}
