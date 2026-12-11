import claude from '../assets/claude.svg'
import codex from '../assets/codex.svg'
import deepseek from '../assets/deepseek.svg'
import gemini from '../assets/gemini-cli.svg'
import { defaultAvatar } from '../lib/avatars'
import type { Member, MemberStatus } from '../types'
import { Icon } from './Icon'
import { Badge } from './ui/badge'
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip'

const marks = new Map(Object.entries({ claude, codex, deepseek, gemini }))
export const statusText: Record<MemberStatus, string> = {
  idle: '空闲', working: '进行中', awaiting: '等待执行', error: '失败', offline: '离线', disabled: '已停用', missing: '未安装',
}

export function memberName(member: Member | undefined, fallback = '') {
  if (!member) return fallback
  if (member.displayName) return member.displayName
  if (member.accountKind === 'company') return member.label.replace(/ · gala(?=\s|[（(]|$)/u, '')
  if (member.accountKind === 'personal') return member.label.replace(/ · me(?=\s|[（(]|$)/u, '')
  return member.label
}

export function Avatar({ id, accountKind, vendor, small = false, src }: {
  id?: string; accountKind?: Member['accountKind']; vendor?: string; small?: boolean; src?: string
}) {
  const image = src || defaultAvatar({ id, accountKind, vendor })
  const mark = marks.get(vendor ?? '')
  return <span className={`avatar${small ? ' avatar-small' : ''} bg-hover text-t2`} data-vendor={vendor} aria-hidden="true">
    {image ? <img src={image} alt="" className="h-full w-full object-cover" draggable={false} />
      : mark ? <img src={mark} alt="" draggable={false} /> : <Icon name={vendor === 'gateway' ? 'gateway' : 'members'} size={small ? 13 : 17} />}
  </span>
}

export function AccountBadge({ kind }: { kind?: Member['accountKind'] }) {
  if (kind !== 'company' && kind !== 'personal') return null
  return <span className={`account-badge ${kind === 'company' ? 'bg-hover' : 'bg-transparent'}`}
    aria-label={kind === 'company' ? '公司号 gala' : '个人号 me'}>{kind === 'company' ? 'gala' : 'me'}</span>
}

export function MemberStatusLabel({ member }: { member: Member }) {
  return <span className="member-status" data-state={member.status} title={member.detail}>
    <i className="state-dot" aria-hidden="true" />{statusText[member.status]}
  </span>
}

const degradedReasons: Record<string, string> = {
  interactive_only: '仅支持交互运行',
  handshake_failed: '握手失败',
  sandbox_unavailable: '沙箱不可用',
  no_tool_call_support: '不支持工具调用',
}

export function DegradedBadge({ degraded }: { degraded?: Member['degraded'] }) {
  if (!degraded) return null
  const label = degradedReasons[degraded.reason]
  return <Tooltip>
    <TooltipTrigger asChild><Badge variant="warn" tabIndex={0} className="shrink-0">能力降级</Badge></TooltipTrigger>
    <TooltipContent className="max-w-xs wrap-anywhere">
      {label ? `${label}（${degraded.reason}）` : degraded.reason}{degraded.detail && ` · ${degraded.detail}`}
    </TooltipContent>
  </Tooltip>
}
