import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createActivityFeed } from './lib/activity-feed'
import { createQuotaQuery } from './lib/quota-api'
import { queryExclusive } from './lib/portalQuota'
import type { Bootstrap, MemberStatus, Project, ProviderId, ProviderInfo, ProviderPatch, Room, RoomDetail, Settings } from './types'
import type { ApprovalDecision, ApprovalRecord, ApprovalTier, ChangeDiff, ChangeRecord, Member, MessageRead, PendingAction, RelayState, SendMessageReceipt } from './types'
import type { FileMeta, FileOpenMode, FileTarget, GalaxCapabilities, GalaxQuota, GalaxSendOptions } from './types'
import type { MemberProtocol, MemberTemplate, MemberTombstone, MessageAttachment, SettingsFields } from './types'
type BootstrapResponse = Omit<Bootstrap, 'templates'> & {
  templates?: (Omit<NonNullable<Bootstrap['templates']>[number], 'label'> & { title?: string; label?: string })[]
}
export const control = '/api/control'
export const getAccountQuota = createQuotaQuery(request, queryExclusive)
export { galaxArtifactUrl } from './lib/galax-api'
const galax = control + '/galax'
export const getGalaxCapabilities = (signal?: AbortSignal) => request<GalaxCapabilities>(galax + '/capabilities', { signal })
export const getGalaxQuota = (refresh = false, signal?: AbortSignal) => request<GalaxQuota>(galax + '/quota' + (refresh ? '?refresh=1' : ''), { signal })
export const revealGalaxArtifact = (token: string, jobId: string, filename?: string) =>
  mutation<{ ok: true }>(galax + '/artifacts/' + encodeURIComponent(jobId) + '/reveal', token, { filename })
export type Connection = 'connecting' | 'online' | 'reconnecting' | 'offline'

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message)
  }
}

export async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init)
  if (!response.ok) {
    const result = await response.json().catch(() => null)
    throw new ApiError(result?.error ?? `请求失败（${response.status}）`, response.status, result?.code)
  }
  return response.json() as Promise<T>
}

export function mutation<T>(url: string, token: string, body: object | undefined, method = 'POST') {
  const headers = new Headers({ 'X-Control-Token': token })
  if (body !== undefined) headers.set('Content-Type', 'application/json')
  return request<T>(url, { method, headers, body: JSON.stringify(body) })
}

export type FolderSelection = { cancelled: false; path: string; token: string }

export function pickWorkspaceFolder(token: string) {
  return mutation<FolderSelection | { cancelled: true }>(`${control}/workspaces/pick-folder`, token, {})
}

export function createWorkspace(controlToken: string, token: string, label: string) {
  return mutation<{ project: Project; duplicate: boolean }>(`${control}/workspaces`, controlToken, { token, label })
}

export function controlRelay(roomId: string, token: string, action: 'continue' | 'stop') {
  return mutation<{ relay: RelayState }>(`${control}/rooms/${roomId}/relay`, token, { action })
}

export function sendRoomMessage(roomId: string, token: string, body: GalaxSendOptions & { text: string; replyTo?: string }) {
  return mutation<SendMessageReceipt>(`${control}/rooms/${roomId}/messages`, token, body)
}

export function uploadRoomImage(roomId: string, token: string, file: File) {
  return request<MessageAttachment & { roomId: string }>(`${control}/rooms/${roomId}/uploads`, {
    method: 'POST', body: file,
    headers: { 'X-Control-Token': token, 'Content-Type': file.type, 'X-Filename': encodeURIComponent(file.name) },
  })
}

export function decideAction(roomId: string, actionId: string, token: string, decision: 'accept' | 'reject') {
  return mutation<{ action: PendingAction }>(`${control}/rooms/${roomId}/actions/${actionId}`, token, { decision })
}

export function getChangeDiff(roomId: string, changeId: string, token: string) {
  return request<ChangeDiff>(`${control}/rooms/${roomId}/changes/${changeId}/diff`, { headers: { 'X-Control-Token': token } })
}

export function decideChange(roomId: string, changeId: string, token: string, decision: 'apply' | 'discard') {
  return mutation<{ change: ChangeRecord }>(`${control}/rooms/${roomId}/changes/${changeId}/decide`, token, { decision })
}

