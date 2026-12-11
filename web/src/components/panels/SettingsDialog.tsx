import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { ApiError, fetchProviderModels, refreshCatalog, updateProvider } from '../../api'
import type { Member, MemberOverride, MemberProfilePatch, ProviderId, ProviderInfo, RoomRoster, Settings, SettingsFields } from '../../types'
import { effortLabel, effortsForModel, isKnownEfforts, joinAgyModel, parseAgyModel, selectAgyEffort, splitAgyModel } from '../../lib/efforts'
import { Icon } from '../Icon'
import { AccountBadge, Avatar, memberName } from '../Identity'
import { X } from 'lucide-react'
import { RelaySwitches, RosterFields } from './RoomFormDialog'
import { Button } from '../ui/button'
import { Card } from '../ui/card'
import { Dialog } from '../ui/dialog'
import { Input } from '../ui/input'
import { Segmented } from '../ui/segmented'
import { ModelField } from './ModelField'
import { AppearanceSettingsCard } from '../../theme/AppearanceSettingsCard'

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

const providerOrder: ProviderId[] = ['gala', 'glm', 'deepseek']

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

function ProviderConfigForm({ provider, token, refresh }: {
  provider: ProviderInfo; token: string; refresh: () => Promise<void>
}) {
  const keyInput = useRef<HTMLInputElement>(null)
  const [hasKey, setHasKey] = useState(false)
  const [addressDraft, setAddressDraft] = useState<string>()
  const [modelDraft, setModelDraft] = useState<string>()
  const [action, setAction] = useState<'save' | 'clear' | 'models'>()
  const [feedback, setFeedback] = useState<Feedback>()
  const { id, lockedBaseUrl, keySource } = provider
  const baseUrl = lockedBaseUrl ?? addressDraft ?? provider.baseUrl
  const model = modelDraft ?? provider.model
  const addressChanged = baseUrl.trim().replace(/\/+$/, '') !== provider.baseUrl
  const mustReplaceKey = !lockedBaseUrl && addressChanged && provider.configured
  const disabled = Boolean(action)

  async function save(clear = false) {
    if (action || (!clear && mustReplaceKey && !hasKey)) return
    setAction(clear ? 'clear' : 'save')
    setFeedback(undefined)
    try {
      const apiKey = keyInput.current?.value.trim()
      await updateProvider(id, token, clear ? { clearKey: true } : {
        model, ...(!lockedBaseUrl && { baseUrl }), ...(apiKey && { apiKey }),
      })
      if (keyInput.current) keyInput.current.value = ''
      setHasKey(false)
      if (!clear) {
        setAddressDraft(undefined)
        setModelDraft(undefined)
      }
      await refresh()
      setFeedback({ success: true, text: clear ? '已清除已保存的 Key' : '渠道配置已保存' })
    } catch {
      setFeedback({ success: false, text: clear ? '清除 Key 失败，请重试' : '保存渠道配置失败，请检查 Key、接口地址和模型 ID' })
    } finally { setAction(undefined) }
  }

  async function pullModels() {
    if (action) return
    setAction('models')
    setFeedback(undefined)
    try {
      const { fetchedCount } = await fetchProviderModels(id, token)
      await refresh()
      setFeedback({ success: true, text: fetchedCount ? `已获取 ${fetchedCount} 个模型` : '接口未返回可选模型，可手填模型 ID' })
    } catch (error) {
      setFeedback({ success: false, text: catalogError(error) })
    } finally { setAction(undefined) }
  }

  return <form className="grid gap-3 rounded-md border border-line p-3" aria-label={`${id} API 配置`}
    onSubmit={event => { event.preventDefault(); void save() }}>
    <div className="grid min-w-0 gap-1 wb-caption text-t2">
      <label htmlFor={`${id}-key`}>API Key</label>
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
        <Input ref={keyInput} id={`${id}-key`} type="password" autoComplete="new-password" maxLength={512} disabled={disabled}
          placeholder={provider.configured ? '已加密保存，留空保留当前 Key' : '输入 API Key'}
          onChange={event => setHasKey(Boolean(event.target.value.trim()))} />
        <Button type="button" disabled={disabled || !provider.configured} onClick={() => void save(true)}>
          {action === 'clear' ? '清除中…' : '清除 Key'}
        </Button>
      </div>
      {id === 'gala' && keySource === 'local-claude' && <p>当前复用本机 Claude 凭据（也可填写自己的公司 Key 覆盖）</p>}
    </div>
    <label className="grid min-w-0 gap-1 wb-caption text-t2">
      <span className="flex items-center gap-1">{lockedBaseUrl && <Icon name="gateway" size={15} />}Base URL</span>
      <Input inputMode="url" spellCheck={false} value={baseUrl} required readOnly={Boolean(lockedBaseUrl)} disabled={disabled}
        onChange={event => setAddressDraft(event.target.value)} />
      {mustReplaceKey && <small className="wb-caption text-warn">修改地址需同时填写新 Key 或先清除旧 Key</small>}
    </label>
    <div className="grid min-w-0 gap-1 wb-caption text-t2">
      <span>渠道默认模型</span>
      <ModelField member={{ label: `${id} 渠道默认`, supportedModels: addressChanged ? [] : provider.models, allowCustomModel: true }}
        value={model} disabled={disabled} change={setModelDraft} />
    </div>
    <div className="flex flex-wrap items-center justify-end gap-2">
      {feedback && <p className={feedback.success ? 'wb-caption text-ok' : 'wb-caption text-danger'}
        role={feedback.success ? 'status' : 'alert'}>{feedback.text}</p>}
      <Button type="button" title="使用已保存的渠道配置拉取" disabled={disabled || addressChanged} onClick={() => void pullModels()}>
        {action === 'models' ? '拉取中…' : '拉取模型列表'}
      </Button>
      <Button size="lg" variant="primary" type="submit" disabled={disabled || (mustReplaceKey && !hasKey)}>
        {action === 'save' ? '保存中…' : '保存配置'}
      </Button>
    </div>
  </form>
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

function ModelSettingsRow({ member, provider, token, refresh, pull, refreshing, override, change, disabled }: {
  member: Member; provider?: ProviderInfo; token: string; refresh: () => Promise<void>
  pull: () => Promise<void>; refreshing: boolean
  override: MemberOverride; change: (value: MemberOverride) => void; disabled: boolean
}) {
  const [expanded, setExpanded] = useState(false)
  const [error, setError] = useState('')
  const { id, label, modelsStale, writeTransport } = member
  const canRefresh = hasCatalog(member)

  async function refreshModels() {
    if (refreshing) return
    setError('')
    try {
      await pull()
    } catch (error) {
      setError(catalogError(error))
    }
  }

  return <div className="grid min-w-0 gap-2 py-2">
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <Avatar id={id} accountKind={member.accountKind} vendor={member.vendor} src={member.avatar} small />
      <strong className="min-w-0 truncate wb-title-md" title={label}>{memberName(member)}</strong>
      <AccountBadge kind={member.accountKind} />
      {writeTransport && <span className="wb-caption text-t2">{writeTransport === 'broco' ? '聊天直连 · 写入走 broco' : '仅聊天'}</span>}
      <div className="ml-auto flex gap-1">
        {canRefresh && <Button type="button" size="sm" disabled={disabled || refreshing} aria-label={`刷新 ${label} 模型列表`}
          onClick={() => void refreshModels()}>{refreshing ? '刷新中…' : '刷新'}</Button>}
        {provider && <Button type="button" size="sm" disabled={disabled} aria-expanded={expanded} aria-controls={`provider-config-${id}`}
          onClick={() => setExpanded(value => !value)}>{expanded ? '收起配置' : '配置 Key'}</Button>}
      </div>
    </div>
    <ModelEffortFields member={member} override={override} change={change} disabled={disabled} />
    {canRefresh && modelsStale && <p className="wb-caption text-t2">模型列表需要更新，可点击「刷新」</p>}
    {error && <p className="wb-caption text-danger" role="alert">{error}</p>}
    {provider && <div id={`provider-config-${id}`} hidden={!expanded}>
      {expanded && <ProviderConfigForm provider={provider} token={token} refresh={refresh} />}
    </div>}
  </div>
}

export function SettingsDialog({ members, settings, providers, token, refresh, save, close }: {
  members: Member[]; settings: Settings; providers?: Partial<Record<ProviderId, ProviderInfo>>; token: string; refresh: () => Promise<void>
  save: (value: SettingsFields) => Promise<void>; close: () => void
}) {
  const [tab, setTab] = useState<SettingsTab>('workbench')
  const [roster, setRoster] = useState<RoomRoster>({ memberIds: settings.defaultMemberIds, chair: settings.defaultChair })
  const [overrides, setOverrides] = useState(settings.memberOverrides)
  const [switches, setSwitches] = useState({ autoStart: settings.autoStart ?? false, onlyChairReads: settings.onlyChairReads ?? false })
  const [dailyBudget, setDailyBudget] = useState(String(settings.dailyBudget ?? 60))
  const [pending, setPending] = useState(false)
  const [profiles, setProfiles] = useState<Record<string, MemberProfilePatch>>({})
  const [uploads, setUploads] = useState<Record<string, boolean>>({})
  const [uploadErrors, setUploadErrors] = useState<Record<string, string>>({})
  const processing = Object.values(uploads).some(Boolean)
  const [feedback, setFeedback] = useState<Feedback>()
  const dismiss = () => { if (!pending) close() }

  const [refreshingIds, setRefreshingIds] = useState<string[]>([])
  const [catalogFeedback, setCatalogFeedback] = useState<Feedback>()
  const autoRefreshStarted = useRef(false)
  const refreshable = members.filter(member => {
    const provider = providers?.[member.id as ProviderId]
    return hasCatalog(member) && (member.accessType !== 'api' || provider?.configured || provider?.keySource === 'local-claude')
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

  function updateOverride(id: string, next: Partial<MemberOverride>) {
    setOverrides(current => ({ ...current, [id]: { ...(current[id] ?? defaultOverride), ...next } }))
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

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (pending || processing) return
    setPending(true)
    setFeedback(undefined)
    try {
      await save({
        defaultMemberIds: roster.memberIds, defaultChair: roster.chair, memberOverrides: overrides,
        ...switches, dailyBudget: Number(dailyBudget), memberProfiles: Object.fromEntries(
          Object.entries(profiles).map(([id, profile]) => [id, {
            ...profile, ...(typeof profile.name === 'string' && !/\p{Cc}/u.test(profile.name) && { name: profile.name.trim() }),
          }]),
        ),
      })
      setProfiles({})
      setFeedback({ success: true, text: '设置已保存' })
    } catch (error) {
      setFeedback({ success: false, text: error instanceof Error ? error.message : '保存失败' })
    } finally { setPending(false) }
  }

  return <Dialog label="工作台设置" onDismiss={dismiss} className="w-[720px] overflow-hidden">
    <div className="flex max-h-[calc(100dvh-34px)] flex-col">
      <div className="flex shrink-0 items-center justify-between border-b border-line px-4 py-2">
        <h2 className="wb-title-lg">工作台设置</h2>
        <Button variant="ghost" size="icon" aria-label="关闭设置" onClick={dismiss} disabled={pending}><X size={15} strokeWidth={1.5} /></Button>
      </div>
      <div className="shrink-0 border-b border-line px-4 py-2">
        <Segmented label="设置页签" value={tab} options={settingsTabs} onChange={setTab} disabled={pending} />
      </div>
      <div className="min-h-0 space-y-3 overflow-auto overscroll-contain p-4">
        <form className="grid gap-3" id="workbench-settings-form" onSubmit={submit}>
          {tab === 'personalization' && <Card className="grid gap-2" aria-labelledby="member-profiles-heading">
            <h3 className="wb-title-md" id="member-profiles-heading">成员头像与名称</h3>
            <p className="wb-caption text-t2">仅改显示名，不影响 @id 点名</p>
            <div className="divide-y divide-line">
              {members.map(member => {
                const { id, vendor, accountKind } = member
                const draft = profiles[id]
                const avatar = draft?.avatar === null ? undefined : draft?.avatar ?? member.avatar
                const defaultName = memberName({ ...member, displayName: undefined })
                const busy = pending || uploads[id]
                const uploadId = `member-avatar-${id}`
                return <div key={id} className="grid min-w-0 gap-2 py-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <Avatar id={id} accountKind={accountKind} vendor={vendor} src={avatar} />
                    <div className="flex min-w-0 flex-1 items-center gap-1">
                      <span className="truncate" title={member.label}>{defaultName}</span><AccountBadge kind={accountKind} />
                    </div>
                    <input id={uploadId} type="file" hidden accept="image/png,image/jpeg,image/webp" disabled={busy}
                      onChange={event => {
                        const file = event.currentTarget.files?.[0]
                        event.currentTarget.value = ''
                        if (file) void upload(id, file)
                      }} />
                    <Button type="button" disabled={busy} aria-label={`上传 ${member.label} 头像`}
                      onClick={() => document.getElementById(uploadId)?.click()}>{uploads[id] ? '处理中…' : '上传'}</Button>
                    <Button type="button" disabled={busy || !avatar} aria-label={`恢复 ${member.label} 默认头像`}
                      onClick={() => {
                        updateProfile(id, { avatar: null })
                        setUploadErrors(current => ({ ...current, [id]: '' }))
                      }}>恢复默认</Button>
                    <Input className="w-full min-[560px]:w-44" aria-label={`${member.label} 显示名`} maxLength={24} placeholder={defaultName}
                      value={draft?.name ?? member.displayName ?? ''} disabled={pending}
                      onChange={event => updateProfile(id, { name: event.currentTarget.value })} />
                  </div>
                  {uploadErrors[id] && <p className="wb-caption text-danger" role="alert">{uploadErrors[id]}</p>}
                </div>
              })}
            </div>
          </Card>}
          {tab === 'workbench' && <Card className="grid gap-2" aria-labelledby="room-defaults-heading">
            <h3 className="wb-title-md" id="room-defaults-heading">新建房间默认配置</h3>
            <RosterFields members={members} roster={roster} disabled={pending} label="默认同台成员" chairLabel="默认总控" change={value => { setRoster(value); setFeedback(undefined) }} />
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
          <div className="flex items-center justify-between gap-2">
            <h3 className="wb-title-md" id="adapter-settings-heading">模型与推理强度</h3>
            <Button type="button" size="sm" disabled={pending || !refreshable.length || Boolean(refreshingIds.length)}
              onClick={() => void refreshAll()}>刷新全部</Button>
          </div>
          {catalogFeedback && <p className={catalogFeedback.success ? 'wb-caption text-ok' : 'wb-caption text-danger'}
            role="status">{catalogFeedback.text}</p>}
          {[
            { title: '官方 CLI（订阅 / 公司独立通道）', members: members.filter(member => member.accessType !== 'api') },
            { title: 'API Key 渠道', members: providerOrder.flatMap(id => members.filter(member => member.accessType === 'api' && member.id === id)) },
          ].map(group => <section key={group.title} className="grid gap-1">
            <h4 className="wb-title-sm text-t2">{group.title}</h4>
            <div className="divide-y divide-line">
              {group.members.map(member => <ModelSettingsRow key={member.id} member={member}
                provider={member.accessType === 'api' ? providers?.[member.id as ProviderId] : undefined}
                refreshing={refreshingIds.includes(member.id)}
                pull={async () => {
                  const [result] = await pullCatalogs([member.id])
                  if (result.status === 'rejected') throw result.reason
                }}
                token={token} refresh={refresh} override={overrides[member.id] ?? defaultOverride}
                change={value => updateOverride(member.id, value)} disabled={pending} />)}
            </div>
          </section>)}
        </Card>}
      </div>
      <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-line px-4 py-2">
        {feedback && <p className={feedback.success ? 'wb-caption text-ok' : 'wb-caption text-danger'} role={feedback.success ? 'status' : 'alert'}>{feedback.text}</p>}
        <Button type="button" onClick={dismiss} disabled={pending}>关闭</Button>
        <Button size="lg" variant="primary" type="submit" form="workbench-settings-form" disabled={pending || processing || roster.memberIds.length < 2}>{pending ? '保存中' : '保存设置'}</Button>
      </div>
    </div>
  </Dialog>
}
