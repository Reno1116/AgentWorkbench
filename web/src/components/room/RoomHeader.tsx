import { useState } from 'react'
import type { Member, MemberOverride, Room } from '../../types'
import { formatCount } from '../../lib/format'
import { Icon } from '../Icon'
import { AccountBadge, Avatar, DegradedBadge, memberName } from '../Identity'
import { ModelEffortFields } from '../panels/SettingsDialog'
import { Button } from '../ui/button'
import { Dialog } from '../ui/dialog'

const defaultOverride = { model: '', effort: '' }

export function RoomHeader({ room, chair, members, running, runningMembers, awaiting, onSettings, onMembers, onUpdateMemberModel }: {
  room: Room; chair?: Member; running: boolean; runningMembers: Member[]; awaiting: boolean
  members: Member[]; onUpdateMemberModel: (id: string, value: MemberOverride) => Promise<void>
  onSettings: () => void; onMembers: () => void
}) {
  const [modelsOpen, setModelsOpen] = useState(false)
  const [pending, setPending] = useState<{ id: string; value: MemberOverride }>()
  const [error, setError] = useState('')
  const state = room.archived ? '已归档' : running ? '接力运行中' : awaiting ? '等待确认' : '空闲'
  const status = [state, ...runningMembers.map(member => memberName(member))].join(' · ')
  const chairName = memberName(chair, room.chair)
  const hasOverride = Object.values(room.memberModels ?? {}).some(value => value.model || value.effort)

  async function changeModel(member: Member, value: MemberOverride) {
    const existing = room.memberModels?.[member.id] ?? defaultOverride
    if (pending || room.archived || (value.model === existing.model && value.effort === existing.effort)) return
    setError('')
    setPending({ id: member.id, value })
    try {
      await onUpdateMemberModel(member.id, value)
    } catch (error) {
      setError(error instanceof Error ? error.message : '模型切换失败，请重试')
    } finally { setPending(undefined) }
  }

  const closeModels = () => { if (!pending) setModelsOpen(false) }
  return <header className="conversation-heading room-status-bar">
    <div className="reading-width flex min-h-8 items-center gap-2 wb-caption text-t2">
      <span className="shrink-0">{formatCount(room.memberIds.length)} 名成员</span>
      <span className="min-w-0 truncate" title={chairName}>总控 {chairName} <AccountBadge kind={chair?.accountKind} /></span>
      <DegradedBadge degraded={chair?.degraded} />
      <Button size="sm" variant="ghost" className="ml-auto min-w-0 shrink" aria-controls="workbench-inspector"
        aria-label={running ? `${status}，查看成员或停止` : `${status}，查看成员`} title={status} onClick={onMembers}>
        <i aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${running ? 'bg-ok' : awaiting ? 'bg-warn' : 'bg-t3'}`} />
        <span role="status" className="truncate wb-caption">{status}</span>
      </Button>
      <Button size="sm" variant="ghost" className="shrink-0" disabled={room.archived} aria-haspopup="dialog"
        aria-label={hasOverride ? '模型，已有房间覆盖' : '模型'} onClick={() => { setError(''); setModelsOpen(true) }}>
        模型{hasOverride && <i aria-hidden="true" className="size-1.5 rounded-full bg-t3" />}
      </Button>
      {room.discussion && <span className="min-w-0 truncate">互相讨论 · {room.discussionMaxRounds ?? 3}轮</span>}
      <Button size="sm" variant="ghost" className="shrink-0" onClick={onSettings}><Icon name="settings" size={15} />房间设置</Button>
    </div>
    {modelsOpen && <Dialog label="房间模型" size="md" onDismiss={closeModels}>
      <div className="grid gap-2 p-4">
        <div className="flex items-center justify-between gap-2">
          <h2 className="wb-title-lg">房间模型</h2>
          <Button type="button" size="sm" variant="ghost" disabled={Boolean(pending)} onClick={closeModels}>关闭</Button>
        </div>
        <div className="divide-y divide-line">
          {members.map(member => <div key={member.id} className="grid min-w-0 grid-cols-1 items-start gap-2 py-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
            <div className="flex min-h-8 min-w-0 items-center gap-2">
              <Avatar id={member.id} accountKind={member.accountKind} vendor={member.vendor} src={member.avatar} small />
              <span className="truncate wb-title-md" title={memberName(member)}>{memberName(member)}</span>
              <AccountBadge kind={member.accountKind} />
            </div>
            <div className="grid min-w-0 gap-1">
              <ModelEffortFields member={member}
                override={(pending?.id === member.id ? pending.value : room.memberModels?.[member.id]) ?? defaultOverride}
                disabled={room.archived || Boolean(pending)} confirmCustom defaultLabel="沿用全局设置"
                change={value => void changeModel(member, value)} />
            </div>
          </div>)}
        </div>
        {pending && <p role="status" className="wb-caption text-t2">正在保存模型…</p>}
        {error && <p role="alert" className="inline-error">{error}</p>}
      </div>
    </Dialog>}
  </header>
}
