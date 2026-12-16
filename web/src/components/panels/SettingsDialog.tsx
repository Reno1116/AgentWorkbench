import { useEffect, useMemo, useRef, useState } from 'react'
import { ApiError, deleteMember, deleteMemberKey, patchMember, refreshCatalog } from '../../api'
import type { Member, MemberOverride, MemberProfilePatch, MemberTemplate, MemberTombstone, ProviderInfo, Room, RoomRoster, Settings, SettingsFields } from '../../types'
import { effortLabel, effortsForModel, isKnownEfforts, joinAgyModel, parseAgyModel, selectAgyEffort, splitAgyModel } from '../../lib/efforts'
import { AccountBadge, Avatar, memberName } from '../Identity'
import { X } from 'lucide-react'
import { RelaySwitches, RosterFields } from './RoomFormDialog'
import { Button } from '../ui/button'
import { Card } from '../ui/card'
import { Dialog } from '../ui/dialog'
import { Input } from '../ui/input'
import { Segmented } from '../ui/segmented'
import { Content as InlineDropdownContent } from '@radix-ui/react-dropdown-menu'
import { DropdownMenu, DropdownMenuItem, DropdownMenuTrigger } from '../ui/dropdown-menu'
import { Badge } from '../ui/badge'
import { Switch } from '../ui/switch'
import { AddChannelDialog, configReasons, protocolLabels } from './AddChannelDialog'
import { ModelField } from './ModelField'
import { MemberProfilesCard } from './MemberProfilesCard'
import { ChannelPermissions } from './ChannelPermissions'
import { DesktopUpdateSettings } from './DesktopUpdateSettings'
import { QuotaDisplaySettings } from './QuotaDisplaySettings'
import { AppearanceSettingsCard } from '../../theme/AppearanceSettingsCard'
import { UnsavedSettingsDialog } from './UnsavedSettingsDialog'
import { settingsDraftError, settingsDraftKey, settingsDraftPayload } from './settings-draft'

const defaultOverride = { model: '', effort: '' }
type Feedback = { success: boolean; text: string }
type SettingsTab = 'workbench' | 'personalization'
const settingsTabs: readonly { value: SettingsTab; label: string }[] = [
  { value: 'workbench', label: '工作台设置' },
  { value: 'personalization', label: '个性化设置' },
]
const avatarTypes = ['image/png', 'image/jpeg', 'image/webp']

async function decodeAvatar(file: File) {
  if (typeof createImageBitmap === 'function') {
    try { return await createImageBitmap(file) } catch { /* Fall back to the browser image decoder. */ }
  }
  const url = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })
  const image = new Image()
  image.src = url
  await image.decode()
  return image
}

async function prepareAvatar(file: File) {
  if (file.size > 4 * 1024 * 1024) throw new Error('图片源文件不能超过 4 MB')
  if (!avatarTypes.includes(file.type)) throw new Error('请选择 PNG、JPEG 或 WebP 图片')
  const header = new Uint8Array(await file.slice(0, 12).arrayBuffer())
  const matches = (signature: number[], offset = 0) => signature.every((byte, index) => header[offset + index] === byte)
  const valid = file.type === 'image/png' ? matches([0x89, 0x50, 0x4e, 0x47])
    : file.type === 'image/jpeg' ? matches([0xff, 0xd8, 0xff])
      : matches([0x52, 0x49, 0x46, 0x46]) && matches([0x57, 0x45, 0x42, 0x50], 8)
  if (!valid) throw new Error('图片内容与文件格式不匹配')
  const image = await decodeAvatar(file).catch(() => { throw new Error('无法读取这张图片') })
  try {
    const canvas = document.createElement('canvas')
    const context = canvas.getContext('2d')
    if (!context) throw new Error('浏览器无法处理图片')
    const width = image instanceof HTMLImageElement ? image.naturalWidth : image.width
    const height = image instanceof HTMLImageElement ? image.naturalHeight : image.height
    const side = Math.min(width, height)
    for (const size of [128, 96]) {
      canvas.width = canvas.height = size
      context.drawImage(image, (width - side) / 2, (height - side) / 2, side, side, 0, 0, size, size)
      for (const quality of [0.85, 0.7, 0.55]) {
        const url = canvas.toDataURL('image/webp', quality)
        const encoded = url.slice(url.indexOf(',') + 1)
        const bytes = encoded.length * 3 / 4 - (encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0)
        if (url.startsWith('data:image/') && url.length <= 64 * 1024 && bytes <= 48 * 1024) return url
        if (url.startsWith('data:image/png')) break
      }
    }
    throw new Error('图片压缩后仍超过头像大小限制')
  } finally {
    if (!(image instanceof HTMLImageElement)) image.close()
  }
}