export function revertChange(roomId: string, changeId: string, token: string) {
  return mutation<{ change: ChangeRecord }>(`${control}/rooms/${roomId}/changes/${changeId}/revert`, token, {})
}

export function getProvider(id: ProviderId, token: string) {
  return request<{ provider: ProviderInfo }>(`${control}/providers/${id}`, { headers: { 'X-Control-Token': token } })
}

export function updateProvider(id: ProviderId, token: string, patch: ProviderPatch) {
  return mutation<{ provider: ProviderInfo }>(`${control}/providers/${id}`, token, patch, 'PATCH')
}

export function fetchProviderModels(id: ProviderId, token: string) {
  return mutation<{ provider: ProviderInfo; fetchedCount: number }>(`${control}/providers/${id}/models`, token, {})
}

type ChannelAuth = { authMode: 'stored'; apiKey?: string; apiKeyEnv?: never }
  | { authMode: 'env'; apiKeyEnv: string; apiKey?: never }
type ChannelFields = { label: string; baseUrl: string; model: string; effort?: string }
type ChannelPatch = Partial<ChannelFields> & { enabled?: boolean } & (
  ChannelAuth | { authMode?: never; apiKey?: string; apiKeyEnv?: never }
)
type DraftResult = {
  ok: boolean; models: string[]; modelListSupported: boolean; latencyMs: number
  error?: { code: string; message: string }
}

export function listMembers(token: string) {
  return request<{ members: Member[]; tombstones: Record<string, MemberTombstone> }>(`${control}/members`, {
    headers: { 'X-Control-Token': token }, cache: 'no-store',
  })
}

export function listMemberTemplates() {
  return request<{ templates: MemberTemplate[] }>(`${control}/member-templates`)
}

export function testMemberDraft(token: string, body: {
  protocol: MemberProtocol; baseUrl: string; apiKey?: string; apiKeyEnv?: string; memberId?: string; model?: string
}) {
  return mutation<DraftResult>(`${control}/members/test`, token, body)
}

export function createMember(token: string, body: ChannelFields & ChannelAuth & {
  protocol: MemberProtocol; templateId?: string
}) {
  const { apiKey, apiKeyEnv, ...fields } = body
  return mutation<{ member: Member }>(`${control}/members`, token, {
    ...fields, ...(fields.authMode === 'env' ? { apiKeyEnv } : { apiKey }),
  })
}

export function patchMember(token: string, id: string, body: ChannelPatch) {
  const { apiKey, apiKeyEnv, ...fields } = body
  return mutation<{ member: Member }>(`${control}/members/${encodeURIComponent(id)}`, token, {
    ...fields, ...(fields.authMode === 'env' ? { apiKeyEnv } : { apiKey }),
  }, 'PATCH')
}

export function deleteMemberKey(token: string, id: string) {
  return mutation<{ member: Member }>(`${control}/members/${encodeURIComponent(id)}/key`, token, {}, 'DELETE')
}

export function deleteMember(token: string, id: string) {
  return mutation<{ removed: string; tombstone: MemberTombstone }>(`${control}/members/${encodeURIComponent(id)}`, token, {}, 'DELETE')
}

export function patchSettings(token: string, body: Partial<SettingsFields>) {
  return mutation<{ settings: Settings }>(`${control}/settings`, token, body, 'PATCH')
}

export function refreshCatalog(id: string, token: string) {
  return mutation<{ fetchedCount: number; modelsUpdatedAt: string | null }>(`${control}/models/${encodeURIComponent(id)}/refresh`, token, {})
}

export function updateRoom(id: string, token: string, patch: Partial<Omit<Room, 'id'>>) {
  return mutation<{ room: Room }>(`${control}/rooms/${encodeURIComponent(id)}`, token, patch, 'PATCH')
}

function approvalsUrl(roomId: string) {
  return `${control}/rooms/${encodeURIComponent(roomId)}/approvals`
}

export function listApprovals(roomId: string, token: string, signal?: AbortSignal) {
  return request<{ approvals: ApprovalRecord[] }>(approvalsUrl(roomId), {
    headers: { 'X-Control-Token': token }, signal, cache: 'no-store',
  })
}

