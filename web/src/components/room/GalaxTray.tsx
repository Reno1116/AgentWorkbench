import { useEffect, useRef, useState } from 'react'
import { getGalaxCapabilities } from '../../api'
import type { GalaxCapabilities, GalaxOptions } from '../../types'
import { Avatar } from '../Identity'
import { Button } from '../ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '../ui/dropdown-menu'
import { Input } from '../ui/input'
import { Segmented } from '../ui/segmented'
import { Separator } from '../ui/separator'
import { Switch } from '../ui/switch'

type Tray = Pick<GalaxOptions, 'modality' | 'mode'> & { enabled: boolean; model: string | null }
const storageKey = 'galax.tray.v1'
const defaults: Tray = { enabled: false, modality: 'image', model: null, mode: 'draft' }
export const galaxTabs = [
  { value: 'image', label: '图片', short: '图' },
  { value: 'video', label: '视频', short: '视' },
  { value: 'audio', label: '音频', short: '音' },
  { value: 'model_3d', label: '3D', short: '3D' },
  { value: 'assets', label: '素材', short: '素材' },
] as const

function restore(): Tray {
  try {
    const value = JSON.parse(localStorage.getItem(storageKey) ?? 'null')
    if (typeof value?.enabled === 'boolean' && galaxTabs.some(tab => tab.value === value.modality)
      && ['draft', 'upgrade'].includes(value.mode)
      && (value.model === null || (typeof value.model === 'string' && /^[a-z0-9._-]{1,64}$/i.test(value.model)))) {
      const { enabled, modality, model, mode } = value
      return { enabled, modality, model, mode }
    }
  } catch { /* Use the default configuration if storage is unavailable. */ }
  return defaults
}

export function useGalaxTray() {
  const [value, setValue] = useState(restore)
  const [capabilities, setCapabilities] = useState<GalaxCapabilities>()
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    void getGalaxCapabilities(controller.signal).then(catalog => {
      if (controller.signal.aborted) return
      if (catalog.ok) {
        setValue(current => current.model && !catalog.tabs.find(tab => tab.key === current.modality)
          ?.models.some(model => model.key === current.model) ? { ...current, model: null } : current)
      }
      setCapabilities(catalog)
    }).catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [])

  useEffect(() => {
    try { localStorage.setItem(storageKey, JSON.stringify(value)) }
    catch { /* Keep the current settings in memory. */ }
  }, [value])

  return [value, setValue, capabilities, failed] as const
}

