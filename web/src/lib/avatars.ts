import claude from '../assets/claude.svg'
import codex from '../assets/codex.svg'
import deepseek from '../assets/deepseek.svg'
import gala from '../assets/gala.svg'
import galax from '../assets/galax.svg'
import gemini from '../assets/gemini.svg'
import glm from '../assets/glm.svg'
import type { Member } from '../types'

// Account labels belong next to the name. History and receipts may have only the member ID.
const marks = new Map([
  ['claude', claude], ['claude-gala', claude], ['claude-me', claude], ['anthropic', claude],
  ['codex', codex], ['codex-gala', codex], ['codex-me', codex], ['openai', codex],
  ['deepseek', deepseek], ['gemini', gemini], ['glm', glm], ['zhipu', glm],
  ['gala', gala], ['gateway', gala], ['galax', galax],
])

export function defaultAvatar({ id, vendor }: {
  id?: string; accountKind?: Member['accountKind']; vendor?: string
}): string | undefined {
  return marks.get(id ?? '') ?? marks.get(vendor ?? '')
}