const providerOrder = ['gala', 'glm', 'deepseek']

function hasCatalog(member: Member) {
  return Boolean(member.modelsSource && member.modelsSource !== 'preset')
}

function catalogError(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 429) return '刷新过于频繁，请稍后再试'
    if (error.code === 'PROVIDER_UNCONFIGURED') return '请先保存渠道凭据，再刷新模型列表'
  }
  return '暂时无法刷新模型列表，请检查渠道配置后重试'
}

export function ModelEffortFields({ member, override, change, disabled, confirmCustom, defaultLabel }: {
  member: Member; override: MemberOverride; change: (value: MemberOverride) => void
  disabled: boolean; confirmCustom?: boolean; defaultLabel?: string
}) {
  const gemini = member.id === 'gemini'
  const catalog = useMemo(() => gemini ? splitAgyModel(member.supportedModels) : undefined, [gemini, member.supportedModels])
  const selected = gemini ? parseAgyModel(override.model) : { base: override.model, effort: override.effort }
  const efforts = useMemo(() => catalog
    ? catalog.effortsByBase.get(selected.base) ?? []
    : effortsForModel(member, selected.base), [catalog, member, selected.base])
  const stale = gemini && Boolean(override.model) && !member.supportedModels.includes(override.model)
  const modelFieldMember = catalog ? { ...member, supportedModels: catalog.models, allowCustomModel: false } : member
  const unsetEffort = gemini ? '选择强度' : '渠道默认'
  const savedEffort = efforts.includes(selected.effort) ? selected.effort : ''
  const canUseBareModel = gemini && member.supportedModels.includes(selected.base)
  const fallback = !gemini && (member.accessType === 'api' || providerOrder.some(id => id === member.id))
    && efforts.length > 0 && !isKnownEfforts(member, selected.base)
  const hint = efforts.length === 0
    ? gemini
      ? selected.base ? '该模型不区分思考强度' : '请先选择模型'
      : '该模型不提供可选思考强度'
    : fallback ? '未获取到上游档位，使用通用档位，可点刷新模型' : ''

  function changeModel(model: string) {
    if (catalog) {
      const effort = selectAgyEffort(catalog.effortsByBase.get(model) ?? [], selected.effort)
      change({ model: joinAgyModel(model, effort), effort: '' })
      return
    }
    change({ model, effort: effortsForModel(member, model).includes(override.effort) ? override.effort : '' })
  }

  function changeEffort(effort: string) {
    change(gemini ? { model: joinAgyModel(selected.base, effort), effort: '' } : { model: override.model, effort })
  }

  return <div className="grid min-w-0 grid-cols-[minmax(0,3fr)_minmax(0,2fr)] items-start gap-2">
    <div className="grid min-w-0 gap-1">
      <ModelField member={modelFieldMember} value={stale ? override.model : selected.base} disabled={disabled}
        confirmCustom={confirmCustom} defaultLabel={defaultLabel} change={changeModel} />
      {stale && <p className="wb-caption break-all text-t2">{override.model}（目录中不存在）</p>}
    </div>
    <div className="grid min-w-0 gap-1">
      <select className="wb-select min-w-0" aria-label={`${member.label} 思考强度`} disabled={disabled || !efforts.length}
        title={hint || undefined} value={savedEffort} onChange={event => changeEffort(event.target.value)}>
        {(!gemini || !savedEffort || canUseBareModel) && <option value="" disabled={gemini && !canUseBareModel}>
          {canUseBareModel ? '模型默认' : unsetEffort}
        </option>}
        {efforts.map(effort => <option key={effort} value={effort}>{effortLabel(effort)}</option>)}
      </select>
      {hint && <p className="wb-caption text-t2">{hint}</p>}
    </div>
  </div>
}

