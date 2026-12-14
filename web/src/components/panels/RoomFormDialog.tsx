import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { X, Trash2 } from 'lucide-react'
import type { Member, MemberTombstone, Project, Room, RoomFormFields, RoomRoster, RoomSwitches, RoomTemplate, RosterSeat, Settings } from '../../types'
import { filterEligible, isMemberEligible, memberBadgeState, reasonLabels, resolveChair } from '../../lib/memberEligibility'
import { AccountBadge, Avatar, memberName, statusText } from '../Identity'
import { Badge } from '../ui/badge'
import { Button } from '../ui/button'
import { Card } from '../ui/card'
import { Dialog } from '../ui/dialog'
import { Input } from '../ui/input'
import { Switch } from '../ui/switch'
import { Select } from '../ui/select'
import { permissionPatch, roomModes, type RoomMode } from '../../lib/roomPermissions'

const templateDescriptions: Record<string, string> = {
  'teamily-v1': '多角色协作，配备专门的执行席',
  'light-discuss': '小组讨论与方案梳理',
  'review-room': '方案或改动评审',
}

export function RosterFields({ members, roster, change, disabled, label = '选择成员', chairLabel = '总控', minMembers = 2, seats, onSeatChange, existingMemberIds, tombstones }: {
  members: Member[]; roster: RoomRoster; change: (value: RoomRoster) => void; disabled: boolean; label?: string; chairLabel?: string; minMembers?: number
  seats?: Record<string, RosterSeat>; onSeatChange?: (id: string, tier: 1 | 2) => void
  existingMemberIds?: string[]; tombstones?: Record<string, MemberTombstone>
}) {
  const { memberIds, chair } = roster
  const memberLimit = 8
  const directory = new Map(members.map(member => [member.id, member]))
  const visibleIds = new Set(members.map(member => member.id))
  for (const id of existingMemberIds ?? []) {
    if (memberIds.includes(id)) visibleIds.add(id)
  }
  const labelFor = (id: string) => memberName(directory.get(id), tombstones?.[id]?.label ?? id)
  function toggle(id: string) {
    const next = memberIds.includes(id) ? memberIds.filter(item => item !== id) : [...memberIds, id]
    change({ memberIds: next, chair: resolveChair(next, chair) })
  }
  return <>
    <fieldset className="min-w-0" disabled={disabled}><legend className="mb-1 wb-caption text-t2">{label}（{memberIds.length} / {memberLimit}，至少 {minMembers} 名）</legend>
      <div className="divide-y divide-line">{[...visibleIds].map(id => {
        const member = directory.get(id)
        const selected = memberIds.includes(id)
        const isChair = selected && id === chair
        const tier = seats?.[id]?.tier === 2 ? 2 : 1
        const badge = memberBadgeState(member)
        const name = labelFor(id)
        return <div className={`flex min-h-7 items-center gap-2 py-1${member ? '' : ' text-t2'}`} key={id}>
          <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
            <input type="checkbox" className="shrink-0 accent-accent" checked={selected} disabled={memberIds.length >= memberLimit && !selected} onChange={() => toggle(id)} />
            <Avatar id={id} accountKind={member?.accountKind} vendor={member?.vendor} src={member?.avatar} small />
            <span className="min-w-0 truncate" title={name}>{name}</span><AccountBadge kind={member?.accountKind} />
            {badge ? <Badge className="ml-auto shrink-0" variant={badge.reason === 'unconfigured' ? 'warn' : 'neutral'}>{badge.label}</Badge>
              : member && <small className="ml-auto shrink-0 wb-caption text-t2" title={member.detail}>{statusText[member.status]}</small>}
          </label>
          {selected && onSeatChange && (isChair
            ? <span className="shrink-0 wb-caption text-t2">总控</span>
            : <select className="wb-select h-6 w-auto shrink-0 wb-caption" aria-label={`${name} 角色`} value={tier} disabled={disabled}
                onChange={event => onSeatChange(id, event.target.value === '2' ? 2 : 1)}>
                <option value="1">策划</option>
                <option value="2">开发</option>
              </select>)}
        </div>
      })}</div>
    </fieldset>
    <label className="grid gap-1 wb-caption text-t2">{chairLabel}<select className="wb-select" value={chair} onChange={event => change({ memberIds, chair: event.target.value })} required disabled={disabled}>
      {!memberIds.length && <option value="">请先选择成员</option>}
      {memberIds.map(id => <option value={id} key={id}>{labelFor(id)}</option>)}
    </select></label>
  </>
}

type LegacySwitches = Pick<RoomSwitches, 'autoStart' | 'onlyChairReads'>

