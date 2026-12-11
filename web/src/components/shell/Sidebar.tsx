import { Archive, ChevronRight, ChevronsDownUp, ExternalLink, Folder, FolderPlus, History, Lock, MessageSquare, MoreVertical, Plus, Search, X } from 'lucide-react'
import { useEffect, useId, useRef, type ReactNode } from 'react'
import antumiLicense from '../../assets/antumi-license.json?url'
import { cn } from '@/lib/cn'
import { time, type HistorySummary, type Project, type Room } from '../../types'
import { Button } from '../ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../ui/dropdown-menu'
import { EmptyState } from '../ui/empty-state'
import { Input } from '../ui/input'
import { Segmented } from '../ui/segmented'
import { Skeleton } from '../ui/skeleton'

type View = 'rooms' | 'history'
const views = [{ value: 'rooms', label: '协作房间' }, { value: 'history', label: '历史记录' }] as const
const selectedStyle = 'relative bg-active text-t1 before:absolute before:inset-y-1 before:left-0 before:w-0.5 before:rounded-full before:bg-accent'
const rowStyle = 'w-full min-w-0 justify-start text-left'

function RoomRow({ room, selected, disabled, choose, archive, remove }: {
  room: Room; selected: boolean; disabled: boolean; choose: () => void; archive: () => void; remove: (trigger: HTMLButtonElement | null) => void
}) {
  const trigger = useRef<HTMLButtonElement>(null)
  const Icon = room.archived ? Lock : MessageSquare
  return <li className={cn('wb-room-row flex h-7 min-w-0 items-center rounded-sm hover:bg-hover', selected && selectedStyle)}>
    <Button variant="ghost" className={cn(rowStyle, 'w-auto flex-1 hover:bg-transparent', selected && 'text-t1')}
      aria-current={selected ? 'page' : undefined} title={room.title} onClick={choose}>
      <Icon size={15} strokeWidth={1.5} className="shrink-0" /><span className="truncate">{room.title}</span>
    </Button>
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button ref={trigger} variant="ghost" size="icon" aria-label={`操作 ${room.title}`} className="wb-room-menu">
          <MoreVertical size={15} strokeWidth={1.5} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem disabled={disabled} onSelect={archive}><Archive size={15} strokeWidth={1.5} />{room.archived ? '取消归档' : '归档'}</DropdownMenuItem>
        <DropdownMenuItem disabled={disabled} className="text-danger" onSelect={() => remove(trigger.current)}>删除房间</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  </li>
}

function WorkspaceNode({ project, rooms, selection, selected, expanded, toggle, select, newRoom, canCreate, row }: {
  project: Project; rooms: Room[]; selection?: string; selected: boolean; expanded: boolean
  toggle: () => void; select: () => void; newRoom: () => void; canCreate: boolean; row: (room: Room) => ReactNode
}) {
  const listId = useId()
  const current = rooms.filter(room => !room.archived)
  const archived = rooms.filter(room => room.archived)
  const archivedGroup = useRef<HTMLDetailsElement>(null)
  const selectedArchived = archived.some(room => room.id === selection)
  useEffect(() => {
    if (selectedArchived && archivedGroup.current) archivedGroup.current.open = true
  }, [expanded, selectedArchived, selection])

  return <li className="min-w-0">
    <div className={cn('group flex min-w-0 items-center rounded-sm hover:bg-hover', selected && selectedStyle)}>
      <Button variant="ghost" size="icon" aria-expanded={expanded} aria-controls={listId}
        aria-label={`${expanded ? '收起' : '展开'} ${project.label}`} onClick={toggle}>
        <ChevronRight size={15} strokeWidth={1.5} className={expanded ? 'rotate-90' : undefined} />
      </Button>
      <Button variant="ghost" className={cn(rowStyle, 'w-auto flex-1 px-1', selected && 'text-t1')}
        title={project.root} aria-current={selected ? 'true' : undefined} onClick={select}>
        <Folder size={15} strokeWidth={1.5} className="shrink-0" /><span className="truncate">{project.label}</span>
      </Button>
      <Button variant="ghost" size="icon" aria-label={`在 ${project.label} 新建房间`} title={`在 ${project.label} 新建房间`}
        className={cn(!selected && '[@media(hover:hover)]:opacity-0 group-hover:opacity-100 group-focus-within:opacity-100')}
        disabled={!canCreate} onClick={newRoom}>
        <Plus size={15} strokeWidth={1.5} />
      </Button>
    </div>
    <div id={listId} hidden={!expanded} className="min-w-0 pl-4">
      {expanded && <>
        {current.length > 0 && <ul>{current.map(row)}</ul>}
        {archived.length > 0 && <details ref={archivedGroup}>
          <summary className="cursor-pointer rounded-sm px-2 py-1 wb-caption text-t2 hover:bg-hover">已归档 ({archived.length})</summary>
          <ul>{archived.map(row)}</ul>
        </details>}
        {rooms.length === 0 && <div className="flex flex-wrap items-center gap-x-1 px-2 wb-caption text-t3">
          暂无房间<Button variant="ghost" size="sm" disabled={!canCreate} onClick={newRoom}>新建房间</Button>
        </div>}
      </>}
    </div>
  </li>
}