function qualified(member: Member) {
  return member.configState !== 'unconfigured' && member.enabled !== false
}

function ModelSettingsRow({ member, pull, refreshing, override, change, disabled, configure, toggle, remove, token, refresh }: {
  token: string; refresh: () => Promise<void>
  member: Member; pull?: () => Promise<void>; refreshing: boolean
  override: MemberOverride; change: (value: MemberOverride) => void; disabled: boolean
  configure: () => void; toggle: () => void; remove: (kind: 'channel' | 'key') => void
}) {
  const [error, setError] = useState('')
  const { id, label, modelsStale, enabled, configState, configReason } = member
  const custom = member.origin === 'custom'
  const unconfigured = configState === 'unconfigured'

  async function refreshModels() {
    setError('')
    try { await pull?.() } catch (error) { setError(catalogError(error)) }
  }

  return <div className={`grid min-w-0 gap-2 py-2 ${enabled === false ? 'opacity-60' : ''}`}>
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <Avatar id={id} accountKind={member.accountKind} vendor={member.vendor} src={member.avatar} small />
      <strong className="min-w-0 truncate wb-title-md" title={label}>{memberName(member)}</strong>
      <AccountBadge kind={member.accountKind} />
      {member.protocol && <Badge>{protocolLabels[member.protocol]}</Badge>}
      {member.authMode === 'env' && <Badge title={member.apiKeyEnv ?? undefined}>环境变量</Badge>}
      {enabled === false && <Badge>已停用</Badge>}
      {member.gated && <Badge variant="warn">门禁关闭</Badge>}
      <span className={`inline-flex items-center gap-1 wb-caption ${unconfigured ? 'text-warn' : 'text-ok'}`}>
        <span className="size-1.5 rounded-full bg-current" aria-hidden="true" />
        {unconfigured ? (configReason && configReasons[configReason]) || '未配置' : '已配置'}
      </span>
      <div className="ml-auto flex gap-1">
        {pull && <Button size="sm" disabled={disabled || refreshing} aria-label={`刷新 ${label} 模型列表`}
          onClick={() => void refreshModels()}>{refreshing ? '刷新中…' : '刷新'}</Button>}
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild><Button size="sm" aria-label={`${label} 操作`} disabled={disabled}>⋯</Button></DropdownMenuTrigger>
          {/* Keep the menu inside the native modal's top layer. */}
          <InlineDropdownContent align="end" sideOffset={4}
            className="z-40 min-w-32 rounded-md border border-line bg-raised p-1 wb-body text-t1 shadow-lg">
            <DropdownMenuItem onSelect={configure}>{custom ? '编辑' : '重新配置'}</DropdownMenuItem>
            <DropdownMenuItem onSelect={toggle}>{enabled === false ? '启用' : '停用'}</DropdownMenuItem>
            {custom && <DropdownMenuItem className="text-danger" onSelect={() => remove('channel')}>删除</DropdownMenuItem>}
            {!custom && (member.kind ?? member.accessType) === 'api' && member.hasKey &&
              <DropdownMenuItem className="text-danger" onSelect={() => remove('key')}>清除 Key</DropdownMenuItem>}
          </InlineDropdownContent>
        </DropdownMenu>
      </div>
    </div>
    <ModelEffortFields member={member} override={override} change={change} disabled={disabled || !qualified(member)} />
    <ChannelPermissions member={member} token={token} refresh={refresh} disabled={disabled || refreshing} hasCatalog={hasCatalog(member)} />
    {pull && modelsStale && <p className="wb-caption text-t2">模型列表需要更新，可点击「刷新」</p>}
    {error && <p className="wb-caption text-danger" role="alert">{error}</p>}
  </div>
}

