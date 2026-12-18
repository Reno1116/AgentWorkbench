export type MemberStatus = 'idle' | 'working' | 'awaiting' | 'error' | 'offline' | 'disabled' | 'missing'
export type MemberProtocol = 'openai' | 'anthropic'
export type MemberTemplate = { id: string; name: string; protocol: MemberProtocol; baseUrl: string; vendor: string }
export type MemberTombstone = { label: string; vendor: string; removedAt: string }

export type ChannelAccess = Record<'install' | 'connect' | 'models' | 'autoCall' | 'relay', boolean>

export type Member = {
  channelAccess?: ChannelAccess
  supportsVision?: boolean
  id: string
  origin?: 'builtin' | 'custom'
  kind?: 'api' | 'cli'
  protocol?: MemberProtocol | null
  authMode?: 'stored' | 'env' | 'cli'
  apiKeyEnv?: string | null
  hasKey?: boolean
  templateId?: string | null
  baseUrl?: string | null
  configState?: 'configured' | 'unconfigured'
  configReason?: 'ok' | 'no_key' | 'no_model' | 'scope_mismatch' | 'env_missing' | 'cli_missing' | 'cli_unauthed'
  enabled?: boolean
  gated?: boolean
  label: string
  displayName?: string
  avatar?: string
  vendor?: string
  accountKind?: 'company' | 'personal' | 'third-party'
  status: MemberStatus
  available: boolean
  writeCapable?: boolean
  degraded?: { reason: string; detail?: string } | null
  accessType?: 'cli' | 'api'
  modelsSource?: 'preset' | 'provider' | 'agy' | 'broco' | 'gateway'
  modelsStale?: boolean
  writeTransport?: 'broco' | 'none' | 'claude-stream' | 'codex-app' | 'acp' | 'ssh-stream' | 'native' | string
  supportedModels: string[]
  allowCustomModel: boolean
  supportedEfforts: string[]
  modelEfforts?: Record<string, string[]>
  defaultModel?: string
  detail?: string
  elapsedMs?: number
}

export type Project = { id: string; label: string; root: string }
export type RosterSeat = { tier: 1 | 2; alwaysReply?: boolean; canDispatch?: boolean; instruction?: string }
export type RoomSwitches = {
  autoStart?: boolean; onlyChairReads?: boolean; autoReview?: boolean; autoMerge?: boolean
  discussion?: boolean; discussionMaxRounds?: number
}
export type RoomTemplate = Required<RoomSwitches> & {
  id: string; label: string; description?: string; memberIds: string[]; chair: string
  roster: Record<string, RosterSeat>; maxRelay: number; dailyBudget: number
}
export type MessageRead = { memberId: string; state: 'read' | 'silent' }
export type InterjectReceipt = {
  outcome: 'injected' | 'queued' | 'queued_local' | 'rejected' | 'uncertain'
  targetMemberId: string
  message: string
}
export type SendMessageReceipt =
  | { route: 'wave' | 'side'; seq: number; routed: string[]; skipped: { memberId: string; status: string }[] }
  | ({ route: 'interject' } & InterjectReceipt)
