import { useEffect, useId, useRef, useState } from 'react'
import { getGalaxCapabilities } from '../../api'
import type { GalaxCapabilities, GalaxOptions } from '../../types'
import { Avatar } from '../Identity'
import { Button } from '../ui/button'
import { Segmented } from '../ui/segmented'
import { Switch } from '../ui/switch'

type Tray = Pick<GalaxOptions, 'modality' | 'mode'> & { enabled: boolean; model: string | null }
const storageKey = 'galax.tray.v1'
const defaults: Tray = { enabled: false, modality: 'image', model: null, mode: 'draft' }
const tabs = [['image', '图片'], ['video', '视频'], ['audio', '音频'], ['model_3d', '3D'], ['assets', '素材']] as const

function restore(): Tray {
  try {
    const value = JSON.parse(localStorage.getItem(storageKey) ?? 'null')
    if (typeof value?.enabled === 'boolean' && ['image', 'video'].includes(value.modality)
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

export function GalaxTray({ value, onChange, capabilities, failed }: {
  value: Tray; onChange: (value: Tray) => void; capabilities?: GalaxCapabilities; failed: boolean
}) {
  const [open, setOpen] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [search, setSearch] = useState('')
  const anchor = useRef<HTMLButtonElement>(null)
  const root = useRef<HTMLDivElement>(null)
  const dialog = useRef<HTMLDivElement>(null)
  const dialogId = useId()
  const tab = capabilities?.tabs.find(tab => tab.key === value.modality)
  const models = tab?.models ?? []
  const defaultModel = models.find(model => model.key === tab?.defaultModel)
  const selected = models.find(model => model.key === value.model)
  const query = search.trim().toLowerCase()
  const results = models.filter(model => [model.key, model.displayName, model.provider].some(label => label.toLowerCase().includes(query)))

  useEffect(() => {
    if (!open) return
    dialog.current?.focus()
    function close() {
      setOpen(false)
      anchor.current?.focus()
    }
    function outside(event: PointerEvent) {
      if (!root.current?.contains(event.target as Node)) requestAnimationFrame(close)
    }
    function onKey(event: globalThis.KeyboardEvent) {
      if (event.key === 'Escape') { event.preventDefault(); close() }
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  return <div ref={root} className="relative">
    <Button ref={anchor} size="sm" aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? dialogId : undefined}
      className="h-7 gap-1.5 rounded-full pl-1 pr-2.5" onClick={() => setOpen(current => !current)}>
      <Avatar id="galax" small />
      <span aria-label={value.enabled ? '已开启' : '已关闭'} className={`size-1.5 shrink-0 rounded-full ${value.enabled ? 'bg-accent-hi' : 'bg-t2'}`} />
      Galax · {value.modality === 'video' ? '视' : '图'}·{value.mode === 'draft' ? '抽卡' : '升级'}
    </Button>
    {open && <div ref={dialog} id={dialogId} role="dialog" aria-label="Galax 生成设置" tabIndex={-1}
      className="absolute bottom-full left-0 z-30 mb-2 w-[min(26rem,calc(100vw-3rem))] space-y-3 rounded-md border border-line bg-raised p-3 shadow-lg">
      <label className="flex items-center justify-between gap-2 wb-body">
        默认生成模式
        <Switch checked={value.enabled} onCheckedChange={enabled => onChange({ ...value, enabled })} />
      </label>
      <div role="group" aria-label="生成类型" className="flex flex-wrap gap-1">
        {tabs.map(([key, label]) => {
          const enabled = key === 'image' || key === 'video'
          return <Button key={key} size="sm" disabled={!enabled}
            variant={value.modality === key ? 'secondary' : 'ghost'} aria-pressed={value.modality === key}
            title={enabled ? undefined : '即将上线（P3）'}
            onClick={() => {
              if (enabled && key !== value.modality) {
                setSearch('')
                setExpanded(false)
                onChange({ ...value, modality: key, model: null })
              }
            }}>{label}{!enabled && <span className="text-xs">即将上线</span>}</Button>
        })}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-1 wb-body">
        <span>{selected?.displayName ?? value.model ?? ('默认模型' + (defaultModel ? ' · ' + defaultModel.displayName : ''))}</span>
        <Button size="sm" variant="ghost" aria-expanded={expanded} disabled={!models.length}
          onClick={() => setExpanded(current => !current)}>{expanded ? '收起模型' : '更多模型'}</Button>
      </div>
      {expanded && <div className="space-y-1">
        <input aria-label="搜索模型" placeholder="搜索模型" value={search} onChange={event => setSearch(event.target.value)}
          onKeyDown={event => { if (event.key === 'Enter') event.preventDefault() }}
          className="w-full rounded border border-line bg-sunken px-2 py-1 wb-body" />
        <div className="flex max-h-40 flex-col overflow-auto">
          <Button size="sm" variant="ghost" aria-pressed={!value.model}
            onClick={() => { onChange({ ...value, model: null }); setExpanded(false) }}>默认模型</Button>
          {results.map(model => <Button key={model.key} size="sm" variant="ghost" aria-pressed={model.key === value.model}
            onClick={() => { onChange({ ...value, model: model.key }); setExpanded(false) }}>{model.displayName}</Button>)}
          {!results.length && <span className="text-xs text-t2">没有匹配的模型</span>}
        </div>
      </div>}
      {capabilities?.degraded ? <p className="wb-caption text-t2">未检测到 art-cli</p>
        : failed ? <p className="wb-caption text-t2">暂时无法加载模型目录</p>
          : !capabilities && <p className="wb-caption text-t2">正在加载模型目录…</p>}
      <Segmented label="生成模式" value={value.mode} options={[{ value: 'draft', label: '抽卡' }, { value: 'upgrade', label: '升级' }]}
        onChange={mode => onChange({ ...value, mode })} />
      {value.modality === 'video' && value.mode === 'upgrade' &&
        <p className="wb-caption text-t2">视频升级请直接点草稿卡片的「升 1080p/4K」</p>}
    </div>}
  </div>
}
