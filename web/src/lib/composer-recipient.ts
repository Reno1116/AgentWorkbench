import { draftMentions } from './forward-draft'
import type { Member } from '../types'

// Describes draft intent only; the server still decides whether delivery succeeds.
export function composerRecipient(text: string, schema: number | undefined, members: Member[], allMembers: Member[],
  fallback: string, defaultGalax: boolean, name: (member: Member) => string) {
  const directory = new Map(allMembers.map(member => [member.id, member]))
  const known = new Map([...allMembers, ...members].map(member => [member.id, member]))
  const ids = [...new Set(draftMentions(text, schema).map(id =>
    id === 'codex' && !directory.has('codex') && directory.has('codex-me') ? 'codex-me' : id))]
  const all = ids.includes('all')
  const targets = ids.filter(id => id !== 'all' && known.has(id))
  // Explicit Galax yields to other mentions in the existing composer send path.
  const selected = targets.filter(id => id !== 'galax' || targets.length === 1 && !all)
  const names = selected.map(id => name(known.get(id)!) || id)
  const unknown = ids.some(id => id !== 'all' && !known.has(id))
  if (all || names.length) {
    const label = all ? '点名全体' : names.length === 1 ? `点名 ${names[0]}` : `点名 ${names.length} 人`
    const details = all ? `全体房间成员${names.length ? `；另有点名：${names.join('、')}` : ''}` : names.join('、')
    return { label, description: `点名意图：${details}${unknown ? '；含未识别点名' : ''}；实际投递以发送结果为准` }
  }
  if (unknown) return { label: '点名待确认', description: '正文含未识别点名；实际投递以发送结果为准' }
  return { label: `发给 ${defaultGalax ? 'galax' : fallback}`, description: `默认发给 ${defaultGalax ? 'galax' : fallback}` }
}
