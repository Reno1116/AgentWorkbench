import { Archive, ChevronDown, ExternalLink, Folder, History, Lock, MessageSquare, MoreVertical, Plus, Search, X } from 'lucide-react'
import { useEffect, useRef } from 'react'
import antumiLicense from '../../assets/antumi-license.json?url'
import { cn } from '@/lib/cn'
import { time, type HistorySummary, type Project, type Room } from '../../types'
import { Button } from '../ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from '../ui/dropdown-menu'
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
      <Icon size={15} strokeWidth={1.5} /><span className="truncate">{room.title}</span>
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

export function Sidebar({ projects, project, selectProject, newWorkspace, workspaceReady, picking, rooms, selection, mode, choose, newRoom, canCreate, onDelete, onArchive,
  archiving, history, query, setQuery, error, hasCachedData, loading, retry, close }: {
  projects: Project[]; project?: Project; selectProject: (project: Project | undefined) => void
  newWorkspace: () => void; workspaceReady: boolean; picking: boolean
  rooms: Room[]; selection?: string; mode: View; choose: (view: View, id?: string) => void
  newRoom: () => void; canCreate: boolean; onDelete: (room: Room, trigger: HTMLButtonElement | null) => void
  onArchive: (room: Room) => void; archiving?: string
  history: HistorySummary[]; query: string; setQuery: (query: string) => void; error?: string; hasCachedData: boolean; loading: boolean; retry: () => void; close?: () => void
}) {
  const blockingError = Boolean(error && !hasCachedData)
  const blockingLoad = !error && loading && !hasCachedData
  const current = rooms.filter(room => !room.archived)
  const archived = rooms.filter(room => room.archived)
  const archivedGroup = useRef<HTMLDetailsElement>(null)
  const selectedArchived = archived.some(room => room.id === selection)
  useEffect(() => {
    if (selectedArchived && archivedGroup.current) archivedGroup.current.open = true
  }, [mode, selectedArchived, selection])
  const filtered = history.filter(item => [item.title, item.caller, item.workerLabel, item.project, item.preview]
    .join(' ').toLowerCase().includes(query.trim().toLowerCase()))
  const row = (room: Room) => <RoomRow key={room.id} room={room} selected={selection === room.id} disabled={Boolean(archiving)}
    choose={() => choose('rooms', room.id)} archive={() => onArchive(room)} remove={trigger => onDelete(room, trigger)} />

  return <nav aria-label="工作区与会话" className="flex h-full min-h-0 flex-col gap-2 p-3">
    <div className="flex min-w-0 items-center gap-1">
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" className="min-w-0 flex-1 justify-start" title={project?.root} aria-label={picking ? '等待系统窗口' : `选择工作区，当前 ${project?.label ?? '全部工作区'}`} disabled={!workspaceReady || picking}>
            <Folder size={15} strokeWidth={1.5} className="text-t2" /><span className="flex-1 truncate text-left">{picking ? '等待系统窗口…' : project?.label ?? '全部工作区'}</span>
            <ChevronDown size={15} strokeWidth={1.5} className="text-t2" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="min-w-[var(--radix-dropdown-menu-trigger-width)]">
          <DropdownMenuItem onSelect={newWorkspace}><Plus size={15} strokeWidth={1.5} />新建工作区</DropdownMenuItem>
          <DropdownMenuRadioGroup value={project?.id ?? ''} onValueChange={id => selectProject(projects.find(item => item.id === id))}>
            <DropdownMenuRadioItem value="">全部工作区</DropdownMenuRadioItem>
            {projects.map(item => <DropdownMenuRadioItem key={item.id} value={item.id} title={item.root}>
              <span className="truncate">{item.label}</span>
            </DropdownMenuRadioItem>)}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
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
      {!blockingError && !blockingLoad && (mode === 'rooms' ? <>
        <h2 className="px-2 py-1 wb-title-sm text-t2">进行中 <span className="tabular-nums">{current.length}</span></h2>
        {current.length ? <ul>{current.map(row)}</ul> : <EmptyState variant="no-rooms"
          title={archived.length ? '暂无进行中的房间' : undefined}
          description={archived.length ? '可以展开下方的已归档房间。' : undefined} />}
        {archived.length > 0 && <details ref={archivedGroup} className="mt-2">
          <summary className="cursor-pointer rounded-sm px-2 py-1 wb-title-sm text-t2 hover:bg-hover">已归档 <span className="tabular-nums">{archived.length}</span></summary>
          <ul>{archived.map(row)}</ul>
        </details>}
      </> : filtered.length ? <ul>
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

    {mode === 'rooms' && <Button variant="outline" size="lg" className="w-full border-dashed" onClick={newRoom} disabled={!canCreate}>
      <Plus size={15} strokeWidth={1.5} />新建房间
    </Button>}
    <div className="flex flex-wrap justify-between gap-1 border-t border-line pt-2 wb-caption text-t2">
      <a className="inline-flex items-center gap-1 hover:text-t1" href="/"><ExternalLink size={15} strokeWidth={1.5} />原有对话页</a>
      <a className="hover:text-t1" href={antumiLicense} download="antumi-license.json">设计授权</a>
    </div>
  </nav>
}
