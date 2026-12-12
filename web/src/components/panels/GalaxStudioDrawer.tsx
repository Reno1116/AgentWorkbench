import { useId, useRef, useState, type FormEvent } from 'react'
import { createPortal } from 'react-dom'
import type { GalaxCapabilities, GalaxOptions, GalaxSendOptions, Room } from '../../types'
import { Avatar } from '../Identity'
import { galaxTabs } from '../room/GalaxTray'
import { Badge } from '../ui/badge'
import { Button } from '../ui/button'
import { Card } from '../ui/card'
import { Drawer } from '../ui/drawer'
import { Field } from '../ui/field'
import { Input } from '../ui/input'
import { Segmented } from '../ui/segmented'
import { Select } from '../ui/select'
import { Separator } from '../ui/separator'
import { Textarea } from '../ui/textarea'

type Intent = NonNullable<GalaxOptions['intent']>
type Modality = GalaxOptions['modality']
const intentsByModality: Record<Modality, Partial<Record<Intent, string>>> = {
  image: {
    generate: '文/图生图', 'multiview-generate': '四视图生成 · 需 1 图', 'multiview-edit': '四视图编辑 · 需 4 图',
    'layer-decompose': 'AI 拆图层 ZIP · 需 1 图', enhance: '图片增强 · 需 1 图',
  },
  video: { generate: '视频生成', enhance: '视频增强' },
  audio: { generate: '音频/音乐生成' },
  model_3d: { generate: '3D 模型生成', operation: '3D 后处理' },
  assets: { upload: '上传素材', download: '下载素材' },
}
const audioModes = {
  text_to_audio: '文生音频', reference_to_audio: '多模态参考',
  audio_separation: '音频分轨', video_dubbing: '视频翻配',
} satisfies Record<NonNullable<GalaxOptions['audioMode']>, string>
const operations = { retopo: '重拓扑', convert: '格式转换', rig: '自动绑骨' }
const formats = { '': '默认偏好', glb: 'GLB', fbx: 'FBX', obj: 'OBJ' }
const quality = [{ value: 'draft', label: '抽卡' }, { value: 'upgrade', label: '升级' }] as const
const assetPattern = /^[A-Za-z0-9_\-]{6,64}$/
const draftPattern = /^[A-Za-z0-9_\-]{6,128}$/

function Choice<Value extends string>({ label, value, options, onChange }: {
  label: string; value: Value; options: Partial<Record<Value, string>>; onChange: (value: Value) => void
}) {
  const id = useId()
  return <Field label={label} htmlFor={id}>
    <Select id={id} value={value} onChange={event => onChange(event.target.value as Value)}>
      {Object.entries(options).map(([key, text]) => <option key={key} value={key}>{String(text)}</option>)}
    </Select>
  </Field>
}

