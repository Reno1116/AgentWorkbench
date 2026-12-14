import { useState } from 'react'
import { Check, ChevronDown } from 'lucide-react'
import type { Member, MemberTombstone, Room, RosterSeat } from '../../types'
import { isMemberEligible, memberBadgeState } from '../../lib/memberEligibility'
import { AccountBadge, Avatar, DegradedBadge, memberName, MemberStatusLabel } from '../Identity'
import { Badge } from '../ui/badge'
import { Button } from '../ui/button'
import { Dialog, DialogBody, DialogFooter, DialogHeader } from '../ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../ui/dropdown-menu'

const roles = ['总控', '策划', '开发'] as const
type Role = typeof roles[number]
type Patch = { chair?: string; roster: Record<string, RosterSeat> }
type Undo = { after: string; patch: Patch; affected: string[]; message: string }

function roleOf(room: Room, id: string): Role {
  return id === room.chair ? '总控' : room.roster?.[id]?.tier === 2 ? '开发' : '策划'
}

function snapshot(room: Room) {
  return JSON.stringify([room.id, room.memberIds, room.chair, room.roster])
}

function busy(member?: Member) {
  return member?.status === 'working' || member?.status === 'awaiting'
}

export function buildRoleChange(room: Room, id: string, role: Role) {
  if (!room.memberIds.includes(id) || id === room.chair || role === roleOf(room, id)) return
  const roster: Record<string, RosterSeat> = {}
  for (const key of room.memberIds) {
    const fallback: RosterSeat = key === room.chair ? { tier: 1, alwaysReply: true, canDispatch: true } : { tier: 1 }
    roster[key] = { ...(room.roster?.[key] ?? fallback) }
  }
  const reverse = { chair: room.chair, roster }
  const patch: Patch = { roster: {} }
  if (role === '总控') {
    patch.chair = id
    patch.roster[id] = { ...roster[id], tier: 1, alwaysReply: true, canDispatch: true }
    patch.roster[room.chair] = { ...roster[room.chair], tier: 1, alwaysReply: false, canDispatch: false }
  } else {
    patch.roster[id] = { ...roster[id], tier: role === '开发' ? 2 : 1, alwaysReply: false, canDispatch: false }
  }
  return { patch, reverse }
}

