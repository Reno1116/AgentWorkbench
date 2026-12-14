import { ChevronRight, GitPullRequest, PanelLeft, Settings, Users } from 'lucide-react'
import type { MouseEvent } from 'react'
import { useDesktopUpdate } from '../../lib/desktop-update'
import { cn } from '@/lib/cn'
import { Badge } from '../ui/badge'
import { Button } from '../ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'

export type DrawerView = 'rooms' | 'members' | 'changes'

const connections = {
  online: ['已连接', 'bg-ok'],
  offline: ['连接失败', 'bg-danger'],
  connecting: ['连接中', 'bg-warn'],
  reconnecting: ['重新连接中', 'bg-warn'],
}

export function Toolbar({ project, room, connection, memberCount, running, pendingCount, drawer, onDrawer, onSettings, settingsAvailable }: {
  project: string; room: string; connection: keyof typeof connections; memberCount: number; running: boolean; pendingCount: number
  drawer: DrawerView | null; onDrawer: (view: DrawerView, event: MouseEvent<HTMLButtonElement>) => void
  onSettings: () => void; settingsAvailable: boolean
}) {
  const update = useDesktopUpdate()
  const available = update && (update.behind > 0 || update.canApply)
  const [status, dot] = connections[connection]
  return <header className="flex h-11 min-w-0 items-center justify-between gap-2 border-b border-line bg-win px-3">
    <div className="flex min-w-0 items-center gap-1">
      <Button variant="ghost" size="icon" className="min-[1100px]:hidden" aria-label="会话列表"
        aria-controls="workbench-sidebar" aria-expanded={drawer === 'rooms'} onClick={event => onDrawer('rooms', event)}>
        <PanelLeft size={15} strokeWidth={1.5} />
      </Button>
      <div className="flex min-w-0 items-center gap-1 wb-title-md">
        <span className="max-w-[50%] truncate text-t2" title={project}>{project}</span>
        <ChevronRight size={15} strokeWidth={1.5} className="text-t3" aria-hidden="true" />
        <span className="truncate" title={room}>{room}</span>
      </div>
    </div>
    <div className="flex shrink-0 items-center gap-1">
      <Tooltip>
        <TooltipTrigger asChild><span role="status" aria-label={status} className="grid size-6 place-items-center">
          <i aria-hidden="true" className={cn('size-1.5 rounded-full', dot)} />
        </span></TooltipTrigger>
        <TooltipContent>{status}</TooltipContent>
      </Tooltip>
      <Button variant="ghost" aria-label={`成员，${memberCount} 名成员${running ? '，运行中' : ''}`} aria-controls="workbench-inspector"
        aria-expanded={drawer === 'members'} onClick={event => onDrawer('members', event)}>
        <Users size={15} strokeWidth={1.5} /><span className="hidden min-[440px]:inline">成员</span>
        <Badge>{memberCount}</Badge>{running && <i aria-hidden="true" className="size-1.5 rounded-full bg-ok" />}
      </Button>
      <Button variant="ghost" aria-label={`待办/改动，${pendingCount} 项待处理`} aria-controls="workbench-inspector"
        aria-expanded={drawer === 'changes'} onClick={event => onDrawer('changes', event)}>
        <GitPullRequest size={15} strokeWidth={1.5} /><span className="hidden min-[440px]:inline">待办/改动</span>
        {pendingCount > 0 && <Badge variant="danger"><i aria-hidden="true" className="mr-1 size-1.5 rounded-full bg-danger" />{pendingCount}</Badge>}
      </Button>
      <Button variant="ghost" aria-label="设置" aria-description={available ? "有可用更新" : undefined} onClick={onSettings} disabled={!settingsAvailable}>
        <Settings size={15} strokeWidth={1.5} /><span className="hidden min-[440px]:inline">设置</span>
        {available && <i aria-hidden="true" className="size-1.5 rounded-full bg-danger" />}
      </Button>
    </div>
  </header>
}
