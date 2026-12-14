import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent } from 'react'
import { memberName } from './components/Identity'
import { control, controlRelay, createWorkspace, decideAction, getFileMeta, mutation, openFile, patchSettings, pickWorkspaceFolder, request, sendRoomMessage, updateRoom, useBootstrap, useRoom, type FolderSelection } from './api'
import { Composer, HistoryMessages, RoomHeader, RoomMessages, relayPaused, TodoBar, type Quote } from './components/room'
import { ApprovalCard } from './components/room/ApprovalCard'
import { DeleteRoomDialog, DiffPanel, MembersPanel, RoomFormDialog, SettingsDialog } from './components/panels'
import { NewWorkspaceDialog } from './components/panels/NewWorkspaceDialog'
import { AppShell } from './components/shell/AppShell'
import { Sidebar } from './components/shell/Sidebar'
import { Toolbar, type DrawerView } from './components/shell/Toolbar'
import { Button } from './components/ui/button'
import { DrawerHost } from './components/shell/DrawerHost'
import { FilePanel } from './components/shell/FilePanel'
import { FileInteractionContext } from './components/Markdown'
import { GalaxControlContext } from './components/room/GalaxArtifactCard'
import { FileContextMenu, type FileMenuAction, type FileMenuRequest } from './components/room/FileContextMenu'
import { readInspectorPreference, writeInspectorPreference } from './lib/inspector-preference'
import { fileName } from './lib/fileRefs'
import { buildGalaxUpgradePayload } from './lib/galax-api'
import { Drawer } from './components/ui/drawer'
import { EmptyState } from './components/ui/empty-state'
import { formatDate } from './lib/format'
import { normalizeSnippet } from './lib/message-menu'
import { type ChangeRecord, type FileTarget, type GalaxSendOptions, type GalaxUpgrade, type HistoryRecord, type HistorySummary, type Member, type Project, type Room, type RoomFormFields, type SettingsFields } from './types'

type Route = { kind: 'rooms' | 'history'; id?: string }
type FileDrawer = FileTarget & { kind: 'file'; previous: DrawerView | null }
function useBreakpoint(query: string) {
  const media = useMemo(() => window.matchMedia(query), [query])
  return useSyncExternalStore(useCallback(update => {
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [media]), () => media.matches)
}
const expandedStorageKey = 'wb.sidebar.expanded'

function readExpandedWorkspaces(): string[] | null {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(expandedStorageKey) ?? 'null')
    return Array.isArray(value) && value.every(id => typeof id === 'string') ? value : null
  } catch { return null }
}

function includeWorkspace(expanded: string[] | null, id: string) {
  return expanded?.includes(id) ? expanded : [...(expanded ?? []), id]
}
const roomIdPattern = /^r_[a-f0-9]{32}$/

function recentRoom(rooms: Room[], activity?: Record<string, number>, liveActivity?: Map<string, number>) {
  const time = (room: Room) => Math.max(activity?.[room.id] ?? Date.parse(room.createdAt), liveActivity?.get(room.id) ?? 0)
  return [...rooms].sort((a, b) => Number(a.archived) - Number(b.archived) || time(b) - time(a))[0]
}

function currentRoute(): Route {
  const [kind, segment] = window.location.hash.slice(2).split('/')
  if (kind === 'history') {
    try { return { kind: 'history', id: segment ? decodeURIComponent(segment) : undefined } }
    catch { return { kind: 'history' } }
  }
  return { kind: 'rooms', id: kind === 'room' && roomIdPattern.test(segment) ? segment : undefined }
}

function useHistory(active: boolean, id: string | undefined) {
  const [listRevision, setListRevision] = useState(0)
  const [recordRevision, setRecordRevision] = useState(0)
  const [list, setList] = useState<HistorySummary[]>([])
  const [listError, setListError] = useState('')
  const [loading, setLoading] = useState(true)
  const [record, setRecord] = useState<HistoryRecord>()
  const [failure, setFailure] = useState<{ id: string; message: string }>()
  useEffect(() => {
    if (!active) return
    const controller = new AbortController()
    setLoading(true)
    setListError('')
    void request<{ conversations: HistorySummary[] }>('/api/conversations', { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) { setList(result.conversations); setListError('') }
    }).catch(error => {
      if (!controller.signal.aborted) setListError(error instanceof Error ? error.message : '历史记录暂不可用')
    }).finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [active, listRevision])
  useEffect(() => {
    if (!active || !id) return
    const controller = new AbortController()
    setFailure(undefined)
    void request<HistoryRecord>(`/api/conversations/${encodeURIComponent(id)}`, { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) setRecord(result)
    }).catch(error => {
      if (!controller.signal.aborted) setFailure({ id, message: error instanceof Error ? error.message : '记录暂不可用' })
    })
    return () => controller.abort()
  }, [active, id, recordRevision])
  return {
    list, listError, loading, record: record?.id === id ? record : undefined,
    error: failure?.id === id ? failure?.message : undefined,
    reloadList: () => setListRevision(value => value + 1),
    reloadRecord: () => setRecordRevision(value => value + 1),
  }
}

