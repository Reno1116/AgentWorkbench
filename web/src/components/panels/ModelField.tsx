import { useState } from 'react'
import type { Member } from '../../types'
import { Button } from '../ui/button'
import { Input } from '../ui/input'

export function ModelField({ member, value, change, disabled, confirmCustom = false, defaultLabel = '渠道默认' }: {
  member: Pick<Member, 'label' | 'supportedModels' | 'allowCustomModel'>
  value: string; change: (value: string) => void; disabled: boolean; confirmCustom?: boolean; defaultLabel?: string
}) {
  const { label, supportedModels, allowCustomModel } = member
  const catalog = supportedModels.join('\n')
  const [editor, setEditor] = useState<{ value: string; draft: string; catalog: string }>()
  const editing = editor?.value === value && editor.catalog === catalog
  const unknown = Boolean(value && !supportedModels.includes(value))
  const custom = allowCustomModel && (editing || unknown)
  const draft = editing ? editor.draft : value
  const input = <Input aria-label={`${label} 自定义模型 ID`} value={draft} maxLength={64} placeholder="输入模型 ID"
    disabled={disabled} spellCheck={false} onChange={event => {
      const next = event.target.value
      setEditor({ value: confirmCustom ? value : next, draft: next, catalog })
      if (!confirmCustom) change(next)
    }} />
  const customInput = confirmCustom ? <div className="flex min-w-0 items-center gap-2">
    {input}
    <Button type="button" disabled={disabled || draft.trim() === value} onClick={() => {
      setEditor(undefined)
      change(draft.trim())
    }}>应用</Button>
  </div> : input

  if (allowCustomModel && !supportedModels.length) return customInput
  return <>
    <select className="wb-select min-w-0" aria-label={`${label} 模型`} value={custom ? ':custom:' : value}
      disabled={disabled || (!supportedModels.length && !value)} onChange={event => {
        const selected = event.target.value
        if (selected === ':custom:') setEditor({ value, draft: value, catalog })
        else {
          setEditor(undefined)
          change(selected)
        }
      }}>
      <option value="">{defaultLabel}</option>
      {supportedModels.map(model => <option key={model} value={model}>{model}</option>)}
      {unknown && !allowCustomModel && <option value={value}>{value}（当前）</option>}
      {allowCustomModel && <option value=":custom:">自定义模型 ID…</option>}
    </select>
    {custom && customInput}
  </>
}
