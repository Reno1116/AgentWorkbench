import type { Member, MemberTombstone, QuotaAccount, Room } from '../../types'
import { isMemberEligible, memberBadgeState } from '../../lib/memberEligibility'
import { AccountBadge, Avatar, DegradedBadge, memberName, MemberStatusLabel } from '../Identity'
import { Badge } from '../ui/badge'
import { Button } from '../ui/button'
import { Progress } from '../ui/progress'

const quotaLabels: [string, string, string, 'company' | 'personal'][] = [
  ['claude-gala', 'Claude', '通用预算', 'company'], ['claude-me', 'Claude', '订阅', 'personal'],
  ['codex-gala', 'Codex', '专享预算', 'company'], ['codex', 'Codex', '订阅', 'personal'],
]

const percent = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 })
function quotaValue(account?: QuotaAccount) {
  if (account?.status !== 'ready') return undefined
  const budget = account.budgets?.[0]
  if (typeof budget?.remaining === 'string' && typeof budget.limit === 'string' && Number(budget.limit) > 0
    && Number.isFinite(Number(budget.remaining))) {
    return { value: budget.remaining, fill: 100 * Number(budget.remaining) / Number(budget.limit), label: `${budget.label}余量`, resetsAt: budget.resetsAt }
  }
  const window = account.windows?.find(window => window.minutes === 10_080) ?? account.windows?.[0]
  if (typeof window?.remainingPercent === 'number' && window.remainingPercent >= 0 && window.remainingPercent <= 100) {
    const remaining = window.remainingPercent
    return { value: `${remaining > 0 && remaining < .01 ? '<0.01' : percent.format(remaining)}%`, fill: remaining, label: `${window.label}余量`, resetsAt: window.resetsAt }
  }
}

export function MembersPanel({ members, room, tombstones, accounts, stop, refresh }: {
  members: Member[]; room?: Room; tombstones?: Record<string, MemberTombstone>; accounts: QuotaAccount[]
  stop: (id: string) => void; refresh: () => void
}) {
  const directory = new Map(members.map(member => [member.id, member]))
  const ids = room?.memberIds ?? members.filter(isMemberEligible).map(member => member.id)
  return <div className="grid gap-3 p-3">
    <section aria-labelledby="panel-members">
      <h3 id="panel-members" className="wb-title-md">{room ? '房间成员' : '可选成员'} <span className="wb-caption tabular-nums text-t2">{ids.length}</span></h3>
      <ul className="divide-y divide-line">
        {ids.map(id => {
          const member = directory.get(id)
          const name = memberName(member, tombstones?.[id]?.label ?? id)
          const badge = memberBadgeState(member)
          return <li className={`flex min-h-8 items-center gap-2 py-1${member ? '' : ' text-t2'}`} key={id}>
            <Avatar id={member?.id} accountKind={member?.accountKind} vendor={member?.vendor} src={member?.avatar} small />
            <div className="flex min-w-0 flex-1 items-center gap-1">
              <strong className="truncate wb-title-md" title={name}>{name}</strong>
              <AccountBadge kind={member?.accountKind} />
              {room && <span className="shrink-0 wb-caption text-t2">{id === room.chair ? '总控'
                : room.roster?.[id]?.tier === 2 ? '开发' : '策划'}</span>}
            </div>
            <DegradedBadge degraded={member?.degraded} />
            {badge ? <Badge className="shrink-0" variant={badge.reason === 'unconfigured' ? 'warn' : 'neutral'}>{badge.label}</Badge>
              : member && <MemberStatusLabel member={member} />}
            {room && !room.archived && (member?.status === 'working' || member?.status === 'awaiting') &&
              <Button variant="ghost" size="sm" onClick={() => stop(id)} aria-label={'停止 ' + name}>停止</Button>}
          </li>
        })}
      </ul>
    </section>
    <section className="border-t border-line pt-2" aria-labelledby="panel-quota">
      <div className="flex items-center justify-between gap-2">
        <h3 id="panel-quota" className="wb-title-md">账号额度</h3>
        <Button variant="ghost" size="sm" onClick={() => refresh()}>刷新</Button>
      </div>
      <ul className="divide-y divide-line">
        {quotaLabels.map(([id, label, description, kind]) => {
          const account = accounts.find(value => value.id === id)
          const quota = quotaValue(account)
          const note = account?.status === 'stale' ? '快照已过期' : account?.missing?.[0] || account?.message || '暂无额度数据'
          return <li className="grid gap-1 py-2" key={id}>
            <div className="flex items-center gap-1">
              <strong className="wb-title-md">{label}</strong><AccountBadge kind={kind} />
              <span className="wb-caption text-t2">{description}</span>
              <b className="ml-auto wrap-anywhere text-right font-mono text-[13px] tabular-nums">{quota?.value ?? '—'}</b>
            </div>
            {quota ? <Progress value={Math.max(0, Math.min(100, quota.fill))}
              aria-label={[label, kind === 'company' ? '公司号' : '个人号', quota.label].join(' ')}
              title={quota.resetsAt ? '重置于 ' + new Date(quota.resetsAt).toLocaleString('zh-CN') : quota.label} />
              : <span className="h-1 rounded-full bg-hover" aria-hidden="true" />}
            <p className="wb-caption text-t2 wrap-anywhere">{quota?.label ?? note}</p>
          </li>
        })}
      </ul>
    </section>
  </div>
}