export function MembersPanel({ members, room, tombstones, stop, running, save }: {
  members: Member[]; room?: Room; tombstones?: Record<string, MemberTombstone>
  stop: (id: string) => void; running: boolean; save?: (patch: Patch) => Promise<Room>
}) {
  const [menu, setMenu] = useState('')
  const [handover, setHandover] = useState<{ id: string; before: string }>()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [undo, setUndo] = useState<Undo>()
  const directory = new Map(members.map(member => [member.id, member]))
  const ids = room?.memberIds ?? members.filter(isMemberEligible).map(member => member.id)
  const groups = room ? roles.map(role => ({ role, list: ids.filter(id => roleOf(room, id) === role) }))
    : [{ role: '可选成员', list: ids }]
  const nameOf = (id: string) => memberName(directory.get(id), tombstones?.[id]?.label ?? id)
  function label(id: string) {
    const kind = directory.get(id)?.accountKind
    return nameOf(id) + (kind === 'company' ? ' · gala' : kind === 'personal' ? ' · me' : '')
  }
  const locked = room?.archived ? '已归档，无法修改角色' : running ? '接力执行中，结束后可改'
    : pending ? '正在保存角色' : !save ? '暂时无法修改' : ''
  const blocked = (id: string) => locked || (busy(directory.get(id)) ? '执行中，结束后可改' : '')
  const canUndo = room && undo && undo.after === snapshot(room)

  async function apply(patch: Patch, affected: string[], reverse?: Patch, message = '') {
    if (!save || locked || affected.some(blocked)) return
    setPending(true)
    setError('')
    try {
      const next = await save(patch)
      setUndo(reverse ? { after: snapshot(next), patch: reverse, affected, message } : undefined)
    } catch (err) {
      setError(err instanceof Error ? err.message : '角色保存失败，请重试')
    } finally {
      setPending(false)
    }
  }

  function change(id: string, role: Role) {
    if (!room) return
    const change = buildRoleChange(room, id, role)
    if (!change) return
    const message = label(id) + ' 已设为' + role
    void apply(change.patch, Object.keys(change.patch.roster), change.reverse,
      role === '总控' ? message + '，' + label(room.chair) + ' 已转为策划并收回派单权' : message)
  }

  function row(id: string) {
    const member = directory.get(id)
    const name = nameOf(id)
    const badge = memberBadgeState(member)
    const avatar = <Avatar id={id} accountKind={member?.accountKind} vendor={member?.vendor} src={member?.avatar} small />
    const reason = blocked(id) || badge?.label || (room?.chair === id ? '请选择其他成员接任总控' : '')
    return <li className="flex min-h-8 items-center gap-2 py-1 hover:bg-hover" key={id}
      onContextMenu={event => {
        if (!room || reason) return
        event.preventDefault()
        setMenu(id)
      }}>
      {room ? <DropdownMenu modal={false} open={menu === id && !reason}
        onOpenChange={open => setMenu(open ? id : '')}>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="sm" className="gap-0 px-0 disabled:opacity-100" disabled={!!reason}
            title={reason || '切换角色'} aria-label={label(id) + ' · ' + (reason || '切换角色')}>
            {avatar}<ChevronDown size={12} aria-hidden="true" className={reason ? 'opacity-30' : undefined} />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" aria-label={name + ' 的角色'}>
          {roles.map(role => {
            const selected = role === roleOf(room, id)
            const unavailable = role === '总控' && blocked(room.chair)
            return <DropdownMenuItem key={role} role="menuitemradio" aria-checked={selected}
              disabled={selected || !!unavailable} onSelect={() => role === '总控'
                ? setHandover({ id, before: snapshot(room) }) : change(id, role)}>
              {role}{selected && <Check size={14} />}{unavailable && '（总控执行中）'}
            </DropdownMenuItem>
          })}
        </DropdownMenuContent>
      </DropdownMenu> : avatar}
      <div className="flex min-w-0 flex-1 items-center gap-1">
        <strong className="truncate wb-title-md" title={name}>{name}</strong>
        <AccountBadge kind={member?.accountKind} />
      </div>
      <DegradedBadge degraded={member?.degraded} />
      {badge ? <Badge className="shrink-0" variant={badge.reason === 'unconfigured' ? 'warn' : 'neutral'}>{badge.label}</Badge>
        : member && <MemberStatusLabel member={member} />}
      {room && !room.archived && busy(member) &&
        <Button variant="ghost" size="sm" onClick={() => stop(id)} aria-label={'停止 ' + name}>停止</Button>}
    </li>
  }

  return <div className="grid min-w-0 gap-3 p-3">
    <section aria-label={room ? '房间成员' : '可选成员'} className="min-w-0 space-y-2">
      {error && <p role="alert" className="wb-caption text-danger">{error}</p>}
      {canUndo && <div role="status" className="flex items-center justify-between gap-1 wb-caption">
        <span className="break-all">{undo.message}</span>
        <Button size="sm" disabled={undo.affected.some(blocked)}
          onClick={() => void apply(undo.patch, undo.affected)}>撤销</Button>
      </div>}
      {groups.map(({ role, list }) => room && !list.length ? null : <div key={role}>
        <h3 className="wb-caption text-t2">{role} · {list.length}</h3>
        <ul className="divide-y divide-line">{list.map(row)}</ul>
      </div>)}
    </section>
    {room && handover && handover.before === snapshot(room) &&
      <Dialog label="交接总控" size="sm" onDismiss={() => setHandover(undefined)}>
        <DialogHeader>交接总控</DialogHeader>
        <DialogBody className="break-all">
          将总控交给 {label(handover.id)}？{label(room.chair)} 将转为策划并失去派单权。
          {busy(directory.get(room.chair)) && <p role="alert">原总控执行中，结束后可交接</p>}
        </DialogBody>
        <DialogFooter>
          <Button onClick={() => setHandover(undefined)}>取消</Button>
          <Button variant="primary" disabled={!!blocked(room.chair) || !!blocked(handover.id) || !isMemberEligible(directory.get(handover.id))}
            onClick={() => { setHandover(undefined); change(handover.id, '总控') }}>确认交接</Button>
        </DialogFooter>
      </Dialog>}
  </div>
}
