import claudeGala from '../assets/avatars/claude-gala-en.png'
import codexGala from '../assets/avatars/codex-gala-en.png'
import deepseekGala from '../assets/avatars/deepseek-gala-en.png'
import geminiGala from '../assets/avatars/gemini-gala-en.png'
import glmGala from '../assets/avatars/glm-gala-en.png'
import galasports from '../assets/avatars/galasports-en.png'
import claudeMe from '../assets/avatars/claude-me.png'
import codexMe from '../assets/avatars/codex-me.png'
import deepseekMe from '../assets/avatars/deepseek-me.png'
import geminiMe from '../assets/avatars/gemini-me.png'
import glmMe from '../assets/avatars/glm-me.png'
import type { Member } from '../types'

const avatarsById = new Map([
  ['claude-gala', claudeGala],
  ['codex-gala', codexGala],
  ['claude-me', claudeMe],
  ['codex-me', codexMe],
  ['deepseek', deepseekMe],
  ['gemini', geminiMe],
  ['glm', glmMe],
  ['galax', galasports],
])

const companyAvatars = new Map([
  ['claude', claudeGala],
  ['codex', codexGala],
  ['deepseek', deepseekGala],
  ['gemini', geminiGala],
  ['glm', glmGala],
])

const officialAvatars = new Map([
  ['claude', claudeMe],
  ['codex', codexMe],
  ['deepseek', deepseekMe],
  ['gemini', geminiMe],
  ['glm', glmMe],
])

export function defaultAvatar({ id, accountKind, vendor }: {
  id?: string; accountKind?: Member['accountKind']; vendor?: string
}): string | undefined {
  const exact = avatarsById.get(id ?? '')
  if (exact) return exact

  if (accountKind === 'company') return companyAvatars.get(vendor ?? '') ?? galasports
  return officialAvatars.get(vendor ?? '')
}
