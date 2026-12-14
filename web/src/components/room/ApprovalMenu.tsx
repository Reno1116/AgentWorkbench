import { Check, ChevronDown, Eye, FolderOpen, Shield, ShieldAlert } from 'lucide-react'
import { useState } from 'react'
import { AuthorizedRootsDialog } from './AuthorizedRootsDialog'
import type { Member, Room } from '../../types'
import { memberPermission, permissionPatch, roomMode, roomModes, type RoomMode } from '../../lib/roomPermissions'
import { memberName } from '../Identity'
import { Button } from '../ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../ui/dropdown-menu'

const icons = { read_only: Eye, auto: Shield, full: ShieldAlert }

export function ApprovalMenu({ members, room, token, busy, readOnce, setReadOnce, permissionsDisabled, changePermissions }: {
  members: Member[]
  token: string
  busy: boolean
  readOnce: boolean
  setReadOnce: (value: boolean) => void
  room: Room
  permissionsDisabled: boolean
  changePermissions: (patch: Pick<Room, 'allowMemberWrite' | 'approvalTier' | 'authorizedRoots'>) => Promise<void>
}) {
  const [manage, setManage] = useState(false)
  const current = roomMode(room)
  const ApprovalIcon = room.discussion || readOnce ? Eye : icons[current]
  const title = readOnce ? '仅本条只读' : room.discussion ? '讨论只读' : roomModes[current].label
  const label = `房间权限：${roomModes[current].label}${title !== roomModes[current].label ? '，' + title : ''}，点击切换`
  const roots = room.authorizedRoots ?? []
  return <><DropdownMenu modal={false}>
    <DropdownMenuTrigger asChild>
      <Button variant="ghost" className="gap-1 px-1" disabled={permissionsDisabled} aria-label={label} title={label}>
        <ApprovalIcon aria-hidden="true" size={15} strokeWidth={1.6} className={readOnce || room.discussion || current === 'read_only' ? 'text-accent' : current === 'full' ? 'text-warn' : 'text-ok'} />
        <span className="wb-caption">{title}</span>
        <ChevronDown aria-hidden="true" size={12} />
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent side="top" align="end" sideOffset={8} className="w-72 p-1.5">
      <div className="px-2 py-1 wb-caption font-medium text-t2">房间权限</div>
      {room.discussion && <p className="px-2 pb-1 wb-caption text-warn">策划讨论保持只读。可在房间设置中关闭「互相讨论」。</p>}
      {(Object.keys(roomModes) as RoomMode[]).map(mode => {
        const option = roomModes[mode]
        const OptionIcon = icons[mode]
        const selected = mode === current
        return <DropdownMenuItem key={mode} role="menuitemradio" aria-checked={selected}
          className="items-start gap-2.5 rounded-sm px-2 py-2"
          onSelect={() => {
            if (!selected) void changePermissions(permissionPatch(mode))
          }}>
          <OptionIcon size={16} strokeWidth={1.6} className={`mt-0.5 shrink-0 ${mode === 'full' ? 'text-warn' : 'text-t2'}`} />
          <div className="min-w-0 flex-1">
            <div className="wb-body font-medium text-t1">{option.label}</div>
            <div className="wb-caption text-t2">{option.description}</div>
            {mode === 'full' && roots.length > 0 && <div className="wb-caption text-warn">
              包含 {roots.length} 个额外授权目录，可直接读写。
            </div>}
          </div>
          <Check size={15} strokeWidth={1.75} className={`mt-0.5 shrink-0 text-accent ${selected ? 'opacity-100' : 'opacity-0'}`} />
        </DropdownMenuItem>
      })}
      {(!room.discussion && current !== 'read_only' || readOnce) && <DropdownMenuItem role="menuitemcheckbox" aria-checked={readOnce}
        disabled={busy && !readOnce} onSelect={() => setReadOnce(!readOnce)}>
        <Eye size={15} />仅本条只读
        <span className="ml-auto wb-caption text-t2">{busy ? readOnce ? '取消后可插话' : '空闲时可用' : '发送后恢复'}</span>
        {readOnce && <Check size={15} className="text-accent" />}
      </DropdownMenuItem>}
      {(current === 'full' || roots.length > 0) && <DropdownMenuItem disabled={busy} onSelect={() => setManage(true)}>
        <FolderOpen size={15} />管理已授权目录
        <span className="ml-auto wb-caption text-t2">{busy ? '空闲时可用' : `${roots.length} 个`}</span>
      </DropdownMenuItem>}
      <section aria-label="成员能力" className="mt-1 grid gap-1 border-t border-line px-2 py-2 wb-caption text-t2">
        <h3 className="font-medium">成员能力</h3>
        {members.map(member => <div className="flex justify-between gap-2" key={member.id}>
          <span className="truncate text-t1">{memberName(member, member.id)}</span>
          <span className="shrink-0">{readOnce && member.available ? '仅本条只读' : memberPermission(room, member)}</span>
        </div>)}
      </section>
    </DropdownMenuContent>
  </DropdownMenu>
  {manage && <AuthorizedRootsDialog room={room} token={token} disabled={busy || permissionsDisabled}
    save={authorizedRoots => changePermissions({ authorizedRoots })} close={() => setManage(false)} />}</>
}