export function resolveApproval(roomId: string, approvalId: string, token: string, payload: {
  decision: ApprovalDecision; tier?: ApprovalTier; ackR6?: boolean
}) {
  return mutation<{ approval: ApprovalRecord }>(`${approvalsUrl(roomId)}/${encodeURIComponent(approvalId)}/resolve`, token, payload)
}

export function replayApproval(roomId: string, approvalId: string, token: string) {
  return mutation<{ approval: ApprovalRecord }>(`${approvalsUrl(roomId)}/${encodeURIComponent(approvalId)}/replay`, token, {})
}

function approvalStage({ decision }: ApprovalRecord) {
  return decision === 'pending' ? 0 : decision === 'expired' ? 1 : 2
}

export function useBootstrap() {
  const [data, setData] = useState<Bootstrap>()
  const [error, setError] = useState('')
  const revision = useRef(0)
  const inFlight = useRef<AbortController | null>(null)
  const refresh = useCallback(async () => {
    inFlight.current?.abort()
    const controller = new AbortController()
    inFlight.current = controller
    const { signal } = controller
    const currentRevision = ++revision.current
    try {
      const next = await request<BootstrapResponse>(`${control}/bootstrap`, { signal })
      if (!signal.aborted && currentRevision === revision.current) {
        setData({ ...next, templates: next.templates?.map(template => ({
          ...template, label: template.label ?? template.title ?? template.id,
        })) })
        setError('')
      }
    } catch (error) {
      if (!signal.aborted && currentRevision === revision.current) setError(error instanceof Error ? error.message : '控制面暂不可用')
    } finally {
      if (inFlight.current === controller) inFlight.current = null
    }
  }, [])

  useEffect(() => {
    void refresh()
    const timer = window.setInterval(() => void refresh(), 30_000)
    return () => { inFlight.current?.abort(); window.clearInterval(timer) }
  }, [refresh])

  const update = useCallback((room: Room) => {
    revision.current++
    setData(current => {
      if (!current) return current
      const found = current.rooms.some(item => item.id === room.id)
      return { ...current, rooms: found ? current.rooms.map(item => item.id === room.id ? room : item) : [room, ...current.rooms] }
    })
  }, [])
  const removeRoom = useCallback((id: string) => {
    revision.current++
    setData(current => current && { ...current, rooms: current.rooms.filter(room => room.id !== id) })
  }, [])
  const updateSettings = useCallback((settings: Settings) => {
    inFlight.current?.abort()
    revision.current++
    setData(current => current && { ...current, settings })
  }, [])
  const updateProject = useCallback((project: Project) => {
    revision.current++
    setData(current => current && { ...current, projects: current.projects.some(item => item.id === project.id)
      ? current.projects.map(item => item.id === project.id ? project : item)
      : [...current.projects, project] })
  }, [])
  return { data, error, refresh, update, removeRoom, updateSettings, updateProject }
}

