import { memberName } from '../components/Identity'
import type { ChatMessage, Member, MemberTombstone } from '../types'

export function memberIneligibilityReason(member: Member | undefined) {
  if (!member) return 'removed'
  if (member.enabled === false) return 'disabled'
  if (member.configState === 'unconfigured') return 'unconfigured'
  return null
}

type IneligibilityReason = NonNullable<ReturnType<typeof memberIneligibilityReason>>

export const reasonLabels: Record<IneligibilityReason, string> = {
  disabled: '已停用',
  unconfigured: '需配置',
  removed: '已移除',
}

export function isMemberEligible(member: Member | undefined): boolean {
  return memberIneligibilityReason(member) === null
}

export function memberBadgeState(member: Member | undefined) {
  const reason = memberIneligibilityReason(member)
  return reason && { reason, label: reasonLabels[reason] }
}

export function filterEligible(ids: string[], members: Member[], tombstones?: Record<string, MemberTombstone>) {
  const directory = new Map(members.map(member => [member.id, member]))
  const kept: string[] = []
  const skipped: { id: string; label: string; reason: IneligibilityReason }[] = []
  for (const id of ids) {
    const member = directory.get(id)
    const reason = memberIneligibilityReason(member)
    if (reason) skipped.push({ id, label: memberName(member) || tombstones?.[id]?.label || id, reason })
    else kept.push(id)
  }
  return { kept, skipped }
}

export function resolveChair(ids: string[], chair: string) {
  return ids.includes(chair) ? chair : ids.includes('claude-gala') ? 'claude-gala' : ids[0] ?? ''
}

export function resolveMessageAuthor(
  message: Pick<ChatMessage, 'role' | 'memberId' | 'memberLabel'> & { from?: string },
  member: Member | undefined,
  tombstones?: Record<string, MemberTombstone>,
) {
  const { memberId } = message
  return {
    label: message.memberLabel || memberName(member) || (memberId ? tombstones?.[memberId]?.label : '')
      || message.from || memberId || '',
    removed: Boolean(message.role === 'member' && memberId && !member),
  }
}