export function Sidebar({ projects, project, selectProject, expanded, toggleProject, collapseAll, newWorkspace, workspaceReady, picking, rooms, selection, mode, choose, newRoom, canCreate, onDelete, onArchive,
  archiving, history, query, setQuery, error, hasCachedData, loading, retry, close }: {
  projects: Project[]; project?: Project; selectProject: (project: Project) => void
  expanded: string[]; toggleProject: (id: string) => void; collapseAll: () => void
  newWorkspace: () => void; workspaceReady: boolean; picking: boolean
  rooms: Room[]; selection?: string; mode: View; choose: (view: View, id?: string) => void
  newRoom: (project: Project) => void; canCreate: boolean; onDelete: (room: Room, trigger: HTMLButtonElement | null) => void
  onArchive: (room: Room) => void; archiving?: string
  history: HistorySummary[]; query: string; setQuery: (query: string) => void; error?: string; hasCachedData: boolean; loading: boolean; retry: () => void; close?: () => void
}) {
  const blockingError = Boolean(error && !hasCachedData)
  const blockingLoad = !error && loading && !hasCachedData
  const roomsByProject = new Map<string, Room[]>()
  for (const room of rooms) {
    const group = roomsByProject.get(room.project)
    if (group) group.push(room)
    else roomsByProject.set(room.project, [room])
  }
  const filtered = history.filter(item => [item.title, item.caller, item.workerLabel, item.project, item.preview]
    .join(' ').toLowerCase().includes(query.trim().toLowerCase()))
  const row = (room: Room) => <RoomRow key={room.id} room={room} selected={selection === room.id} disabled={Boolean(archiving)}
    choose={() => choose('rooms', room.id)} archive={() => onArchive(room)} remove={trigger => onDelete(room, trigger)} />

  return <nav aria-label="工作区与会话" className="flex h-full min-h-0 flex-col gap-2 p-3">
    <div className="flex min-w-0 items-center gap-1">
      <h2 className="min-w-0 flex-1 wb-title-sm text-t1">工作区</h2>
      <Button variant="ghost" size="icon" aria-label="全部折叠" title="全部折叠" onClick={collapseAll}>
        <ChevronsDownUp size={15} strokeWidth={1.5} />
      </Button>
      <Button variant="ghost" size="icon" aria-label="新建工作区" title={picking ? '等待系统窗口…' : '新建工作区'}
        disabled={!workspaceReady || picking} onClick={newWorkspace}>
        <FolderPlus size={15} strokeWidth={1.5} />
      </Button>
      {close && <Button variant="ghost" size="icon" aria-label="关闭会话列表" data-drawer-focus onClick={close}><X size={15} strokeWidth={1.5} /></Button>}
    </div>

    <Segmented label="会话类型" value={mode} options={views} onChange={choose} />
    {mode === 'history' && <label className="relative block">
      <Search size={15} strokeWidth={1.5} className="pointer-events-none absolute top-2 left-2 text-t3" />
      <Input className="pl-7" aria-label="搜索历史记录" placeholder="搜索历史记录" value={query} onChange={event => setQuery(event.target.value)} />
    </label>}

    {error && hasCachedData && <div role="alert" className="flex shrink-0 items-center gap-1 rounded-sm border border-line px-2 py-1 wb-caption text-danger">
      <span className="min-w-0 flex-1 truncate" title={error}>{error}</span>
      <Button variant="ghost" size="sm" onClick={retry}>重试</Button>
    </div>}
    <div className="min-h-0 flex-1 overflow-y-auto px-1">
      {blockingError && <EmptyState variant="error" description={error} action={{ label: '重试', onClick: retry }} />}
      {blockingLoad && <div role="status" aria-label="正在加载" className="grid gap-2 py-2">
        <Skeleton className="h-7" /><Skeleton className="h-7" />
      </div>}
      {!blockingError && !blockingLoad && (mode === 'rooms' ? projects.length ? <ul className="grid gap-1">
        {projects.map(item => <WorkspaceNode key={item.id} project={item} rooms={roomsByProject.get(item.root) ?? []}
          selected={project?.id === item.id} selection={selection} expanded={expanded.includes(item.id)}
          toggle={() => toggleProject(item.id)} select={() => selectProject(item)} newRoom={() => newRoom(item)}
          canCreate={canCreate} row={row} />)}
      </ul> : <EmptyState variant="no-rooms" title="暂无工作区" description="选择本机文件夹以创建工作区。"
        action={{ label: '新建工作区', onClick: newWorkspace, disabled: !workspaceReady || picking }} /> : filtered.length ? <ul>
        {filtered.map(item => <li key={item.id}><Button variant="ghost"
          className={cn(rowStyle, selection === item.id && selectedStyle)}
          title={item.title} aria-current={selection === item.id ? 'page' : undefined}
          onClick={() => choose('history', item.id)}>
          <History size={15} strokeWidth={1.5} /><span className="flex-1 truncate">{item.title}</span>
          {time(item.updatedAt) && <span className="wb-caption tabular-nums text-t3">{time(item.updatedAt)}</span>}
        </Button></li>)}
      </ul> : <EmptyState variant="no-messages" title={query.trim() ? '没有匹配记录' : '暂无历史记录'}
        description={query.trim() ? '可以清除筛选，查看全部历史记录。' : '保存的对话会显示在这里。'}
        action={query.trim() ? { label: '清除筛选', onClick: () => setQuery('') } : undefined} />)}
    </div>

    <div className="flex flex-wrap justify-between gap-1 border-t border-line pt-2 wb-caption text-t2">
      <a className="inline-flex items-center gap-1 hover:text-t1" href="/"><ExternalLink size={15} strokeWidth={1.5} />原有对话页</a>
      <a className="hover:text-t1" href={antumiLicense} download="antumi-license.json">设计授权</a>
    </div>
  </nav>
}
