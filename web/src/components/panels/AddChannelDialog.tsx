import { useState, type FormEvent } from 'react'
import { ApiError, createMember, fetchProviderModels, patchMember, testMemberDraft, updateProvider } from '../../api'
import type { Member, MemberProtocol, MemberTemplate, ProviderInfo, Settings } from '../../types'
import { effortLabel } from '../../lib/efforts'
import { memberName } from '../Identity'
import { Button } from '../ui/button'
import { Dialog } from '../ui/dialog'
import { Input } from '../ui/input'
import { Segmented } from '../ui/segmented'
import { Switch } from '../ui/switch'

type Mode = 'builtin' | 'template' | 'custom'
const modes: readonly { value: Mode; label: string }[] = [
  { value: 'builtin', label: '配置内置渠道' },
  { value: 'template', label: '服务商模板' },
  { value: 'custom', label: '自定义接口' },
]
export const protocolLabels = { openai: 'OpenAI', anthropic: 'Anthropic' }
export const configReasons: Record<NonNullable<Member['configReason']>, string> = {
  ok: '已配置', no_key: '缺少 Key', no_model: '缺少默认模型', scope_mismatch: '地址变更，请重填 Key',
  env_missing: '环境变量未设置', cli_missing: '未安装 CLI', cli_unauthed: 'CLI 未登录',
}
const cliCommands: Record<string, string> = {
  'claude-gala': 'claude-gala --version（公司渠道可通过「安装环境.cmd」补齐配置）',
  'claude-me': 'claude-me → /login',
  'codex-me': 'codex-me login',
  'codex-gala': 'codex-gala --version（公司渠道可通过「安装环境.cmd」补齐配置）',
  gemini: 'agy（按启动界面提示登录）',
}
const normalizeUrl = (value: string) => value.trim().replace(/\/+$/, '')

type Props = {
  members: Member[]; templates: MemberTemplate[]; target?: Member; token: string
  providers?: Partial<Record<string, ProviderInfo>>; settings: Settings
  refresh: () => Promise<void>; close: () => void
}

export function AddChannelDialog({ members, templates, target, token, providers, settings, refresh, close }: Props) {
  const editing = target?.origin === 'custom' ? target : undefined
  const [mode, setMode] = useState<Mode>('builtin')
  const [builtinId, setBuiltinId] = useState(target?.id ?? '')
  const [template, setTemplate] = useState<MemberTemplate>()
  const builtin = mode === 'builtin' && !editing ? members.find(member => member.id === builtinId) : undefined
  const builtinChoices = members.filter(member => member.origin !== 'custom' &&
    (member.configState === 'unconfigured' || member.id === target?.id || member.id === builtinId))
  const title = editing ? '编辑模型渠道' : '添加模型渠道'
  const selected = editing ?? builtin
  const provider = selected && providers?.[selected.id]
  const cli = builtin && (builtin.kind ?? builtin.accessType) !== 'api'
  const [detecting, setDetecting] = useState(false)
  const [formBusy, setFormBusy] = useState(false)
  const dismiss = () => { if (!detecting && !formBusy) close() }

  return <Dialog label={title} onDismiss={dismiss} className="w-[568px]">
    <div className="grid gap-3 p-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="wb-title-lg">{title}</h2>
        <Button variant="ghost" size="sm" disabled={detecting || formBusy} onClick={dismiss}>关闭</Button>
      </div>
      {!editing && <Segmented label="添加方式" value={mode} options={modes} disabled={detecting || formBusy} onChange={setMode} />}
      {!editing && mode === 'builtin' && (builtinChoices.length > 0
        ? <label className="grid gap-1 wb-caption text-t2">内置渠道
          <select className="wb-select" value={builtinId} disabled={detecting || formBusy} onChange={event => setBuiltinId(event.target.value)}>
            <option value="">请选择渠道</option>
            {builtinChoices.map(member => <option value={member.id} key={member.id}>{memberName(member)}</option>)}
          </select>
        </label>
        : <p className="wb-caption text-t2">全部内置渠道均已配置</p>)}
      {!editing && mode === 'template' && <div className="grid grid-cols-2 gap-2 min-[480px]:grid-cols-3">
        {templates.map(item => <Button key={item.id} aria-pressed={template?.id === item.id}
          variant={template?.id === item.id ? 'primary' : 'secondary'} disabled={formBusy} onClick={() => setTemplate(item)}>{item.name}</Button>)}
        {!templates.length && <p className="wb-caption text-t2">暂无服务商模板</p>}
      </div>}
      {cli && <div className="grid gap-2 wb-body">
        <p>{configReasons[builtin.configReason ?? 'ok']}{builtin.detail && ` · ${builtin.detail}`}</p>
        <code className="block break-words rounded-sm bg-sunken p-2">{cliCommands[builtin.id] ?? `${builtin.id} --version`}</code>
        <div><Button disabled={detecting} onClick={async () => {
          setDetecting(true)
          try { await refresh() } finally { setDetecting(false) }
        }}>{detecting ? '检测中…' : '重新检测'}</Button></div>
      </div>}
      {!cli && (selected || mode === 'custom' || (mode === 'template' && template)) &&
        <ChannelForm key={selected?.id ?? (mode === 'template' ? template?.id : mode)}
          mode={mode} member={selected} template={mode === 'template' ? template : undefined}
          members={members} provider={provider} settings={settings} token={token} refresh={refresh} close={close} setBusy={setFormBusy} />}
    </div>
  </Dialog>
}

