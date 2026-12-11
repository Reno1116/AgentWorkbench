import type { Member } from '../types'

const agyEffortOrder = ['low', 'medium', 'high', 'xhigh']
const effortLabels = new Map([
  ['none', '关闭思考'],
  ['low', '低'],
  ['medium', '中'],
  ['high', '高'],
  ['xhigh', '超高'],
  ['max', '最高'],
  ['ultra', '极限'],
])

export function parseAgyModel(fullModel: string) {
  const match = /^(.*)-(low|medium|high|xhigh)$/.exec(fullModel)
  return match ? { base: match[1], effort: match[2] } : { base: fullModel, effort: '' }
}

export function joinAgyModel(base: string, effort: string) {
  return effort ? `${base}-${effort}` : base
}

export function splitAgyModel(list: string[]) {
  const effortsByBase = new Map<string, string[]>()
  for (const fullModel of list) {
    const { base, effort } = parseAgyModel(fullModel)
    const efforts = effortsByBase.get(base) ?? []
    if (effort && !efforts.includes(effort)) efforts.push(effort)
    effortsByBase.set(base, efforts)
  }
  for (const [base, efforts] of effortsByBase) {
    effortsByBase.set(base, agyEffortOrder.filter(effort => efforts.includes(effort)))
  }
  return { models: [...effortsByBase.keys()], effortsByBase }
}

type EffortMember = Pick<Member, 'supportedEfforts' | 'modelEfforts' | 'defaultModel'>

export function isKnownEfforts(member: EffortMember, model?: string): boolean {
  const selected = model || member.defaultModel || ''
  return Boolean(selected && member.modelEfforts && Object.prototype.hasOwnProperty.call(member.modelEfforts, selected))
}

export function effortsForModel(member: EffortMember, model?: string): string[] {
  const selected = model || member.defaultModel || ''
  if (member.modelEfforts && isKnownEfforts(member, selected)) return member.modelEfforts[selected]
  return member.supportedEfforts ?? []
}

export function effortLabel(effort: string): string {
  return effortLabels.get(effort) ?? effort
}

export function selectAgyEffort(efforts: string[], previous: string): string {
  if (efforts.includes(previous)) return previous
  return efforts.includes('medium') ? 'medium' : efforts[0] ?? ''
}