export type RelayState = {
  epoch?: number; round?: number; depth?: number; maxRelay?: number
  status: 'idle' | 'running' | 'awaiting-user' | 'stopped'; reason?: string; pendingWave?: unknown
}
export type PendingAction = {
  actionId: string; kind: 'dispatch' | 'apply'; status: 'awaiting' | 'accepted' | 'rejected' | 'done'
  sourceSeq: number; fromMemberId: string; targetMemberId: string; task: string; at?: string
  core?: boolean
}
export type Room = RoomSwitches & {
  authorizedRoots?: string[]
  allowMemberWrite?: boolean
  approvalTier?: ApprovalTier
  memberModels?: Record<string, MemberOverride>
  id: string; title: string; project: string; chair: string; memberIds: string[]; createdAt: string; archived: boolean
  schema?: 1 | 2; roster?: Record<string, RosterSeat>; maxRelay?: number; dailyBudget?: number; templateId?: string; guests?: string[]
}
export type ApprovalTier = 'auto' | 'full'
export type ApprovalDecision = 'allow' | 'deny' | 'allow_session'
export type ApprovalRecord = {
  id: string
  roomId: string
  runId?: string | null
  sessionId?: string | null
  memberId: string | null
  kind: 'tool_call' | 'changeset_merge'
  tier: ApprovalTier
  tool: { name: string; target?: string | null; command?: string | null; risk?: string | null }
  decision: 'pending' | ApprovalDecision | 'expired' | 'superseded' | 'replayed'
  reason?: string | null
  rule?: string | null
  actor?: string | null
  deadlineAt?: number | string
  expiresInMs?: number
  replayOf?: string | null
  diffRef?: string | null
}
export type RoomRoster = Pick<Room, 'memberIds' | 'chair'>
export type RoomFormFields = RoomRoster & RoomSwitches & Pick<Room, 'allowMemberWrite' | 'approvalTier'> & {
  title: string; project: string; templateId?: string; roster?: Room['roster']; dailyBudget?: number; maxRelay?: number
}
export type MemberOverride = { model: string; effort: string }
export type MemberProfile = { name?: string; avatar?: string }
export type MemberProfilePatch = { name?: string | null; avatar?: string | null }
export type SettingsFields = Pick<RoomSwitches, 'autoStart' | 'onlyChairReads'> & {
  defaultMemberIds: string[]; defaultChair: string; memberOverrides: Record<string, MemberOverride>
  dailyBudget?: number; memberProfiles?: Record<string, MemberProfilePatch>
  showUnconfiguredMembers?: boolean
}
export type Settings = Omit<SettingsFields, 'memberProfiles'> & { schema: 1; memberProfiles?: Record<string, MemberProfile> }
export type ProviderId = string
export type ProviderInfo = {
  id: ProviderId; configured: boolean; keySource?: 'none' | 'saved' | 'local-claude'
  baseUrl: string; model: string; models: string[]; modelsFetchedAt: string | null; lockedBaseUrl?: string
}
export type ProviderPatch = Partial<Pick<ProviderInfo, 'baseUrl' | 'model'>> & { apiKey?: string; clearKey?: boolean }

export type GalaxOptions = {
  modality: 'image' | 'video' | 'audio' | 'model_3d' | 'assets'; mode: 'draft' | 'upgrade'; model?: string
  intent?: 'generate' | 'multiview-generate' | 'multiview-edit' | 'layer-decompose' | 'enhance' | 'operation' | 'upload' | 'download'
  audioMode?: 'text_to_audio' | 'reference_to_audio' | 'audio_separation' | 'video_dubbing'
  exportFormat?: 'glb' | 'fbx' | 'obj'
  operation?: 'retopo' | 'convert' | 'rig'
  assetId?: string
  draftJobId?: string; resolution?: '1080p' | '4K'
}
export type MessageAttachment = { id: string; filename: string; mime: string; bytes: number; url: string }
export type GalaxSendOptions = { mode?: 'read_only'; mentions?: string[]; galax?: GalaxOptions; attachments?: string[] }
export type GalaxUpgrade = (result: GalaxResult, resolution: NonNullable<GalaxOptions['resolution']>) => Promise<void>
type GalaxField = {
  key: string
  visibleWhen?: Record<string, string | string[]>
} & (
  | { key: 'attachments'; kind: string | string[]; min: number; max: number; roles?: string[] }
  | { type: 'text' | 'select'; options?: readonly string[]; required?: boolean; requiredWhen?: Record<string, string>; requiredWithout?: 'attachments' }
)
export type GalaxCapabilities = {
  ok: boolean; artCliVersion: string | null; cachedAt: string; degraded: boolean
  tabs: {
    key: GalaxOptions['modality']; label: string; enabled: boolean; defaultModel: string | null
    models: { key: string; displayName: string; provider: string; operations: string[]; modes: { key: string; displayName: string }[] }[]
    intents: NonNullable<GalaxOptions['intent']>[]
    fieldsByIntent: Partial<Record<NonNullable<GalaxOptions['intent']>, GalaxField[]>>
    defaultsByMode?: Partial<Record<NonNullable<GalaxOptions['audioMode']>, { targetLanguage: string }>>
  }[]
}

export type GalaxArtifact = {
  filename: string; mime: string; bytes: number; url: string
  kind?: 'image' | 'video' | 'audio' | 'model3d' | 'zip'
}

export type GalaxResult = {
  jobId: string; startedAt: string; durationMs: number; model: string
  modelKey?: string | null
  modality?: GalaxOptions['modality']; mode?: GalaxOptions['mode']; isDraft?: boolean; canUpgrade?: boolean; remoteJobId?: string | null
  remoteAssetId?: string
  artifacts: GalaxArtifact[]
}

export type GalaxQuota =
  | { status: 'unconfigured' }
  | { status: 'error'; message: string }
  | {
    status: 'ready'; currency: 'CNY'; fetchedAt: string
    week: { limit: number | null; used: number; remain: number | null }
    month: { limit: number | null; used: number; remain: number | null }
    concurrency: { used: number; limit: number }
    rateLimit: { used: number; limit: number; windowSeconds: number }
  }