export function GalaxTray({ value, onChange, capabilities, failed, onOpenStudio }: {
  value: Tray; onChange: (value: Tray) => void; capabilities?: GalaxCapabilities; failed: boolean
  onOpenStudio: () => void
}) {
  const [open, setOpen] = useState(false)
  const openingStudio = useRef(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [search, setSearch] = useState('')
  const modeSwitch = useRef<HTMLButtonElement>(null)
  const moreModels = useRef<HTMLButtonElement>(null)
  const tab = capabilities?.tabs.find(tab => tab.key === value.modality)
  const models = tab?.models ?? []
  const defaultModel = models.find(model => model.key === tab?.defaultModel)
  const selected = models.find(model => model.key === value.model)
  const query = search.trim().toLowerCase()
  const results = models.filter(model => [model.key, model.displayName, model.provider].some(label => label.toLowerCase().includes(query)))

  function selectModel(model: Tray['model']) {
    onChange({ ...value, model })
    setExpanded(false)
    moreModels.current?.focus()
  }

  const hasMode = value.modality === 'image' || value.modality === 'video'
  return <DropdownMenu modal={false} open={open} onOpenChange={setOpen}>
    <DropdownMenuTrigger asChild>
      <Button ref={trigger} size="sm" className="h-7 gap-1.5 rounded-full pl-1 pr-2.5">
        <Avatar id="galax" small />
        <span aria-label={value.enabled ? '已开启' : '已关闭'} className={`size-1.5 shrink-0 rounded-full ${value.enabled ? 'bg-accent-hi' : 'bg-t2'}`} />
        Galax · {galaxTabs.find(tab => tab.value === value.modality)?.short}{hasMode && (value.mode === 'draft' ? '·抽卡' : '·升级')}
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="start" side="top" aria-label="Galax 生成设置" className="w-80 p-3"
      onCloseAutoFocus={event => {
        if (!openingStudio.current) return
        event.preventDefault()
        openingStudio.current = false
        trigger.current?.focus()
        onOpenStudio()
      }}
      onFocus={event => { if (event.target === event.currentTarget) modeSwitch.current?.focus() }}>
      {/* The settings controls use native Tab navigation inside the menu. */}
      <div className="space-y-3" onKeyDown={event => { if (event.key === 'Tab') event.stopPropagation() }}>
        <label className="flex items-center justify-between gap-2 text-body">
          默认生成模式
          <Switch ref={modeSwitch} checked={value.enabled} onCheckedChange={enabled => onChange({ ...value, enabled })} />
        </label>
        <div role="group" aria-label="生成类型" className="flex flex-wrap gap-1">
          {galaxTabs.map(({ value: key, label }) =>
            <Button key={key} size="sm"
              variant={value.modality === key ? 'secondary' : 'ghost'} aria-pressed={value.modality === key}
              onClick={() => {
                if (key !== value.modality) {
                  setSearch('')
                  setExpanded(false)
                  onChange({ ...value, modality: key, model: null })
                }
              }}>{label}</Button>)}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-1 text-body">
          <span>{selected?.displayName ?? value.model ?? ('默认模型' + (defaultModel ? ' · ' + defaultModel.displayName : ''))}</span>
          <Button ref={moreModels} size="sm" variant="ghost" aria-expanded={expanded} disabled={!models.length}
            onClick={() => setExpanded(current => !current)}>{expanded ? '收起模型' : '更多模型'}</Button>
        </div>
        {expanded && <div className="space-y-1">
          <Input aria-label="搜索模型" placeholder="搜索模型" value={search} onChange={event => setSearch(event.target.value)}
            onKeyDown={event => {
              event.stopPropagation()
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.preventDefault()
            }} />
          <div className="flex max-h-40 flex-col overflow-auto">
            <Button size="sm" variant="ghost" aria-pressed={!value.model}
              onClick={() => selectModel(null)}>默认模型</Button>
            {results.map(model => <Button key={model.key} size="sm" variant="ghost" aria-pressed={model.key === value.model}
              onClick={() => selectModel(model.key)}>{model.displayName}</Button>)}
            {!results.length && <span className="text-caption text-t2">没有匹配的模型</span>}
          </div>
        </div>}
        {capabilities?.degraded ? <p className="text-caption text-t2">未检测到 art-cli</p>
          : failed ? <p className="text-caption text-t2">暂时无法加载模型目录</p>
            : !capabilities && <p className="text-caption text-t2">正在加载模型目录…</p>}
        {hasMode ? <Segmented label="生成模式" value={value.mode} options={[{ value: 'draft', label: '抽卡' }, { value: 'upgrade', label: '升级' }]}
          onChange={mode => onChange({ ...value, mode })} />
          : <p className="text-caption text-t2">{value.modality === 'assets'
            ? '在对话框附上 1 张已上传图片即可发给 Galax，下载素材请打开工作台。'
            : '可在对话框发给 Galax，也可打开工作台配置专项参数。'}</p>}
        {value.modality === 'video' && value.mode === 'upgrade' &&
          <p className="text-caption text-t2">视频升级请直接点草稿卡片的「升 1080p/4K」</p>}
        <Separator />
        <Button variant="secondary" size="sm" className="w-full" onClick={() => {
          openingStudio.current = true
          setOpen(false)
        }}>打开多模态工作台</Button>
      </div>
    </DropdownMenuContent>
  </DropdownMenu>
}