function ChannelForm({ mode, member, template, members, provider, settings, token, refresh, close, setBusy }: {
  mode: Mode; member?: Member; template?: MemberTemplate; members: Member[]; provider?: ProviderInfo
  settings: Settings; token: string; refresh: () => Promise<void>; close: () => void; setBusy: (value: boolean) => void
}) {
  const editing = member?.origin === 'custom'
  const builtin = Boolean(member && !editing)
  const initialUrl = member?.baseUrl ?? provider?.baseUrl ?? template?.baseUrl ?? ''
  const initialEnv = member?.authMode === 'env'
  const initialEnvName = member?.apiKeyEnv ?? ''
  const initialModel = settings.memberOverrides[member?.id ?? '']?.model || member?.defaultModel || provider?.model || ''
  const initialEffort = settings.memberOverrides[member?.id ?? '']?.effort ?? ''
  const otherNames = new Set(members.filter(item => item.id !== member?.id).map(item => item.label.trim().toLowerCase()))
  const [label, setLabel] = useState(() => {
    if (!template) return member?.label ?? ''
    let name = template.name
    for (let suffix = 2; otherNames.has(name.toLowerCase()); suffix++) name = `${template.name} ${suffix}`
    return name
  })
  const [protocol, setProtocol] = useState<MemberProtocol>(member?.protocol ?? template?.protocol ?? 'openai')
  const [baseUrl, setBaseUrl] = useState(initialUrl)
  const [unlocked, setUnlocked] = useState(false)
  const [env, setEnv] = useState(initialEnv)
  const [apiKey, setApiKey] = useState('')
  const [apiKeyEnv, setApiKeyEnv] = useState(initialEnvName)
  const [model, setModel] = useState(initialModel)
  const [effort, setEffort] = useState(initialEffort)
  const [test, setTest] = useState<{ models: string[]; passed: boolean; ping?: string }>()
  const [manual, setManual] = useState(false)
  const [busy, setAction] = useState<'test' | 'save'>()
  const [failure, setFailure] = useState<{ field?: string; text: string }>()
  const [attempted, setAttempted] = useState(false)
  const urlChanged = normalizeUrl(baseUrl) !== normalizeUrl(initialUrl)
  const connectionChanged = urlChanged || env !== initialEnv || (env ? apiKeyEnv.trim() !== initialEnvName : Boolean(apiKey.trim()))
  const locked = Boolean(provider?.lockedBaseUrl)
  const needsKey = !env && (!member?.hasKey || urlChanged || initialEnv)
  const requiresNewKey = !env && (!editing || urlChanged || initialEnv)
  const errors: Record<string, string> = {
    label: builtin ? '' : !label.trim() || /\p{Cc}/u.test(label) ? '请输入有效的渠道名称' :
      otherNames.has(label.trim().toLowerCase()) ? '已有同名渠道' : '',
    baseUrl: /^https?:\/\/[^\s/]+/i.test(baseUrl.trim()) ? '' : '请输入有效的接口地址',
    key: env
      ? /^[A-Z][A-Z0-9_]{0,63}$/.test(apiKeyEnv.trim()) && apiKeyEnv.trim().endsWith('_KEY') ? '' : '环境变量名须由大写字母、数字或下划线组成，并以 _KEY 结尾'
      : requiresNewKey && needsKey && !apiKey.trim() ? '请填写 API Key' : '',
    model: /^[A-Za-z0-9._:/-]{1,64}$/.test(model.trim()) ? '' : model.trim() ? '模型 ID 格式无效' : '请输入或选择模型 ID',
  }
  function fieldError(field: string) {
    const text = failure?.field === field ? failure.text
      : attempted || (field === 'key' && editing && connectionChanged) ? errors[field] : ''
    return text && <span className="wb-caption text-danger" role="alert">{text}</span>
  }
  function changeConnection(update: () => void) {
    update()
    setTest(undefined)
    setFailure(undefined)
    setAttempted(false)
    setManual(false)
  }
  function report(error: unknown) {
    const fields: Record<string, string> = { BASEURL_REJECTED: 'baseUrl', LABEL_CONFLICT: 'label', KEY_REQUIRED: 'key' }
    setFailure({
      field: error instanceof ApiError && error.code ? fields[error.code] : undefined,
      text: error instanceof Error ? error.message : '操作失败，请重试',
    })
  }
  async function run(action: 'test' | 'save', operation: () => Promise<void>) {
    setFailure(undefined)
    setAction(action)
    setBusy(true)
    try { await operation() } catch (error) { report(error) } finally {
      setAction(undefined)
      setBusy(false)
    }
  }
  const key = apiKey.trim()
  const envName = apiKeyEnv.trim()
  const verified = test?.passed && (!test.ping || test.ping === model.trim())
  const allowSave = Boolean(verified || locked || (editing && !connectionChanged))
  const showModel = Boolean(editing || test || manual || locked)
  const models = test?.models ?? (locked ? provider?.models : undefined) ?? []
  const useList = models.length > 0 && !manual

  function testConnection() {
    setAttempted(true)
    if (errors.baseUrl || errors.key || (manual && errors.model)) return
    if (needsKey && !key) {
      setFailure({ field: 'key', text: '请填写 API Key' })
      return
    }
    void run('test', async () => {
      setTest(undefined)
      if (locked && member) {
        const result = await fetchProviderModels(member.id, token)
        setTest({ models: result.provider.models, passed: true })
        return
      }
      const ping = manual ? model.trim() : undefined
      const result = await testMemberDraft(token, {
        protocol, baseUrl: baseUrl.trim(), ...(env ? { apiKeyEnv: envName } : key ? { apiKey: key } : { memberId: member?.id }),
        ...(ping && { model: ping }),
      })
      if (!result.ok) throw new Error(result.error?.message ?? '连接测试失败')
      const available = result.modelListSupported ? result.models : []
      if (!available.length) setManual(true)
      if (!manual && available.length && !available.includes(model)) setModel('')
      setTest({ models: available, passed: Boolean(available.length || ping), ping })
    })
  }
  function submit(event: FormEvent) {
    event.preventDefault()
    setAttempted(true)
    if (!allowSave || busy || Object.values(errors).some(Boolean)) return
    void run('save', async () => {
      const value = model.trim()
      const auth = env ? { authMode: 'env' as const, apiKeyEnv: envName }
        : { authMode: 'stored' as const, ...(key && { apiKey: key }) }
      if (builtin && member) {
        if (urlChanged) await updateProvider(member.id, token, { baseUrl: baseUrl.trim(), apiKey: key, model: value })
        await patchMember(token, member.id, { model: value, ...(!urlChanged && key && { apiKey: key }) })
      } else if (editing && member) {
        await patchMember(token, member.id, {
          ...(label.trim() !== member.label && { label: label.trim() }),
          ...(value !== initialModel && { model: value }),
          ...(effort !== initialEffort && { effort }),
          ...(urlChanged && { baseUrl: baseUrl.trim() }),
          ...(connectionChanged ? auth : {}),
        })
      } else {
        await createMember(token, {
          label: label.trim(), protocol, baseUrl: baseUrl.trim(), model: value, effort, ...auth,
          ...(template && { templateId: template.id }),
        })
      }
      await refresh()
      close()
    })
  }

  return <form onSubmit={submit} noValidate className="grid gap-3">
    <fieldset disabled={Boolean(busy)} className="grid min-w-0 gap-3">
      {!builtin && <label className="grid gap-1 wb-caption text-t2">渠道名称
        <Input maxLength={32} value={label} onChange={event => { setLabel(event.target.value); setFailure(undefined) }} />
        {fieldError('label')}
      </label>}
      {!builtin && !template && <fieldset className="flex flex-wrap gap-3 wb-body">
        <legend className="mb-1 wb-caption text-t2">协议</legend>
        {editing ? <span>{protocolLabels[protocol]} 兼容</span> : (['openai', 'anthropic'] as const).map(value =>
          <label key={value} className="flex items-center gap-1">
            <input type="radio" name="channel-protocol" checked={protocol === value}
              onChange={() => changeConnection(() => setProtocol(value))} />{protocolLabels[value]} 兼容
          </label>)}
      </fieldset>}
      <div className="flex items-end gap-2">
        <label className="grid min-w-0 flex-1 gap-1 wb-caption text-t2">Base URL{locked && '（固定）'}
          <Input value={baseUrl} readOnly={locked || Boolean(template && !unlocked)}
            onChange={event => changeConnection(() => setBaseUrl(event.target.value))} />
        </label>
        {template && !unlocked && <Button onClick={() => setUnlocked(true)}>解锁编辑</Button>}
      </div>
      {fieldError('baseUrl')}
      {!builtin && !template && <label className="flex items-center gap-2 wb-caption text-t2">
        <Switch checked={env} onCheckedChange={value => changeConnection(() => setEnv(value))} />
        高级：改用环境变量引用 Key
      </label>}
      {env ? <label className="grid gap-1 wb-caption text-t2">环境变量名
        <Input value={apiKeyEnv} placeholder="MY_DEEPSEEK_KEY" onChange={event => changeConnection(() => setApiKeyEnv(event.target.value))} />
        <span>须以 _KEY 结尾</span>
        {fieldError('key')}
      </label> : <label className="grid gap-1 wb-caption text-t2">API Key{needsKey && '（必填）'}
        <Input type="password" autoComplete="off" maxLength={512} value={apiKey}
          placeholder={needsKey ? '请输入 API Key' : '留空沿用当前已保存 Key'}
          onChange={event => changeConnection(() => setApiKey(event.target.value))} />
        {fieldError('key')}
      </label>}
      {locked && <p className="wb-caption text-t2">固定网关使用现有配置。填写新 Key 后可直接保存，保存后可刷新模型目录。</p>}
      {(!locked || (member?.hasKey && !key)) && <div className="flex flex-wrap items-center gap-2">
        <Button onClick={testConnection}>{busy === 'test' ? '测试中…' : locked ? '刷新模型' : '测试连接'}</Button>
        {verified && <span role="status" className="wb-caption text-ok">测试通过</span>}
        {test && !verified && <span className="wb-caption text-t2">请填写模型 ID，再测试模型连接</span>}
      </div>}
      {showModel && <label className="grid gap-1 wb-caption text-t2">默认模型
        {useList ? <select className="wb-select" value={model} onChange={event => setModel(event.target.value)}>
          <option value="">请选择模型</option>
          {model && !models.includes(model) && <option value={model}>{model}</option>}
          {models.map(id => <option key={id} value={id}>{id}</option>)}
        </select> : <Input value={model} placeholder="模型 ID" onChange={event => setModel(event.target.value)} />}
        {fieldError('model')}
      </label>}
      {locked && useList && <div><Button size="sm" onClick={() => setManual(true)}>手填模型 ID</Button></div>}
      {showModel && !builtin && <label className="grid gap-1 wb-caption text-t2">推理强度
        <select className="wb-select" value={effort} onChange={event => setEffort(event.target.value)}>
          <option value="">渠道默认</option>
          {[...new Set(['low', 'medium', 'high', ...(initialEffort ? [initialEffort] : [])])].map(value =>
            <option key={value} value={value}>{effortLabel(value)}</option>)}
        </select>
      </label>}
    </fieldset>
    {failure && !failure.field && <p role="alert" className="wb-caption text-danger">{failure.text}</p>}
    <div className="flex justify-end gap-2 border-t border-line pt-3">
      <Button disabled={Boolean(busy)} onClick={close}>取消</Button>
      <Button variant="primary" type="submit" disabled={Boolean(busy) || !allowSave || Boolean(errors.key)}>
        {busy === 'save' ? '保存中…' : '保存'}
      </Button>
    </div>
  </form>
}