export function useRoom(id: string | undefined, token: string | undefined, update: (room: Room) => void, removeRoom: (id: string) => void, catalogKey: string) {
  const [data, setData] = useState<RoomDetail>()
  const activity = useMemo(createActivityFeed, [id])
  const [failure, setFailure] = useState<{ id: string; message: string }>()
  const [deletedId, setDeletedId] = useState<string>()
  const [connection, setConnection] = useState<Connection>('connecting')
  const [revision, setRevision] = useState(0)
  const [approvalState, setApprovalState] = useState<{ id: string; records: ApprovalRecord[]; error: string }>()
  const refreshApprovalsRef = useRef<() => Promise<void>>(async () => {})
  const refreshApprovals = useCallback(() => refreshApprovalsRef.current(), [])
  const receiveApprovalRef = useRef<(approval: ApprovalRecord) => void>(() => {})
  const receiveApproval = useCallback((approval: ApprovalRecord) => receiveApprovalRef.current(approval), [])
  const reload = useCallback(() => setRevision(value => value + 1), [])
  const updateRoom = (room: Room) => {
    update(room)
    setData(current => current?.room.id === room.id ? { ...current, room } : current)
    reload()
  }

  useEffect(() => {
    if (!id) return
    const controller = new AbortController()
    let stream: EventSource | undefined
    setFailure(undefined)
    setConnection('connecting')
    const url = `${control}/rooms/${id}`
    function mergeApprovals(updates: ApprovalRecord[], error?: string, liveDuringRequest?: Set<string>) {
      if (!id || controller.signal.aborted) return
      setApprovalState(current => {
        const previous = current?.id === id ? current : undefined
        const records = new Map(previous?.records.map(record => [record.id, record]))
        if (liveDuringRequest) {
          const active = new Set(updates.map(record => record.id))
          for (const record of records.values()) {
            if (approvalStage(record) < 2 && !active.has(record.id) && !liveDuringRequest.has(record.id)) records.delete(record.id)
          }
        }
        for (const approval of updates) {
          if (approval.roomId !== id) continue
          const original = approval.replayOf ? records.get(approval.replayOf) : undefined
          if (original?.decision === 'expired') records.set(original.id, { ...original, decision: 'replayed' })
          const old = records.get(approval.id)
          // A replayed SSE event or an older list response must never reopen a resolved card.
          if (!old || approvalStage(old) < approvalStage(approval)) {
            records.delete(approval.id)
            records.set(approval.id, approval)
          }
        }
        return { id, records: [...records.values()], error: error ?? previous?.error ?? '' }
      })
    }
    let approvalRequest = 0
    let liveApprovals = new Set<string>()
    function receiveRoomApproval(approval: ApprovalRecord) {
      if (approval.roomId !== id) return
      liveApprovals.add(approval.id)
      if (approval.replayOf) liveApprovals.add(approval.replayOf)
      mergeApprovals([approval])
    }
    async function refreshRoomApprovals() {
      if (!id || !token || controller.signal.aborted) return
      const requestId = ++approvalRequest
      const liveDuringRequest = liveApprovals = new Set<string>()
      try {
        const { approvals } = await listApprovals(id, token, controller.signal)
        if (requestId === approvalRequest) mergeApprovals(approvals, '', new Set(liveDuringRequest))
      } catch (error) {
        if (requestId === approvalRequest) mergeApprovals([], error instanceof Error ? error.message : '审批列表暂不可用')
      }
    }
    refreshApprovalsRef.current = refreshRoomApprovals
    receiveApprovalRef.current = receiveRoomApproval
    void request<RoomDetail>(url, { signal: controller.signal }).then(initial => {
      if (controller.signal.aborted) return
      setData(current => current?.room.id !== id ? initial : {
        ...initial, members: initial.members.map(member => member.degraded === undefined ? {
          ...member, degraded: current.members.find(previous => previous.id === member.id)?.degraded,
        } : member),
      })
      stream = new EventSource(`${url}/events?after=${initial.cursor}`)
      let receivedHello = false
      void refreshRoomApprovals()
      stream.addEventListener('hello', () => {
        setConnection('online')
        if (receivedHello) void refreshRoomApprovals()
        receivedHello = true
      })
      stream.addEventListener('error', event => { if (!(event instanceof MessageEvent)) setConnection('reconnecting') })
      stream.addEventListener('approval', (event: MessageEvent<string>) => {
        const payload = JSON.parse(event.data) as ApprovalRecord | { approval: ApprovalRecord }
        receiveRoomApproval('approval' in payload ? payload.approval : payload)
      })
      stream.addEventListener('degraded', (event: MessageEvent<string>) => {
        const { seq, memberId, degraded, reason, detail } = JSON.parse(event.data) as {
          seq: number; memberId: string; degraded?: Member['degraded']; reason?: string; detail?: string
        }
        const state = degraded === undefined && reason ? { reason, detail } : degraded
        if (state === undefined) return
        setData(current => current?.room.id === id && current.cursor < seq ? {
          ...current, cursor: seq, members: current.members.map(member => member.id === memberId
            ? { ...member, degraded: state } : member),
        } : current)
      })
      activity.bind(stream, controller.signal, ({ seq, message }) => {
        if (message.memberId === 'galax' && message.galax && !message.partial) window.dispatchEvent(new Event('galax:quota-refresh'))
        setData(current => current?.room.id === id && current.cursor < seq
          ? { ...current, messages: [...current.messages, message], cursor: seq } : current)
      })
      stream.addEventListener('status', (event: MessageEvent<string>) => {
        const { seq, memberId, status, note, elapsedMs } = JSON.parse(event.data) as {
          seq: number; memberId: string; status: MemberStatus; note?: string; elapsedMs?: number
        }
        setData(current => current?.room.id === id && current.cursor < seq ? {
          ...current, cursor: seq, members: current.members.map(member => member.id === memberId
            ? { ...member, status, detail: note, elapsedMs } : member),
        } : current)
      })
      stream.addEventListener('receipt', (event: MessageEvent<string>) => {
        const { seq, refSeq, memberId, state } = JSON.parse(event.data) as MessageRead & { seq: number; refSeq: number }
        setData(current => current?.room.id === id && current.cursor < seq ? {
          ...current, cursor: seq,
          messages: current.messages.map(message => {
            if (message.seq !== refSeq) return message
            const reads = [...(message.reads ?? [])]
            const index = reads.findIndex(read => read.memberId === memberId)
            if (index < 0) reads.push({ memberId, state })
            else if (reads[index].state !== 'silent') reads[index] = { memberId, state }
            return { ...message, reads }
          }),
        } : current)
      })
      stream.addEventListener('relay', (event: MessageEvent<string>) => {
        const relay = JSON.parse(event.data) as RelayState & { seq: number }
        setData(current => current?.room.id === id && current.cursor < relay.seq
          ? { ...current, cursor: relay.seq, relay } : current)
      })
      stream.addEventListener('action', (event: MessageEvent<string>) => {
        const action = JSON.parse(event.data) as PendingAction & { seq: number }
        setData(current => {
          if (current?.room.id !== id || current.cursor >= action.seq) return current
          const actions = [...(current.actions ?? [])]
          const index = actions.findIndex(item => item.actionId === action.actionId)
          if (index < 0) actions.push(action)
          else actions[index] = action
          return { ...current, cursor: action.seq, actions }
        })
      })
      stream.addEventListener('change', (event: MessageEvent<string>) => {
        const { seq, ...change } = JSON.parse(event.data) as ChangeRecord & { seq: number }
        setData(current => {
          if (current?.room.id !== id || current.cursor >= seq) return current
          const changes = [...(current.changes ?? [])]
          const index = changes.findIndex(item => item.changeId === change.changeId)
          if (index < 0) changes.push(change)
          else changes[index] = { ...changes[index], ...change }
          return { ...current, cursor: seq, changes }
        })
      })
      stream.addEventListener('room', (event: MessageEvent<string>) => {
        update((JSON.parse(event.data) as { room: Room }).room)
        reload()
      })
      stream.addEventListener('deleted', () => {
        stream?.close()
        removeRoom(id)
        setDeletedId(id)
      })
    }).catch(error => {
      if (controller.signal.aborted) return
      setFailure({ id, message: error instanceof Error ? error.message : '房间暂不可用' })
      setConnection('offline')
    })
    return () => {
      controller.abort()
      stream?.close()
      refreshApprovalsRef.current = async () => {}
      receiveApprovalRef.current = () => {}
    }
  }, [id, token, update, removeRoom, revision, reload, catalogKey, activity])

  const deleted = deletedId !== undefined && deletedId === id
  const approvals = approvalState?.id === id ? approvalState : undefined
  return { data: !deleted && data?.room.id === id ? data : undefined, error: failure?.id === id ? failure?.message : undefined, connection, reload, updateRoom, deleted, approvals, refreshApprovals, receiveApproval, activity }
}

export function getFileMeta(token: string, { rootKind, rootId, path }: FileTarget, signal?: AbortSignal) {
  return request<FileMeta>(`${control}/file/meta?${new URLSearchParams({ rootKind, rootId, path })}`, {
    headers: { 'X-Control-Token': token }, signal, cache: 'no-store',
  })
}

export function openFile(token: string, { rootKind, rootId, path }: FileTarget, mode: FileOpenMode = 'open') {
  return mutation<{ ok: true }>(`${control}/file/open`, token, { rootKind, rootId, path, mode })
}
