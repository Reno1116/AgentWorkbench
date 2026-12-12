import type { Member, MemberTombstone, QuotaAccount, Room } from '../../types'
import { isMemberEligible, memberBadgeState } from '../../lib/memberEligibility'
import { AccountBadge, Avatar, DegradedBadge, memberName, MemberStatusLabel } from '../Identity'
import { Badge } from '../ui/badge'
import { Button } from '../ui/button'
import { QuotaPanel } from './QuotaPanel'

export function MembersPanel({ members, room, tombstones, accounts, stop }: {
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
            <Avatar id={id} accountKind={member?.accountKind} vendor={member?.vendor} src={member?.avatar} small />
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
    <QuotaPanel initial={accounts} />
  </div>
}
