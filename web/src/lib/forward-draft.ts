// Keep schema-2 mention visibility aligned with relay.stripCodeAndQuotes.
// The frontend cannot import backend modules; regression tests compare their results.
function visibleProse(text: string): string {
  let fence: string | undefined
  const prose = text.replace(/\r\n/g, '\n').split('\n').map(line => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined
      return ''
    }
    if (/^\s*>/.test(line)) return ''
    if (marker) {
      fence = marker[1]
      return ''
    }
    return line
  }).join('\n')
  const markers = [...prose.matchAll(/`+/g)]
  const closing = new Map<number, number>()
  const pairs = new Map<number, number>()
  for (let index = markers.length - 1; index >= 0; index--) {
    const count = markers[index][0].length
    const end = closing.get(count)
    if (end !== undefined) pairs.set(index, end)
    closing.set(count, index)
  }
  const kept: string[] = []
  let offset = 0
  for (let index = 0; index < markers.length; index++) {
    const end = pairs.get(index)
    if (end === undefined) continue
    kept.push(prose.slice(offset, markers[index].index), ' ')
    index = end
    offset = markers[index].index! + markers[index][0].length
  }
  kept.push(prose.slice(offset))
  return kept.join('')
}

export function forwardDraft(draft: string, memberId: string, schema?: number): string {
  if (draftMentions(draft, schema).includes(memberId)) return draft
  // Preserve a first-line quote/fence as a line-start construct when prepending.
  const firstLine = draft.split('\n', 1)[0]
  const separator = schema === 2 && /^(?:\s*>| {0,3}(?:`{3,}|~{3,}))/.test(firstLine) ? '\n' : ''
  return `@${memberId} ${separator}${draft}`
}

export function draftMentions(draft: string, schema?: number): string[] {
  const prose = schema === 2 ? visibleProse(draft) : draft
  return Array.from(prose.matchAll(/(?:^|[^A-Za-z0-9_@.%+\-])@([\p{L}\p{N}_-]+)/gu), match => match[1])
}