export default function App() {
  const [route, setRoute] = useState(currentRoute)
  const [projectFilter, setProjectFilter] = useState('')
  const [expandedWorkspaces, setExpandedWorkspaces] = useState(readExpandedWorkspaces)
  const [folder, setFolder] = useState<FolderSelection>()
  const [picking, setPicking] = useState(false)
  const [pickerError, setPickerError] = useState('')
  const [workspaceNotice, setWorkspaceNotice] = useState('')
  const initiallyOpened = useRef(false)
  const liveActivity = useRef(new Map<string, number>())
  const desktop = useBreakpoint('(min-width: 1100px)')
  const wideInspector = useBreakpoint('(min-width: 1280px)')
  const [drawer, setDrawer] = useState<DrawerView | FileDrawer | null>(null)
  const [fileMenu, setFileMenu] = useState<FileMenuRequest>()
  const [fileNotice, setFileNotice] = useState('')
  const closeFileMenu = useCallback(() => setFileMenu(undefined), [])
  const inspectFile = useCallback((target: FileTarget) => {
    setDrawer(current => ({ ...target, kind: 'file', previous: typeof current === 'object' ? current?.previous ?? null : current }))
  }, [])
  const fileDrawer = typeof drawer === 'object' ? drawer : null
  const rootKind = fileDrawer?.rootKind ?? (route.kind === 'history' ? 'global' : 'room')
  const rootId = fileDrawer?.rootId ?? route.id ?? ''
  const fileInteractions = useMemo(() => ({
    inspect: (path: string) => inspectFile({ rootKind, rootId, path }),
    menu: (path: string, event: MouseEvent<HTMLAnchorElement>) => {
      const anchor = event.currentTarget
      const box = anchor.getBoundingClientRect()
      const keyboard = event.clientX === 0 && event.clientY === 0
      setFileMenu({
        target: { rootKind, rootId, path }, anchor,
        x: keyboard ? box.left : event.clientX, y: keyboard ? box.bottom : event.clientY,
      })
    },
  }), [inspectFile, rootKind, rootId])
  const [setup, setSetup] = useState<'create' | 'edit' | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<{ room: Room; trigger: HTMLElement | null }>()
  const [archiving, setArchiving] = useState<string>()
  const [archiveError, setArchiveError] = useState('')
  const [query, setQuery] = useState('')
  const [text, setText] = useState('')
  const [reply, setReply] = useState<Quote>()
  const [focusSignal, setFocusSignal] = useState(0)
  const [sendingId, setSendingId] = useState('')
  const [controllingId, setControllingId] = useState('')
  const [messageError, setMessageError] = useState<{ roomId: string; text: string }>()
  const { data: boot, error: bootError, refresh, update, removeRoom, updateSettings, updateProject } = useBootstrap()
  useEffect(() => {
    if (!fileNotice) return
    const timer = window.setTimeout(() => setFileNotice(''), 3000)
    return () => window.clearTimeout(timer)
  }, [fileNotice])

  async function runFileAction(target: FileTarget, action: FileMenuAction) {
    if (!boot) return
    setFileNotice('')
    try {
      if (action === 'inspect') inspectFile(target)
      else if (action === 'open' || action === 'reveal') await openFile(boot.token, target, action)
      else {
        const meta = await getFileMeta(boot.token, target).catch(() => undefined)
        const value = action === 'copy-path' ? meta?.absPath ?? target.path : meta?.name ?? fileName(target.path)
        await navigator.clipboard.writeText(value)
        setFileNotice(action === 'copy-path' ? '已复制路径' : '已复制文件名')
      }
    } catch (error) { setFileNotice(error instanceof Error ? error.message : '文件操作失败') }
  }
  const catalogKey = boot?.members.map(member => [member.id, member.status, member.detail, member.available, ...member.supportedModels].join('/')).join('|') ?? ''
  const historyMode = route.kind === 'history'
  const current = useRoom(!boot || historyMode ? undefined : route.id, boot?.token, update, removeRoom, catalogKey)
  const history = useHistory(historyMode, route.id)
  const room = current.data?.room
  const projects = boot?.projects ?? []
  const selectedProject = projects.find(project => project.root === projectFilter)
  const roomProject = projects.find(project => project.root === room?.project)
  const rooms = boot?.rooms ?? []
  const selectedRoom = historyMode ? undefined : rooms.find(item => item.id === route.id)
  const activeProject = selectedProject ?? projects.find(project => project.root === selectedRoom?.project)
  const archivedProjectId = selectedRoom?.archived
    ? projects.find(project => project.root === selectedRoom.project)?.id : undefined
  const filteredRooms = rooms.filter(item => !projectFilter || projectFilter === item.project)
  const bootMembers = boot?.members
  const roomMembers = current.data?.members
  const profiles = boot?.settings.memberProfiles
  const [members, allMembers] = useMemo(() => {
    const apply = (member: Member): Member => ({
      ...member, displayName: profiles?.[member.id]?.name, avatar: profiles?.[member.id]?.avatar,
    })
    const catalog = bootMembers?.map(apply)
    const roster = roomMembers?.map(member => bootMembers ? apply(member) : member)
    return [roster ?? catalog ?? [], catalog ?? roster ?? []]
  }, [bootMembers, roomMembers, profiles])
  const roomDisplayMembers = useMemo(() => {
    const catalog = new Map(allMembers.map(member => [member.id, member]))
    const roster = new Map(members.map(member => [member.id, member]))
    // Room detail includes placeholders for members no longer in the catalog.
    return (room?.memberIds ?? []).flatMap(id => {
      const member = catalog.get(id)
      return member ? [{
        ...member, ...roster.get(id), enabled: member.enabled, configState: member.configState,
      }] : []
    })
  }, [allMembers, members, room?.memberIds])
  const chair = members.find(member => member.id === room?.chair)
  const memberLabel = (id: string) => memberName(members.find(member => member.id === id) ?? allMembers.find(member => member.id === id), id)
  const plannerRecipients = room?.memberIds.filter(id => room.roster?.[id]?.tier === 1
    && (!room.discussion || members.some(member => member.id === id && member.available))).map(memberLabel).join('、')
  const defaultRecipient = room && (room.schema !== 2 || (room.onlyChairReads && !room.discussion))
    ? memberLabel(room.chair) : ['策划', plannerRecipients].filter(Boolean).join(' · ')
  const accounts = boot?.quotas.accounts ?? []
  const connection = !historyMode && route.id ? current.connection : bootError ? 'offline' : boot ? 'online' : 'connecting'
  const runningMembers = room && !room.archived ? members.filter(member => member.status === 'working' || member.status === 'awaiting') : []
  const actions = current.data?.actions?.filter(action => action.status === 'awaiting') ?? []
  const isPendingChange = ({ status }: ChangeRecord) =>
    ['awaiting', 'preparing', 'reviewing', 'needs_human', 'verifying'].includes(status)
  const pendingChanges = current.data?.changes?.filter(isPendingChange) ?? []
  const approvals = current.approvals?.records ?? []
  const pendingApprovals = approvals.filter(record => record.decision === 'pending')
  const expiredApprovals = approvals.filter(record => record.decision === 'expired')
  const handledApprovals = approvals.filter(record => record.decision !== 'pending' && record.decision !== 'expired')
  const visibleApprovals = [...pendingApprovals, ...expiredApprovals, ...handledApprovals.slice(-1)]
  const changeHistory = (current.data?.changes ?? []).filter(change => !isPendingChange(change))
    .sort((a, b) => (b.updatedAt ?? b.at ?? '').localeCompare(a.updatedAt ?? a.at ?? ''))
  const revertibleChange = changeHistory.find(change => change.status === 'applied' && change.auto)
  const recentChanges = changeHistory.slice(0, 5)
  if (revertibleChange && !recentChanges.includes(revertibleChange)) recentChanges.push(revertibleChange)
  const relay = current.data?.relay
  const running = relay?.status === 'running'
  const pendingCount = actions.length + pendingChanges.length + Number(relayPaused(relay))
  const feedback = room && messageError?.roomId === room.id ? messageError.text : ''
  const canCreate = Boolean(boot && projects.length && (boot.members.length >= 2 || boot.templates?.length))
  const roomPending = Boolean(room && (sendingId === room.id || controllingId === room.id))

  const leaveDeletedRoom = useCallback((id: string) => {
    const active = currentRoute()
    if (active.kind !== 'rooms' || active.id !== id) return
    const remaining = (boot?.rooms ?? []).filter(room => room.id !== id && (!projectFilter || projectFilter === room.project))
    const next = remaining.find(room => !room.archived) ?? remaining[0]
    window.history.replaceState(null, '', next ? `#/room/${next.id}` : '#/')
    setRoute({ kind: 'rooms', id: next?.id })
    setSetup(null)
    if (!wideInspector) setDrawer(null)
  }, [boot?.rooms, projectFilter, wideInspector])

  useEffect(() => {
    if (current.deleted && route.id) leaveDeletedRoom(route.id)
  }, [current.deleted, route.id, leaveDeletedRoom])

  useEffect(() => {
    const onHash = () => setRoute(currentRoute())
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])

  useEffect(() => {
    if (!boot || initiallyOpened.current) return
    initiallyOpened.current = true
    const initial = currentRoute()
    const next = initial.kind === 'rooms' && !initial.id ? recentRoom(boot.rooms, boot.roomActivity) : undefined
    if (next) {
      window.history.replaceState(null, '', `#/room/${next.id}`)
      setRoute({ kind: 'rooms', id: next.id })
    }
  }, [boot])

  useEffect(() => {
    const last = current.data?.messages.at(-1)
    if (room && last) {
      const at = Date.parse(last.at)
      if (Number.isFinite(at)) liveActivity.current.set(room.id, at)
    }
  }, [room, current.data?.messages])

  useEffect(() => {
    if (activeProject) setExpandedWorkspaces(value => value ?? [activeProject.id])
  }, [activeProject])

  useEffect(() => {
    if (archivedProjectId) setExpandedWorkspaces(value => includeWorkspace(value, archivedProjectId))
  }, [archivedProjectId, route.id])

  useEffect(() => {
    if (expandedWorkspaces === null) return
    try { localStorage.setItem(expandedStorageKey, JSON.stringify(expandedWorkspaces)) } catch { /* Storage is optional. */ }
  }, [expandedWorkspaces])

  useEffect(() => {
    closeFileMenu()
    setDrawer(current => typeof current === 'object' ? current?.previous ?? null : current)
    setText('')
    setReply(undefined)
    setFocusSignal(0)
    setMessageError(undefined)
  }, [route.kind, route.id, closeFileMenu])

  useEffect(() => {
    if (!wideInspector) setDrawer(null)
  }, [wideInspector])

  useEffect(() => {
    if (desktop && drawer === 'rooms') setDrawer(null)
    if (!wideInspector || drawer !== null) return
    const pref = readInspectorPreference()
    if (pref.open) setDrawer(pref.tab)
  }, [desktop, wideInspector, drawer])

  function choose(kind: Route['kind'], id?: string) {
    if (!id && kind === route.kind) return
    navigate(kind, id, Boolean(id))
  }

  function navigate(kind: Route['kind'], id?: string, closeDrawer = true) {
    window.location.hash = kind === 'history' ? `/history${id ? `/${encodeURIComponent(id)}` : ''}` : id ? `/room/${id}` : '/'
    setRoute({ kind, id })
    if (closeDrawer && !wideInspector) setDrawer(null)
  }

  function switchWorkspace(root: string) {
    setProjectFilter(root)
    setSetup(null)
    const next = recentRoom(rooms.filter(item => !root || item.project === root), boot?.roomActivity, liveActivity.current)
    navigate('rooms', next?.id)
  }

  async function chooseFolder() {
    if (!boot || picking) return
    setPicking(true)
    setPickerError('')
    setWorkspaceNotice('')
    try {
      const next = await pickWorkspaceFolder(boot.token)
      if (!next.cancelled) {
        setDrawer(value => value === 'rooms' ? null : value)
        setFolder(next)
      }
    } catch (error) {
      setPickerError(error instanceof Error ? error.message : '无法选择文件夹')
    } finally { setPicking(false) }
  }

  async function saveWorkspace(label: string) {
    if (!boot || !folder) return
    const { project, duplicate } = await createWorkspace(boot.token, folder.token, label)
    updateProject(project)
    setFolder(undefined)
    setPickerError('')
    setWorkspaceNotice(duplicate ? '该目录已有工作区，已为您切换' : '')
    setExpandedWorkspaces(value => includeWorkspace(value, project.id))
    switchWorkspace(project.root)
    void refresh()
  }

  function toggleDrawer(view: DrawerView, event: MouseEvent<HTMLButtonElement>) {
    event.currentTarget.focus({ preventScroll: true })
    if (view === 'rooms') setDrawer(drawer === view ? null : view)
    else changePanel(drawer === view ? null : view)
  }

  function selectProject(project: Project) {
    setWorkspaceNotice('')
    setPickerError('')
    setExpandedWorkspaces(value => includeWorkspace(value, project.id))
    switchWorkspace(project.root)
  }

  function newRoom(project?: Project) {
    if (!canCreate) return
    if (project) selectProject(project)
    setDrawer(value => value === 'rooms' ? null : value)
    setSetup('create')
  }

  async function createOrUpdate({ title, project, ...options }: RoomFormFields) {
    if (!boot) return
    const { room: next } = setup === 'edit' && room
      ? await mutation<{ room: Room }>(`${control}/rooms/${room.id}`, boot.token, options, 'PATCH')
      : await mutation<{ room: Room }>(`${control}/rooms`, boot.token, { title, project, ...options })
    update(next)
    if (projectFilter) setProjectFilter(next.project)
    if (setup === 'create') {
      const workspace = projects.find(item => item.root === next.project)
      if (workspace) setExpandedWorkspaces(value => includeWorkspace(value, workspace.id))
    }
    setSetup(null)
    navigate('rooms', next.id)
  }

  async function archiveRoom(target: Room, archived: boolean) {
    if (!boot) return
    const { room: next } = await mutation<{ room: Room }>(`${control}/rooms/${target.id}`, boot.token, { archived }, 'PATCH')
    update(next)
  }

  async function archiveFromList(target: Room) {
    if (archiving) return
    setArchiveError('')
    setArchiving(target.id)
    try { await archiveRoom(target, !target.archived) }
    catch (error) { setArchiveError(error instanceof Error ? error.message : '房间归档操作失败') }
    finally { setArchiving(undefined) }
  }

  async function archive(value: boolean) {
    if (!room) return
    await archiveRoom(room, value)
    setSetup(null)
  }

  function requestDelete(target: Room, trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null) {
    setDeleteTarget({ room: target, trigger })
  }

  async function saveSettings(body: Partial<SettingsFields>) {
    if (!boot) return
    const { settings } = await patchSettings(boot.token, body)
    updateSettings(settings)
  }

  async function confirmDelete() {
    if (!boot || !deleteTarget) return
    const { id } = deleteTarget.room
    await mutation(`${control}/rooms/${id}`, boot.token, undefined, 'DELETE')
    removeRoom(id)
    setDeleteTarget(undefined)
    leaveDeletedRoom(id)
  }

  async function runRoomControl(run: (room: Room, token: string) => Promise<unknown>) {
    if (!room || !boot || roomPending) return
    setMessageError(undefined)
    setControllingId(room.id)
    try { await run(room, boot.token) }
    catch (error) {
      setMessageError({ roomId: room.id, text: error instanceof Error ? error.message : '房间操作失败' })
    } finally { setControllingId(id => id === room.id ? '' : id) }
  }

  async function patchCurrentRoom(target: Room, token: string, patch: Partial<Omit<Room, 'id'>>) {
    const { room: next } = await updateRoom(target.id, token, patch)
    current.updateRoom(next)
    return next
  }

  async function send(options?: GalaxSendOptions) {
    if (!room || room.archived || !boot || !text.trim() || roomPending) return false
    const sent = text
    setMessageError(undefined)
    setSendingId(room.id)
    try {
      // Legacy rooms reject guest mentions until a relay option upgrades the room schema.
      if (room.schema !== 2 && Array.from(sent.matchAll(/(?:^|[^A-Za-z0-9_@.%+\-])@([\p{L}\p{N}_-]+)/gu), match =>
        match[1] === 'codex' && !allMembers.some(member => member.id === 'codex') ? 'codex-me' : match[1])
        .some(id => allMembers.some(member => member.id === id && member.available) && !room.memberIds.includes(id))) {
        await patchCurrentRoom(room, boot.token, { autoStart: room.autoStart ?? false })
      }
      const receipt = await sendRoomMessage(room.id, boot.token, { text: sent, replyTo: reply?.id, ...options })
      if (options?.attachments?.length && receipt.route === 'interject' && (receipt.outcome === 'rejected' || receipt.outcome === 'uncertain')) {
        setMessageError({ roomId: room.id, text: receipt.message })
        return false
      }
      setText(current => current === sent ? '' : current)
      setReply(current => current?.id === reply?.id ? undefined : current)
      if (receipt.route === 'interject' && (receipt.outcome === 'rejected' || receipt.outcome === 'uncertain')) {
        setMessageError({ roomId: room.id, text: receipt.message })
      }
      return true
    } catch (error) {
      setMessageError({ roomId: room.id, text: error instanceof Error ? error.message : '消息未发送' })
      return false
    } finally { setSendingId(current => current === room.id ? '' : current) }
  }

  const upgradeGalax: GalaxUpgrade = async (result, resolution) => {
    if (!boot || !room || room.archived || roomPending || !result.remoteJobId || result.modality !== 'video') throw new Error('当前无法提交升级')
    const receipt = await sendRoomMessage(room.id, boot.token, buildGalaxUpgradePayload(result, resolution))
    if (receipt.route === 'interject' || !receipt.routed.includes('galax')) throw new Error('Galax 暂未接单')
  }

  async function stop(memberId: string) {
    if (!boot || !room) return
    try { await mutation(`${control}/rooms/${room.id}/stop`, boot.token, { memberId }) }
    catch (error) { setMessageError({ roomId: room.id, text: error instanceof Error ? error.message : '停止失败' }) }
  }

  function quote(message: Quote, memberId?: string, snippet?: string) {
    setReply({ id: message.id, text: snippet === undefined ? message.text : normalizeSnippet(snippet) })
    if (memberId) setText(`@${memberId} `)
    setFocusSignal(value => value + 1)
  }

  function changePanel(panel: 'members' | 'changes' | null) {
    writeInspectorPreference(panel ? { open: true, tab: panel } : { open: false })
    setDrawer(panel)
  }
  const closeDrawer = () => drawer === 'rooms' ? setDrawer(null) : changePanel(null)
  const sidebar = (mobile = false) => <Sidebar accounts={accounts} projects={projects} project={activeProject} selectProject={selectProject}
    expanded={expandedWorkspaces ?? (activeProject ? [activeProject.id] : [])}
    toggleProject={id => setExpandedWorkspaces(value => {
      const expanded = value ?? (activeProject ? [activeProject.id] : [])
      return expanded.includes(id) ? expanded.filter(item => item !== id) : [...expanded, id]
    })} collapseAll={() => setExpandedWorkspaces([])}
    newWorkspace={() => void chooseFolder()} workspaceReady={Boolean(boot)} picking={picking}
    rooms={rooms} mode={route.kind} selection={route.id} choose={(view, id) => {
      if (view === 'rooms' && id) {
        const target = rooms.find(item => item.id === id)
        if (target) setProjectFilter(target.project)
      }
      choose(view, id)
    }}
    newRoom={newRoom} canCreate={canCreate} onDelete={requestDelete} onArchive={target => void archiveFromList(target)} archiving={archiving}
    history={history.list} query={query} setQuery={setQuery} error={historyMode ? history.listError : bootError}
    hasCachedData={historyMode ? history.list.length > 0 : rooms.length > 0}
    loading={historyMode ? history.loading : !boot} retry={historyMode ? history.reloadList : () => void refresh()}
    close={mobile ? closeDrawer : undefined} />

  const inspectorPanel = drawer === 'members' || drawer === 'changes' ? drawer : null
  const inspectorPushed = wideInspector && (inspectorPanel !== null || fileDrawer !== null)
  const backFromFile = () => setDrawer(fileDrawer?.previous ?? null)
  const todo = room && {
    room, relay, actions, pendingChanges, locked: room.archived || roomPending || running,
    memberLabel,
    onRelay: (action: 'continue' | 'stop') => void runRoomControl((target, token) => controlRelay(target.id, token, action)),
    onDecision: (action: (typeof actions)[number], decision: 'accept' | 'reject') =>
      void runRoomControl((target, token) => decideAction(target.id, action.actionId, token, decision)),
  }
  return <FileInteractionContext.Provider value={boot ? fileInteractions : null}>
    {boot && <span hidden data-workbench-ready="true" data-unsaved={Boolean(text || reply || setup || settingsOpen || folder || sendingId || controllingId)} />}
    <GalaxControlContext.Provider value={boot?.token}>
    <AppShell
      inspectorPushed={inspectorPushed}
      toolbar={<Toolbar project={roomProject?.label ?? selectedProject?.label ?? '全部工作区'}
        room={room?.title ?? history.record?.title ?? (historyMode ? '历史记录' : '协作房间')}
        connection={connection} memberCount={members.length} running={running || runningMembers.length > 0} pendingCount={pendingCount}
        drawer={typeof drawer === 'string' ? drawer : null} onDrawer={toggleDrawer} onSettings={() => setSettingsOpen(true)} settingsAvailable={Boolean(boot)} />}
      sidebar={desktop ? sidebar() : null}
      overlays={<>
        {!desktop && <Drawer id="workbench-sidebar" side="left" aria-label="会话列表" className="min-[1100px]:hidden" open={drawer === 'rooms'} onDismiss={closeDrawer}>
          {sidebar(true)}
        </Drawer>}
        <DrawerHost memberCount={room?.memberIds.length} panel={inspectorPanel} pushed={wideInspector} onPanelChange={changePanel} close={fileDrawer ? backFromFile : closeDrawer}
          file={fileDrawer && boot ? <FilePanel key={JSON.stringify(fileDrawer)} target={fileDrawer} token={boot.token} back={backFromFile} /> : undefined}
          members={<MembersPanel key={room?.id} running={running}
            save={room && boot ? patch => patchCurrentRoom(room, boot.token, patch) : undefined}
            members={room ? roomDisplayMembers : allMembers} room={room} tombstones={boot?.tombstones} stop={id => void stop(id)} />}
          changes={todo && boot ? <DiffPanel key={todo.room.id} {...todo} token={boot.token} recentChanges={recentChanges} error={feedback} />
            : <EmptyState variant="no-room-selected" />} />
      </>}>
      {!folder && (picking || pickerError || workspaceNotice) && <div
        role={pickerError ? 'alert' : 'status'} className="flex shrink-0 items-center justify-between gap-2 border-b border-line px-3 py-1">
        <span className={pickerError ? 'text-danger' : 'text-t2'}>{picking ? '正在等待系统文件夹选择窗口…' : pickerError || workspaceNotice}</span>
        {!picking && <Button variant="ghost" size="sm" onClick={() => { setPickerError(''); setWorkspaceNotice('') }}>关闭</Button>}
      </div>}
      {archiveError && <div role="alert" className="flex shrink-0 items-center justify-between gap-2 border-b border-line px-3 py-1 text-danger">
        <span className="min-w-0 wrap-anywhere">{archiveError}</span><Button variant="ghost" size="sm" onClick={() => setArchiveError('')}>关闭</Button>
      </div>}
      {historyMode ? history.record ? <>
          <div className="conversation-heading"><div className="reading-width">
            <p className="wb-title-md">历史记录 · 只读</p>
            <p className="wb-caption text-t2">{[history.record.sourceLabel, history.record.caller && `发起方 ${history.record.caller}`, history.record.statusLabel].filter(Boolean).join(' · ')}</p>
            {history.record.warning && <p className="wb-caption text-warn wrap-anywhere">{history.record.warning}</p>}
          </div></div>
          <HistoryMessages key={history.record.id} record={history.record} members={members} />
        </> : route.id ? history.error ? <EmptyState variant="error" className="flex-1" description={history.error}
          action={{ label: '重试', onClick: history.reloadRecord }} /> : <p role="status" className="m-auto text-t2">正在读取记录…</p>
          : <EmptyState variant="no-room-selected" className="flex-1" title="请选择历史记录" description="从侧栏选择一条记录，查看保存的请求、回复和交接。" />
        : room && current.data && boot ? <>
            <RoomHeader key={room.id} room={room} chair={chair} running={running || runningMembers.length > 0} runningMembers={runningMembers}
              members={members.map(member => allMembers.find(entry => entry.id === member.id) ?? member)}
              awaiting={pendingCount > 0 || pendingApprovals.length > 0}
              onSettings={() => setSetup('edit')} onMembers={() => setDrawer('members')}
              onUpdateMemberModel={async (id, value) => { await patchCurrentRoom(room, boot.token, { memberModels: { [id]: value } }) }} />
            <RoomMessages key={room.id} activity={current.activity} messages={current.data.messages} members={roomDisplayMembers} allMembers={allMembers} chair={room.chair} seats={room.roster} tombstones={boot.tombstones}
              onUpgrade={room.archived ? undefined : upgradeGalax}
              onQuote={room.archived ? undefined : (message, snippet) => quote(message, undefined, snippet)}
              onForward={room.archived ? undefined : (id, message) => quote(message, id)}>
              <div className="system-line room-date"><span>{formatDate(room.createdAt)} · 房间已创建</span></div>
              {!current.data.messages.length && <EmptyState variant="no-messages" description={room.archived ? '这个归档房间没有保存的消息。' : undefined} />}
            </RoomMessages>
            {(visibleApprovals.length > 0 || current.approvals?.error) && <section key={room.id} aria-label="交互审批"
              className="max-h-[35vh] shrink-0 overflow-auto overscroll-contain border-t border-line px-4">
              <div className="reading-width grid gap-2 py-2">
                {current.approvals?.error && <div className="flex flex-wrap items-center gap-2">
                  <p role="alert" className="wb-caption text-danger">审批列表读取失败 · {current.approvals.error}</p>
                  <Button size="sm" onClick={() => void current.refreshApprovals()}>重试</Button>
                </div>}
                {visibleApprovals.map(approval => <ApprovalCard key={approval.id} approval={approval}
                  member={approval.memberId ? memberLabel(approval.memberId) : '未知成员'}
                  token={boot.token} locked={room.archived} fullTier={room.allowMemberWrite === true && room.approvalTier === 'full'}
                  refresh={current.refreshApprovals} onResult={current.receiveApproval} />)}
              </div>
            </section>}
            {todo && <TodoBar {...todo} revertibleChange={revertibleChange}
              changesOpen={inspectorPanel === 'changes'} onChanges={() => setDrawer('changes')} />}
            {!room.archived && <Composer room={room} token={boot.token}
              onUpdatePermissions={async patch => {
                setMessageError(undefined)
                try {
                  const { room: next } = await updateRoom(room.id, boot.token, patch)
                  current.updateRoom(next)
                } catch (error) {
                  setMessageError({ roomId: room.id, text: error instanceof Error ? error.message : '房间权限保存失败' })
                }
              }}
              key={room.id} text={text} setText={setText} members={members} allMembers={allMembers}
              recipient={running ? memberLabel(room.chair) : defaultRecipient}
              running={running} runningMembers={runningMembers} reply={reply}
              clearReply={() => setReply(undefined)} send={send} error={feedback} sending={sendingId === room.id} blocked={roomPending} focusSignal={focusSignal} />}
          </> : bootError && !boot ? <EmptyState variant="error" className="flex-1" description={bootError}
            action={{ label: '重试', onClick: () => void refresh() }} />
            : route.id ? current.error ? <EmptyState variant="error" className="flex-1" description={current.error}
              action={{ label: '重试', onClick: current.reload }} /> : <p role="status" className="m-auto text-t2">正在打开房间…</p>
              : !boot ? <p role="status" className="m-auto text-t2">正在加载工作台…</p>
                : filteredRooms.length ? <EmptyState variant="no-room-selected" className="flex-1" />
                  : <EmptyState variant="no-rooms" className="flex-1"
                    action={{ label: '新建房间', onClick: () => newRoom(), disabled: !canCreate }} />}
    </AppShell>

    {setup && boot && (setup === 'create' || room) && <RoomFormDialog key={setup === 'edit' ? room?.id : 'new'}
      projects={projects} project={(setup === 'edit' ? roomProject : selectedProject ?? roomProject) ?? projects[0]} members={allMembers} room={setup === 'edit' ? room : undefined}
      defaults={boot.settings} templates={boot.templates} tombstones={boot.tombstones} submit={createOrUpdate} archive={archive} deleteRoom={requestDelete} close={() => setSetup(null)}
      flowLocked={Boolean(room?.archived || roomPending || running)} flowError={setup === 'edit' ? feedback : ''}
      onFlowChange={patch => void runRoomControl((target, token) => patchCurrentRoom(target, token, patch))} />}
    {folder && <NewWorkspaceDialog key={folder.token} selection={folder} picking={picking} pickerError={pickerError}
      repick={chooseFolder} save={saveWorkspace} close={() => { setFolder(undefined); setPickerError('') }} />}
    {settingsOpen && boot && <SettingsDialog members={allMembers} settings={boot.settings} providers={boot.providers}
      rooms={rooms} memberTemplates={boot.memberTemplates} tombstones={boot.tombstones}
      token={boot.token} refresh={refresh} save={saveSettings} close={() => setSettingsOpen(false)} />}
    {deleteTarget && <DeleteRoomDialog room={deleteTarget.room} trigger={deleteTarget.trigger} remove={confirmDelete} close={() => setDeleteTarget(undefined)} />}
    {fileMenu && <FileContextMenu request={fileMenu} close={closeFileMenu} onAction={action => void runFileAction(fileMenu.target, action)} />}
    {fileNotice && <div role="status" className="fixed right-4 bottom-4 z-[90] max-w-[calc(100vw-2rem)] wrap-anywhere rounded-md border border-line bg-raised px-3 py-2 text-t1 shadow-lg">{fileNotice}</div>}
    </GalaxControlContext.Provider>
  </FileInteractionContext.Provider>
}