export function SettingsDialog({ startAtChannels, members, settings, providers, rooms, memberTemplates, tombstones, token, refresh, save, close }: {
  startAtChannels?: boolean
  members: Member[]; settings: Settings; providers?: Partial<Record<string, ProviderInfo>>; token: string; refresh: () => Promise<void>
  rooms: Room[]; memberTemplates?: MemberTemplate[]; tombstones?: Record<string, MemberTombstone>
  save: (value: Partial<SettingsFields>) => Promise<void>; close: () => void
}) {
  const [tab, setTab] = useState<SettingsTab>('workbench')
  const [roster, setRoster] = useState<RoomRoster>({ memberIds: settings.defaultMemberIds, chair: settings.defaultChair })
  const [overrides, setOverrides] = useState<Record<string, MemberOverride>>({})
  const [switches, setSwitches] = useState({ autoStart: settings.autoStart ?? false, onlyChairReads: settings.onlyChairReads ?? false })
  const [dailyBudget, setDailyBudget] = useState(String(settings.dailyBudget ?? 60))
  const [pending, setPending] = useState(false)
  const [profiles, setProfiles] = useState<Record<string, MemberProfilePatch>>({})
  const [uploads, setUploads] = useState<Record<string, boolean>>({})
  const [uploadErrors, setUploadErrors] = useState<Record<string, string>>({})
  const processing = Object.values(uploads).some(Boolean)
  const [feedback, setFeedback] = useState<Feedback>()
  const [channelDialog, setChannelDialog] = useState<{ target?: Member }>()
  const [confirmation, setConfirmation] = useState<{ member: Member; kind: 'channel' | 'key' }>()
  const [channelBusy, setChannelBusy] = useState(false)
  const [channelError, setChannelError] = useState('')
  const showUnconfigured = Boolean(settings.showUnconfiguredMembers)
  const busy = pending || channelBusy
  const [exitConfirmation, setExitConfirmation] = useState(false)
  const [savedKey, setSavedKey] = useState<string>()
  const saving = useRef(false)
  const opener = useRef({ element: typeof document !== 'undefined' && document.activeElement instanceof HTMLElement ? document.activeElement : null, mounted: false })
  useEffect(() => {
    const target = opener.current
    target.mounted = true
    const heading = startAtChannels && document.getElementById('adapter-settings-heading')
    if (heading) heading.focus({ preventScroll: true })
    if (heading) heading.scrollIntoView({ block: 'start' })
    return () => {
      target.mounted = false
      // Both native dialogs must finish their own focus cleanup first.
      queueMicrotask(() => { if (!target.mounted && target.element?.isConnected) target.element.focus({ preventScroll: true }) })
    }
  }, [])
  const draft = { roster, overrides, profiles, switches, dailyBudget }
  const draftKey = settingsDraftKey(settings, draft)
  const unsaved = draftKey !== (savedKey ?? settingsDraftKey(settings))
  const dismiss = () => {
    if (busy || processing || saving.current || channelDialog || confirmation || exitConfirmation) return
    if (unsaved) setExitConfirmation(true)
    else close()
  }
  const activeIds = new Set(members.map(member => member.id))
  const retainedIds = [...new Set([...settings.defaultMemberIds, ...roster.memberIds])]
  const rosterMembers = members.filter(member => qualified(member) || retainedIds.includes(member.id)).map(member => {
    if (qualified(member)) return member
    const reason = member.enabled === false ? '已停用' : configReasons[member.configReason ?? 'no_key']
    return { ...member, displayName: `${memberName(member)}（${reason}）` }
  })
  const rosterIds = roster.memberIds.filter(id => activeIds.has(id) || !tombstones?.[id])
  const visibleRoster = { memberIds: rosterIds, chair: rosterIds.includes(roster.chair) ? roster.chair : rosterIds[0] ?? '' }
  const roomReferences = confirmation ? rooms.filter(room => {
    const { id } = confirmation.member
    return room.memberIds.includes(id) || room.chair === id || room.guests?.includes(id) || Boolean(room.roster?.[id])
  }).length : 0

  async function changeChannel(action: () => Promise<unknown>, sync = true) {
    setChannelBusy(true)
    setChannelError('')
    try {
      await action()
      if (sync) await refresh()
      setConfirmation(undefined)
    } catch (error) {
      setChannelError(error instanceof Error ? error.message : '操作失败，请重试')
    } finally { setChannelBusy(false) }
  }

  function confirmChannelChange() {
    if (!confirmation) return
    const { member: { id }, kind } = confirmation
    void changeChannel(async () => {
      if (kind === 'key') {
        await deleteMemberKey(token, id)
        return
      }
      await deleteMember(token, id)
      setRoster(current => {
        const memberIds = current.memberIds.filter(item => item !== id)
        return { memberIds, chair: current.chair === id ? memberIds[0] ?? '' : current.chair }
      })
    })
  }

  const [refreshingIds, setRefreshingIds] = useState<string[]>([])
  const [catalogFeedback, setCatalogFeedback] = useState<Feedback>()
  const autoRefreshStarted = useRef(false)
  const refreshable = members.filter(member => {
    const provider = providers?.[member.id]
    return !member.gated && member.channelAccess?.models !== false && hasCatalog(member) && qualified(member) && (
      member.configState === 'configured' || member.accessType !== 'api' || provider?.configured || provider?.keySource === 'local-claude'
    )
  })

  async function pullCatalogs(ids: string[], syncOnFailure = false) {
    setRefreshingIds(current => [...current, ...ids])
    try {
      const results = await Promise.allSettled(ids.map(id => refreshCatalog(id, token)))
      if (syncOnFailure || results.some(result => result.status === 'fulfilled')) await refresh()
      return results
    } finally {
      setRefreshingIds(current => current.filter(id => !ids.includes(id)))
    }
  }

  useEffect(() => {
    if (autoRefreshStarted.current) return
    autoRefreshStarted.current = true
    const stale = refreshable.filter(member => member.modelsStale === true).map(member => member.id)
    if (stale.length) void pullCatalogs(stale).catch(() => {})
  }, [])

  async function refreshAll() {
    setCatalogFeedback(undefined)
    try {
      const results = await pullCatalogs(refreshable.map(member => member.id), true)
      const count = results.filter(result => result.status === 'fulfilled').length
      const failed = results.length - count
      setCatalogFeedback({ success: count > 0, text: `已刷新 ${count} 个渠道${failed ? `，${failed} 个失败` : ''}` })
    } catch (error) {
      setCatalogFeedback({ success: false, text: catalogError(error) })
    }
  }

  function updateOverride(id: string, next: MemberOverride) {
    setOverrides(current => ({ ...current, [id]: next }))
    setFeedback(undefined)
  }

  function updateProfile(id: string, next: MemberProfilePatch) {
    setProfiles(current => ({ ...current, [id]: { ...current[id], ...next } }))
    setFeedback(undefined)
  }

  async function upload(id: string, file: File) {
    setUploads(current => ({ ...current, [id]: true }))
    setUploadErrors(current => ({ ...current, [id]: '' }))
    try {
      updateProfile(id, { avatar: await prepareAvatar(file) })
    } catch (error) {
      setUploadErrors(current => ({ ...current, [id]: error instanceof Error ? error.message : '无法处理头像' }))
    } finally {
      setUploads(current => ({ ...current, [id]: false }))
    }
  }

  async function submit(closeAfterSave = false) {
    if (busy || processing || saving.current) return
    const error = settingsDraftError(draft, visibleRoster)
    if (error) { setFeedback({ success: false, text: error }); return }
    saving.current = true
    setPending(true)
    setFeedback(undefined)
    try {
      await save(settingsDraftPayload(draft, visibleRoster, activeIds))
      setSavedKey(draftKey)
      setFeedback({ success: true, text: '设置已保存' })
      if (closeAfterSave) close()
    } catch (error) {
      setFeedback({ success: false, text: error instanceof Error ? error.message : '保存失败' })
    } finally { saving.current = false; setPending(false) }
  }

  return <><Dialog label="工作台设置" onDismiss={dismiss} size="lg" className="overflow-hidden">
    <div className="flex max-h-[calc(100dvh-34px)] flex-col">
      <div className="flex shrink-0 items-center justify-between border-b border-line px-4 py-2">
        <h2 className="wb-title-lg">工作台设置</h2>
        <Button variant="ghost" size="icon" aria-label="关闭设置" onClick={dismiss} disabled={pending}><X size={15} strokeWidth={1.5} /></Button>
      </div>
      <div className="shrink-0 border-b border-line px-4 py-2">
        <Segmented label="设置页签" value={tab} options={settingsTabs} onChange={setTab} disabled={pending} />
      </div>
      <div className="min-h-0 space-y-3 overflow-auto overscroll-contain p-4">
        {tab === 'workbench' && <DesktopUpdateSettings unsaved={unsaved} dismiss={dismiss}
          busy={busy || processing || Boolean(channelDialog || confirmation || exitConfirmation)} />}
        <form className="grid gap-3" id="workbench-settings-form" onSubmit={event => { event.preventDefault(); void submit() }}>
          {tab === 'personalization' && <>
            <QuotaDisplaySettings />
            <MemberProfilesCard members={members.filter(member => qualified(member) || settings.memberProfiles?.[member.id] || profiles[member.id])}
              profiles={profiles} uploads={uploads} uploadErrors={uploadErrors} pending={pending} upload={upload}
              updateProfile={updateProfile} clearError={id => setUploadErrors(current => ({ ...current, [id]: '' }))} />
          </>}
          {tab === 'workbench' && <Card className="grid gap-2" aria-labelledby="room-defaults-heading">
            <h3 className="wb-title-md" id="room-defaults-heading">新建房间默认配置</h3>
            <RosterFields members={rosterMembers} roster={visibleRoster} disabled={pending} label="默认同台成员" chairLabel="默认总控" change={value => { setRoster(value); setFeedback(undefined) }} />
              <RelaySwitches value={switches} disabled={pending} prefix="默认"
                change={(key, checked) => { setSwitches(current => ({ ...current, [key]: checked })); setFeedback(undefined) }} />
              <div><label className="grid max-w-64 gap-1 wb-caption text-t2">房间每日调用上限（0 表示不限）
                <Input type="number" min={0} max={Number.MAX_SAFE_INTEGER} step={1} required value={dailyBudget} disabled={pending}
                  onChange={event => { setDailyBudget(event.target.value); setFeedback(undefined) }} />
              </label></div>
          </Card>}
        </form>
        {tab === 'personalization' && <AppearanceSettingsCard />}
        {tab === 'workbench' && <Card className="grid gap-3" aria-labelledby="adapter-settings-heading">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="wb-title-md" id="adapter-settings-heading" tabIndex={-1}>模型渠道</h3>
            <div className="flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-1 wb-caption text-t2">
                <Switch checked={showUnconfigured} disabled={busy}
                  onCheckedChange={next => void changeChannel(() => save({ showUnconfiguredMembers: next }), false)} />
                显示未配置渠道
              </label>
              <Button size="sm" disabled={busy || !refreshable.length || Boolean(refreshingIds.length)}
                onClick={() => void refreshAll()}>刷新全部</Button>
              <Button size="sm" variant="primary" disabled={busy}
                onClick={() => { setChannelError(''); setChannelDialog({}) }}>+ 添加</Button>
            </div>
          </div>
          {catalogFeedback && <p className={catalogFeedback.success ? 'wb-caption text-ok' : 'wb-caption text-danger'}
            role="status">{catalogFeedback.text}</p>}
          {channelError && !confirmation && <p className="wb-caption text-danger" role="alert">{channelError}</p>}
          {[
            { title: '内置 · 已配置', members: members.filter(member => member.origin !== 'custom' &&
              (member.configState !== 'unconfigured' || member.enabled === false)) },
            { title: '自定义', members: members.filter(member => member.origin === 'custom' &&
              (member.configState !== 'unconfigured' || member.enabled === false || showUnconfigured)) },
            { title: '内置 · 未配置', members: showUnconfigured ? members.filter(member => member.origin !== 'custom' &&
              member.configState === 'unconfigured' && member.enabled !== false) : [] },
          ].filter(group => group.members.length).map(group => <section key={group.title} className="grid gap-1">
            <h4 className="wb-title-sm text-t2">{group.title}</h4>
            <div className="divide-y divide-line">
              {group.members.map(member => <ModelSettingsRow key={member.id} member={member} token={token} refresh={refresh}
                refreshing={refreshingIds.includes(member.id)}
                pull={refreshable.includes(member) ? async () => {
                  const [result] = await pullCatalogs([member.id])
                  if (result.status === 'rejected') throw result.reason
                } : undefined}
                configure={() => { setChannelError(''); setChannelDialog({ target: member }) }}
                toggle={() => void changeChannel(() => patchMember(token, member.id, { enabled: member.enabled === false }))}
                remove={kind => { setChannelError(''); setConfirmation({ member, kind }) }}
                override={overrides[member.id] ?? settings.memberOverrides[member.id] ?? defaultOverride}
                change={value => updateOverride(member.id, value)} disabled={busy} />)}
            </div>
          </section>)}
        </Card>}
      </div>
      <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-line px-4 py-2">
        {unsaved && !feedback && !exitConfirmation && <p className="mr-auto wb-caption text-t2" role="status">有未保存的修改</p>}
        {feedback && !exitConfirmation && <p className={`min-w-0 flex-1 basis-48 break-words ${feedback.success ? 'wb-caption text-ok' : 'wb-caption text-danger'}`} role={feedback.success ? 'status' : 'alert'}>{feedback.text}</p>}
        <div className="ml-auto flex shrink-0 items-center gap-2">
          <Button type="button" onClick={dismiss} disabled={pending}>关闭</Button>
          <Button size="lg" variant="primary" type="submit" form="workbench-settings-form" disabled={busy || processing || visibleRoster.memberIds.length < 2}>{pending ? '保存中' : '保存设置'}</Button>
        </div>
      </div>
    </div>
  </Dialog>
  {exitConfirmation && <UnsavedSettingsDialog pending={pending} error={feedback?.success === false ? feedback.text : undefined}
    cancel={() => { if (!saving.current) setExitConfirmation(false) }} discard={() => { if (!saving.current) close() }} save={() => void submit(true)} />}
  {channelDialog && <AddChannelDialog members={members} templates={memberTemplates ?? []} target={channelDialog.target}
    providers={providers} settings={settings} token={token} refresh={refresh} close={() => setChannelDialog(undefined)} />}
  {confirmation && <Dialog label={confirmation.kind === 'key' ? '清除 Key' : '删除模型渠道'}
    size="sm" onDismiss={() => { if (!channelBusy) setConfirmation(undefined) }}>
    <div className="grid gap-3 p-4">
      <h2 className="wb-title-lg">{confirmation.kind === 'key' ? '清除 Key' : '删除模型渠道'} · {memberName(confirmation.member)}</h2>
      <p className="wb-body text-t2">{confirmation.kind === 'key' ? '清除后需重新配置渠道凭据。' :
        `该渠道当前被 ${roomReferences} 个房间引用，删除后这些房间将显示为「已移除」，历史消息保留原名称。`}</p>
      {channelError && <p className="wb-caption text-danger" role="alert">{channelError}</p>}
      <div className="flex justify-end gap-2">
        <Button disabled={channelBusy} onClick={() => setConfirmation(undefined)}>取消</Button>
        <Button variant="danger" disabled={channelBusy} onClick={confirmChannelChange}>
          {channelBusy ? '处理中…' : confirmation.kind === 'key' ? '确认清除' : '确认删除'}
        </Button>
      </div>
    </div>
  </Dialog>}
  </>
}