export function GalaxStudioDrawer({ open, onOpenChange, initial, capabilities, room, attachments, blocked, send }: {
  open: boolean; onOpenChange: (open: boolean) => void
  initial: Pick<GalaxOptions, 'modality' | 'mode'> & { model: string | null }
  capabilities?: GalaxCapabilities; room: Room; attachments: string[]; blocked: boolean
  send: (text: string, options: GalaxSendOptions) => Promise<boolean>
}) {
  const [modality, setModality] = useState(initial.modality)
  const [selection, setSelection] = useState<Intent>()
  const [mode, setMode] = useState(initial.mode)
  const [model, setModel] = useState(initial.model ?? '')
  const [audioMode, setAudioMode] = useState<NonNullable<GalaxOptions['audioMode']>>('text_to_audio')
  const [operation, setOperation] = useState<NonNullable<GalaxOptions['operation']>>('retopo')
  const [exportFormat, setExportFormat] = useState<NonNullable<GalaxOptions['exportFormat']> | ''>('')
  const [assetId, setAssetId] = useState('')
  const [draftJobId, setDraftJobId] = useState('')
  const [resolution, setResolution] = useState<NonNullable<GalaxOptions['resolution']>>('1080p')
  const [prompt, setPrompt] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  const submitting = useRef(false)
  const id = useId()
  const catalog = capabilities?.tabs.find(tab => tab.key === modality)
  const labels = intentsByModality[modality]
  const intents = catalog?.intents?.length ? catalog.intents : Object.keys(labels) as Intent[]
  const intent = selection && intents.includes(selection) ? selection : intents[0]
  const models = { '': '默认模型', ...Object.fromEntries(catalog?.models.map(item => [item.key, item.displayName]) ?? []) }
  const selectedModel = catalog?.models.some(item => item.key === model) ? model : ''
  const image = modality === 'image'
  const video = modality === 'video'
  const audio = modality === 'audio'
  const model3d = modality === 'model_3d'
  const generate = intent === 'generate'
  const showMode = generate && (image || video)
  const upgrade = generate && video && mode === 'upgrade'
  const needsAsset = intent === 'download' || intent === 'operation' || (video && intent === 'enhance')
    || (audio && audioMode !== 'text_to_audio')
  const showAsset = needsAsset || (model3d && generate)
  const showFormat = model3d && (generate || operation === 'convert')
  const reference = catalog?.fieldsByIntent?.[intent]?.find(field => 'min' in field
    && (field.kind === 'image' || (Array.isArray(field.kind) && field.kind.includes('image'))))
  const min = reference && 'min' in reference ? reference.min : image && !generate ? (intent === 'multiview-edit' ? 4 : 1) : intent === 'upload' ? 1 : 0
  const max = reference && 'max' in reference ? reference.max : image && generate ? 4 : image || (generate && (video || model3d)) || intent === 'upload' ? 1 : 0
  const count = attachments.length
  const attachmentError = count < min ? `此操作需要 ${min} 张已上传图片，请先在消息框添加。`
    : max > 0 && count > max ? `此操作最多使用 ${max} 张图片，请先移除多余附件。` : ''
  const needsPrompt = generate && (image || video || (audio && ['text_to_audio', 'reference_to_audio'].includes(audioMode))
    || (model3d && !count && !assetId.trim()))
  const validAsset = assetPattern.test(assetId.trim())
  const validDraft = draftPattern.test(draftJobId.trim())
  const disabled = room.archived || blocked || sending || Boolean(attachmentError) || (needsPrompt && !prompt.trim())
    || (needsAsset && !validAsset) || (showAsset && Boolean(assetId.trim()) && !validAsset) || (upgrade && !validDraft)

  function changeModality(next: Modality) {
    if (next === modality) return
    setModality(next)
    setSelection(undefined)
    setModel('')
    setAssetId('')
    setExportFormat('')
    setError('')
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (disabled || submitting.current) return
    submitting.current = true
    setSending(true)
    setError('')
    try {
      const sent = await send(`@galax ${prompt.trim()}`.trimEnd(), {
        mentions: ['galax'], attachments: max ? attachments : [],
        galax: {
          modality, intent, mode: showMode ? mode : 'draft', model: selectedModel || undefined,
          audioMode: audio ? audioMode : undefined,
          operation: intent === 'operation' ? operation : undefined,
          exportFormat: showFormat && exportFormat ? exportFormat : undefined,
          assetId: showAsset ? assetId.trim() || undefined : undefined,
          ...(upgrade && { draftJobId: draftJobId.trim(), resolution }),
        },
      })
      if (sent) onOpenChange(false)
      else setError('当前无法提交，请稍后重试。')
    } catch (error) {
      setError(error instanceof Error ? error.message : '提交失败')
    } finally {
      submitting.current = false
      setSending(false)
    }
  }

  return createPortal(<Drawer open={open} onDismiss={() => { if (!submitting.current) onOpenChange(false) }}
    className="fixed" aria-labelledby={`${id}-title`}>
    <header className="flex items-center justify-between gap-2 border-b border-line p-3">
      <h2 id={`${id}-title`} className="flex items-center gap-2 text-title-lg">
        <Avatar id="galax" small />Galax 多模态工作台
      </h2>
      <Button size="sm" variant="ghost" data-drawer-focus disabled={sending} onClick={() => onOpenChange(false)}>关闭</Button>
    </header>
    <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 space-y-3 overflow-auto p-3">
        <Segmented label="能力" options={galaxTabs} value={modality} onChange={changeModality} disabled={sending} />
        <Choice label="意图" value={intent} options={Object.fromEntries(intents.map(key => [key, labels[key]]))}
          onChange={(next: Intent) => { setSelection(next); setAssetId(''); setError('') }} />
        <Choice label="模型" value={selectedModel} options={models} onChange={setModel} />
        {showMode && <Segmented label="生成模式" options={quality} value={mode} onChange={setMode} />}
        {upgrade && <>
          <Field label="当前房间的视频草稿任务 ID" htmlFor={`${id}-draft`} required
            hint="也可以从草稿卡片直接发起升级。" error={draftJobId.trim() && !validDraft ? '请输入有效的草稿任务 ID。' : undefined}>
            <Input id={`${id}-draft`} value={draftJobId} onChange={event => setDraftJobId(event.target.value)}
              aria-describedby={`${id}-draft-${draftJobId.trim() && !validDraft ? 'error' : 'hint'}`} required />
          </Field>
          <Segmented label="正式版分辨率" value={resolution} options={[{ value: '1080p', label: '1080p' }, { value: '4K', label: '4K' }]} onChange={setResolution} />
        </>}
        {audio && <Choice label="音频模式" value={audioMode} options={audioModes} onChange={setAudioMode} />}
        {intent === 'operation' && <Choice label="后处理操作" value={operation} options={operations} onChange={setOperation} />}
        {showFormat && <Choice label="导出格式" value={exportFormat} options={formats} onChange={setExportFormat} />}
        {showAsset && <Field label="Asset ID" htmlFor={`${id}-asset`} required={needsAsset}
          hint="可使用上传素材返回的 ID。" error={assetId.trim() && !validAsset ? '请输入有效的 Asset ID。' : undefined}>
          <Input id={`${id}-asset`} value={assetId} onChange={event => setAssetId(event.target.value)}
            aria-describedby={`${id}-asset-${assetId.trim() && !validAsset ? 'error' : 'hint'}`} required={needsAsset} />
        </Field>}
        <Card className="space-y-1 p-2">
          <Badge variant="neutral">已上传 {count} 张图片</Badge>
          {attachmentError && <p role="status" className="text-caption text-warn">{attachmentError}</p>}
          {intent === 'multiview-edit' && <p className="text-caption text-t2">附件顺序为正面、左侧、背面、右侧。</p>}
          {!max && count > 0 && <p className="text-caption text-t2">当前意图无需输入框里的图片。</p>}
        </Card>
        <Field label="提示词" htmlFor={`${id}-prompt`} required={needsPrompt}>
          <Textarea id={`${id}-prompt`} rows={4} value={prompt} required={needsPrompt}
            onChange={event => setPrompt(event.target.value)} />
        </Field>
      </div>
      <Separator />
      <footer className="space-y-2 p-3">
        {error && <p role="alert" className="text-caption text-danger">{error}</p>}
        <Button type="submit" variant="primary" className="w-full" disabled={disabled}>
          {sending ? '发送中…' : '发送到房间生成'}
        </Button>
      </footer>
    </form>
  </Drawer>, document.body)
}