export function RelaySwitches({ value, change, disabled, prefix = '' }: {
  value: LegacySwitches; change: (key: keyof LegacySwitches, checked: boolean) => void; disabled: boolean; prefix?: string
}) {
  return <div className="divide-y divide-line">
    <FlowSwitch label={prefix + '自动开干'} checked={value.autoStart ?? false} disabled={disabled} change={checked => change('autoStart', checked)} />
    <FlowSwitch label={prefix + '仅主控读'} checked={value.onlyChairReads ?? false} disabled={disabled} change={checked => change('onlyChairReads', checked)} />
  </div>
}

function FlowSwitch({ label, checked = false, disabled, change }: {
  label: string; checked?: boolean; disabled: boolean; change?: (checked: boolean) => void
}) {
  const id = useId()
  return <div className="flex min-h-7 items-center justify-between gap-2">
    <label htmlFor={id} className={disabled ? 'text-t2' : undefined}>{label}</label>
    <Switch id={id} checked={checked} disabled={disabled} onCheckedChange={change} />
  </div>
}

export function RoomFormDialog({ channelsOpen, openChannels, projects, project, members, room, defaults, templates = [], tombstones, submit, archive, deleteRoom, close, flowLocked, flowError, onFlowChange }: {
  channelsOpen: boolean
  openChannels: () => void
  projects: Project[]; project?: Project; members: Member[]; room?: Room; defaults: Settings; templates?: RoomTemplate[]
  tombstones?: Record<string, MemberTombstone>
  submit: (body: RoomFormFields) => Promise<void>
  flowLocked: boolean; flowError: string; onFlowChange: (patch: RoomSwitches) => void
  archive: (value: boolean) => Promise<void>; deleteRoom: (room: Room) => void; close: () => void
}) {
  const [title, setTitle] = useState(room?.title ?? '')
  const [mode, setMode] = useState<RoomMode>('full')
  const [selectedProject, setProject] = useState(project?.id ?? projects[0]?.id ?? '')
  function preparePreset(next?: RoomTemplate) {
    const { kept, skipped } = filterEligible(next?.memberIds ?? defaults.defaultMemberIds, members, tombstones)
    return { roster: { memberIds: kept, chair: resolveChair(kept, next?.chair ?? defaults.defaultChair) }, skipped }
  }
  const memberArea = useRef<HTMLDivElement>(null)
  const configureButton = useRef<HTMLButtonElement>(null)
  const wasOpen = useRef(false)
  useEffect(() => {
    if (wasOpen.current && !channelsOpen) {
      const target = configureButton.current ?? memberArea.current?.querySelector<HTMLInputElement>('input[type="checkbox"]:enabled')
      target?.focus()
    }
    wasOpen.current = channelsOpen
  }, [channelsOpen])
  const [template, setTemplate] = useState<RoomTemplate>()
  const preset = room
    ? { roster: { memberIds: room.memberIds, chair: room.chair }, skipped: [] }
    : preparePreset(template)
  const [showSkipped, setShowSkipped] = useState(true)
  const [selection, setRoster] = useState<RoomRoster>(preset.roster)
  const kept = room ? selection.memberIds : filterEligible(selection.memberIds, members).kept
  const roster = room ? selection : { memberIds: kept, chair: resolveChair(kept, selection.chair) }
  const [seats, setSeats] = useState<Record<string, RosterSeat>>(() => room?.roster ? { ...room.roster } : {})
  const [switches, setSwitches] = useState<RoomSwitches>({
    autoStart: defaults.autoStart ?? false, onlyChairReads: defaults.onlyChairReads ?? false,
    autoReview: true, autoMerge: false, discussion: false, discussionMaxRounds: 3,
  })
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const minMembers = template || room?.templateId ? 1 : 2

  function chooseTemplate(id: string) {
    const next = templates.find(item => item.id === id)
    setTemplate(next)
    if (!title.trim() || title === template?.label) setTitle(next?.label ?? '')
    const prepared = preparePreset(next)
    setShowSkipped(true)
    setRoster(prepared.roster)
    setSeats(next?.roster ? { ...next.roster } : {})
    setSwitches({
      autoStart: next?.autoStart ?? defaults.autoStart ?? false, onlyChairReads: next?.onlyChairReads ?? defaults.onlyChairReads ?? false,
      autoReview: next?.autoReview ?? true, autoMerge: next?.autoMerge ?? false,
      discussion: next?.discussion ?? false, discussionMaxRounds: next?.discussionMaxRounds ?? 3,
    })
  }

  function updateSeat(id: string, tier: 1 | 2) {
    setSeats(current => {
      const existing = current[id]
      if (tier === 2) return { ...current, [id]: { ...existing, tier: 2, alwaysReply: false, canDispatch: false } }
      return { ...current, [id]: { ...existing, tier: 1, alwaysReply: id === roster.chair } }
    })
  }

  function handleRosterChange(next: RoomRoster) {
    setRoster(next)
    setSeats(current => {
      const updated: Record<string, RosterSeat> = { ...current }
      for (const id of next.memberIds) {
        if (!updated[id]) updated[id] = { tier: 1, alwaysReply: id === next.chair, canDispatch: id === next.chair }
      }
      if (next.chair) updated[next.chair] = { ...updated[next.chair], tier: 1, alwaysReply: true, canDispatch: true }
      return updated
    })
  }

  async function action(run: () => Promise<void>) {
    setPending(true)
    setError('')
    try { await run() }
    catch (error) { setError(error instanceof Error ? error.message : '保存失败') }
    finally { setPending(false) }
  }

  function handleSubmit(event: FormEvent) {
    event.preventDefault()
    if (pending || roster.memberIds.length < minMembers) return
    const nextRoster: Record<string, RosterSeat> = {}
    for (const id of roster.memberIds) {
      const base = seats[id] ?? (room?.roster ?? template?.roster)?.[id]
      if (id === roster.chair) {
        nextRoster[id] = { ...base, tier: 1, alwaysReply: true, canDispatch: true }
      } else if (base?.tier === 2) {
        nextRoster[id] = { ...base, tier: 2, alwaysReply: false, canDispatch: false }
      } else {
        nextRoster[id] = { ...base, tier: 1, alwaysReply: false }
      }
    }
    void action(() => submit({
      title, project: selectedProject, ...roster, roster: nextRoster,
      ...(!room && { ...switches, ...permissionPatch(mode), templateId: template?.id, maxRelay: template?.maxRelay, dailyBudget: template?.dailyBudget ?? defaults.dailyBudget }),
    }))
  }

  const flow = room ?? switches
  const flowDisabled = pending || Boolean(room && flowLocked)
  const changeFlow = room ? onFlowChange : (patch: RoomSwitches) =>
    setSwitches(current => ({ ...current, ...patch }))
  const heading = room ? '房间设置' : '新建房间'
  const { memberIds: previewIds, chair: previewChair } = preset.roster
  const candidates = members.filter(member => isMemberEligible(member)
    || (room?.memberIds.includes(member.id) && roster.memberIds.includes(member.id)))

  return <Dialog label={heading} onDismiss={() => { if (!pending) close() }} size="md">
    <form className="grid grid-cols-1 gap-4 p-4 wrap-anywhere" onSubmit={handleSubmit}>
      <header className="flex items-center justify-between gap-2">
        <h2 className="wb-title-lg">{heading}</h2>
        <Button variant="ghost" size="icon" aria-label="关闭" onClick={close} disabled={pending}><X size={15} strokeWidth={1.5} /></Button>
      </header>
      {showSkipped && !!preset.skipped.length && <div className="flex items-center gap-2 rounded-sm border border-line px-2 py-1 text-warn">
        <p role="status" className="min-w-0 flex-1 wb-caption wrap-anywhere">
          已跳过：{preset.skipped.map(({ label, reason }) => `${label}（${reasonLabels[reason]}）`).join('、')}
        </p>
        <Button variant="ghost" size="icon" aria-label="关闭跳过提示" onClick={() => setShowSkipped(false)}><X size={15} strokeWidth={1.5} /></Button>
      </div>}
      {!room && <>
        <fieldset disabled={pending} className="min-w-0">
          <legend className="mb-2 wb-title-md">房间模板</legend>
          <div className="grid grid-cols-2 gap-2">
            {[{ id: '', label: '工作台默认配置' }, ...templates].map(item => {
              const selected = item.id === (template?.id ?? '')
              return <Card key={item.id} className={selected ? 'border-accent ring-1 ring-accent p-0' : 'p-0'}>
                <label className="relative flex min-h-8 cursor-pointer items-center px-2 wb-title-md">
                  <input className="peer sr-only" type="radio" name="room-template" value={item.id}
                    checked={selected} onChange={() => chooseTemplate(item.id)} />
                  <span className="absolute inset-0 rounded-lg peer-focus-visible:outline-2 peer-focus-visible:outline-accent" aria-hidden="true" />
                  {item.label}
                </label>
              </Card>
            })}
          </div>
          <div aria-live="polite" className="mt-2 grid gap-1 wb-caption text-t2">
            <p>{template ? template.description || templateDescriptions[template.id] || template.label : '使用工作台保存的成员和流程设置'}</p>
            <ul className="flex flex-wrap gap-x-3 gap-y-1">
              {previewIds.map(id => {
                const member = members.find(member => member.id === id)
                return <li className="flex min-w-0 items-center gap-1" key={id}>
                  <Avatar id={id} accountKind={member?.accountKind} vendor={member?.vendor} src={member?.avatar} small />
                  <span className="truncate">{memberName(member, id)}</span><AccountBadge kind={member?.accountKind} />
                  <span className="shrink-0">· {id === previewChair ? '总控' : template?.roster?.[id]?.tier === 2 ? '开发' : '策划'}</span>
                </li>
              })}
            </ul>
          </div>
        </fieldset>
        <div className="grid min-w-0 grid-cols-2 gap-2">
          <label className="grid min-w-0 grid-cols-1 gap-1 wb-caption text-t2">房间名称
            <Input className="min-w-0 w-full" autoFocus required maxLength={120} value={title} disabled={pending} onChange={event => setTitle(event.target.value)} placeholder="例如：方案会诊" />
          </label>
          <label className="grid min-w-0 grid-cols-1 gap-1 wb-caption text-t2">工作区
            <select className="wb-select min-w-0 w-full truncate" value={selectedProject} disabled={pending} onChange={event => setProject(event.target.value)} required>
              {projects.map(project => <option value={project.id} key={project.id}>{project.label}</option>)}
            </select>
          </label>
        </div>
        <div className="grid gap-1">
          <label className="flex items-center justify-between gap-2 wb-title-md">房间权限
            <Select className="w-auto" disabled={pending} value={mode} aria-describedby="room-mode-help"
              onChange={event => setMode(event.target.value as RoomMode)}>
              {Object.entries(roomModes).map(([value, option]) => <option key={value} value={value}>{option.label}</option>)}
            </Select>
          </label>
          <p id="room-mode-help" className="wb-caption text-t2">{roomModes[mode].description}</p>
        </div>
      </>}
      <div ref={memberArea} role="group" aria-label="房间成员" className="grid min-w-0 grid-cols-1 gap-4">
        {!room && candidates.length < minMembers && <div className="flex items-center gap-1 rounded-sm border border-line px-1.5 py-1">
          <p role="status" className="min-w-0 flex-1 wb-caption text-warn wrap-anywhere">
            可选 {candidates.length} 名，还缺 {minMembers - candidates.length} 名
            <span className="block">停用或未配置不可选</span>
          </p>
          <Button ref={configureButton} className="shrink-0" size="sm" disabled={pending} onClick={event => {
            event.currentTarget.focus()
            openChannels()
          }}>配置模型渠道</Button>
        </div>}
        <RosterFields members={candidates} roster={roster} change={handleRosterChange} disabled={pending} minMembers={minMembers} seats={seats}
          onSeatChange={updateSeat} existingMemberIds={room?.memberIds} tombstones={tombstones} />
      </div>
      <fieldset className="min-w-0 border-t border-line pt-1">
        <legend className="pr-2 wb-title-md">流程</legend>
        <div className="divide-y divide-line">
          <div className="flex flex-wrap items-center justify-between gap-x-4">
            <FlowSwitch label="互相讨论" checked={flow.discussion} disabled={flowDisabled} change={discussion => changeFlow({ discussion })} />
            <label className="flex items-center gap-2 wb-caption text-t2">讨论轮数上限
              <select className="wb-select h-7 w-auto" value={flow.discussionMaxRounds ?? 3} disabled={flowDisabled}
                onChange={event => changeFlow({ discussionMaxRounds: Number(event.target.value) })}>
                {[1, 2, 3, 4, 5, 6].map(rounds => <option key={rounds} value={rounds}>{rounds} 轮</option>)}
              </select>
            </label>
          </div>
          {flow.discussion && <p className="py-1 wb-caption text-warn">互相讨论期间，策划席保持只读。关闭后恢复房间权限。</p>}
          <FlowSwitch label="自动审核" checked={flow.autoReview} disabled={pending || Boolean(room?.archived)} change={autoReview => changeFlow({ autoReview })} />
          <FlowSwitch label="审核通过自动落地" checked={flow.autoMerge} disabled={flowDisabled} change={autoMerge => changeFlow({ autoMerge })} />
        </div>
        {flowError && <p role="alert" className="wb-caption text-danger">{flowError}</p>}
      </fieldset>
      {error && <p role="alert" className="wb-caption text-danger">{error}</p>}
      <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-line pt-3">
        {room && <>
          <Button variant="ghost" disabled={pending} onClick={() => void action(() => archive(!room.archived))}>{room.archived ? '恢复房间' : '归档房间'}</Button>
          <Button variant="danger" className="mr-auto" disabled={pending} onClick={() => deleteRoom(room)}><Trash2 size={15} strokeWidth={1.5} />删除房间</Button>
        </>}
        <Button disabled={pending} onClick={close}>取消</Button>
        <Button variant="primary" size="lg" type="submit" disabled={pending || roster.memberIds.length < minMembers || (!room && (!title.trim() || !selectedProject))}>
          {pending ? '保存中' : room ? '保存' : `确认${roomModes[mode].label}并创建房间`}
        </Button>
      </footer>
    </form>
  </Dialog>
}