export type ActivityStep = {
  kind: 'text' | 'thinking' | 'tool'
  text?: string
  label?: string
  detail?: string
  id?: string
  elapsedMs: number
  endMs?: number
  failed?: boolean
}

export type RunActivity = {
  runId: string
  memberId: string
  memberLabel: string
  startedAt: string
  steps: ActivityStep[]
  closed?: boolean
}

export type ChatMessage = {
  readOnly?: boolean
  runId?: string
  steps?: ActivityStep[]
  attachments?: MessageAttachment[]
  galax?: GalaxResult
  id: string
  seq: number
  role: 'user' | 'member' | 'system'
  memberId?: string
  memberLabel?: string
  from?: string
  kind: 'chat' | 'dispatch' | 'status'
  text: string
  at: string
  replyTo?: string
  routed?: string[]
  partial?: boolean
  reads?: MessageRead[]
  guest?: boolean
}

export type QuotaAccount = {
  id: string
  status?: string
  updatedAt?: string | null
  maxAgeSeconds?: number
  source?: string
  reserveFloor?: number
  mode?: 'local' | 'remote' | 'snapshot'
  available?: boolean
  balances?: { currency: string; total: string | null; granted?: string | null; toppedUp?: string | null }[]
  message?: string
  missing?: string[]
  windows?: { id: string; label: string; minutes: number; remainingPercent: number | null; resetsAt?: string | null }[]
  budgets?: { id: string; label: string; period?: string | null; interval?: number | null; limit: string | null; remaining: string | null; resetsAt?: string | null }[]
}

export type Bootstrap = {
  token: string; rooms: Room[]; projects: Project[]; members: Member[]; settings: Settings
  roomActivity?: Record<string, number>
  quotas: { accounts: QuotaAccount[] }; providers?: Partial<Record<ProviderId, ProviderInfo>>
  memberTemplates?: MemberTemplate[]; tombstones?: Record<string, MemberTombstone>
  modelsUpdatedAt?: string | null
  templates?: RoomTemplate[]
}
export type ChangeFile = { path: string; added: number; removed: number; binary?: boolean }
export type ChangeRecord = {
  changeId: string; roomId?: string; memberId: string
  status: 'preparing' | 'awaiting' | 'applied' | 'discarded' | 'stale' | 'too_large' | 'ignored_only' | 'reviewing' | 'needs_human' | 'verifying' | 'reverted'
  review?: {
    round: number; reviewerId: string | null; verdict: 'pass' | 'block' | null
    blockers: { file: string; line: number; message: string }[]; reason?: string; at: string
  }
  limitReason?: string; patchBytes?: number; ignoredPaths?: string[]
  baseSha?: string; files?: ChangeFile[]; added?: number; removed?: number; truncated?: boolean
  auto?: boolean; verify?: { ok: boolean; ms?: number; reason?: string }; revertedAt?: string
  autoMergeReason?: string
  suggestedCommit?: string
  conflict?: { code?: string; reason: string; files?: string[]; options?: string[] }
  at?: string; updatedAt?: string
}
export type ChangeDiff = { changeId: string; diff: string; truncated: boolean }
export type RoomDetail = {
  room: Room; members: Member[]; messages: ChatMessage[]; cursor: number
  relay?: RelayState; actions?: PendingAction[]; changes?: ChangeRecord[]; dailyDispatches?: number
}
export type HistorySummary = {
  id: string
  title: string
  project: string
  preview?: string
  worker?: string
  workerLabel?: string
  caller?: string
  origin?: string
  statusLabel?: string
  updatedAt?: string | null
}
export type HistoryRecord = HistorySummary & {
  sourceLabel?: string
  warning?: string
  messages: { id: string; kind: string; from: string; to?: string; at: string | null; text: string; round?: number; timeLabel?: string }[]
}

export function time(value?: string | null) {
  if (!value || !Number.isFinite(Date.parse(value))) return ''
  return new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(value))
}

export function date(value: string) {
  return new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' }).format(new Date(value))
}

export type FileTarget = { rootKind: 'room' | 'global'; rootId: string; path: string }
export type FileOpenMode = 'open' | 'reveal'
export type FileMeta = {
  ok: true; name: string; relPath: string; absPath: string; size: number; mtime: string
  kind: 'text' | 'markdown' | 'binary' | 'too-large'; encoding: string | null; content?: string; truncated: boolean
}
