import { useState, useSyncExternalStore, type ComponentProps } from 'react'
import { Button } from '../components/ui/button'
import { Card } from '../components/ui/card'
import { Input } from '../components/ui/input'
import { COLOR_SPEC, FONT_SPEC, getAppearanceSnapshot, resetAppearance, setAppearance, subscribeAppearance, type ColorKey, type FontKey } from './appearance'

const fontKeys = Object.keys(FONT_SPEC) as FontKey[]
const colorKeys = Object.keys(COLOR_SPEC) as ColorKey[]

type DraftInputProps = Omit<ComponentProps<typeof Input>, 'value'> & {
  value: string
  onCommit: (value: string) => void
}

function DraftInput({ value, onCommit, ...props }: DraftInputProps) {
  const [draft, setDraft] = useState<string>()
  return <Input {...props}
    value={draft ?? value}
    onChange={event => setDraft(event.currentTarget.value)}
    onBlur={() => {
      if (draft !== undefined) onCommit(draft)
      setDraft(undefined)
    }}
    onKeyDown={event => {
      if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
        event.preventDefault()
        event.currentTarget.blur()
      }
    }}
  />
}

function updateFont(key: FontKey, size: number) {
  if (!Number.isFinite(size)) return
  const current = getAppearanceSnapshot()
  setAppearance({ ...current, font: { ...current.font, [key]: size } })
}

function updateColor(key: ColorKey, input: string) {
  const hex = input.toLowerCase().replace(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/, '#$1$1$2$2$3$3')
  if (!/^#[0-9a-f]{6}$/.test(hex)) return
  const current = getAppearanceSnapshot()
  setAppearance({ ...current, color: { ...current.color, [key]: hex } })
}

export function AppearanceSettingsCard() {
  const appearance = useSyncExternalStore(subscribeAppearance, getAppearanceSnapshot)
  const [resetCount, setResetCount] = useState(0)

  return <Card className="grid gap-3" aria-labelledby="appearance-settings-heading">
    <div className="flex items-center justify-between gap-2">
      <h3 className="wb-title-md" id="appearance-settings-heading">字体与颜色</h3>
      <Button type="button" size="sm" onClick={() => {
        resetAppearance()
        setResetCount(count => count + 1)
      }}>恢复默认</Button>
    </div>
    <div className="appearance-fields" key={resetCount}>
      <fieldset className="grid min-w-0 content-start gap-2">
        <legend className="wb-caption mb-2 text-t2">字号</legend>
        {fontKeys.map(key => {
          const { label, min, max } = FONT_SPEC[key]
          const size = appearance.font[key]
          return <div key={key} className="grid grid-cols-[minmax(0,6em)_minmax(0,1fr)_auto] items-center gap-2">
            <label htmlFor={`appearance-font-${key}`}>{label}</label>
            <input id={`appearance-font-${key}`} className="w-full min-w-0 accent-accent" type="range"
              min={min} max={max} step={1} value={size}
              onChange={event => updateFont(key, event.currentTarget.valueAsNumber)} />
            <div className="flex items-center gap-1">
              <DraftInput className="w-16" aria-label={`${label}字号（像素）`}
                type="number" min={min} max={max} step={1} value={String(size)}
                onCommit={draft => { if (draft !== '') updateFont(key, Number(draft)) }} />
              <span className="text-t2" aria-hidden="true">px</span>
            </div>
          </div>
        })}
      </fieldset>
      <fieldset className="grid min-w-0 content-start gap-2">
        <legend className="wb-caption mb-2 text-t2">颜色</legend>
        {colorKeys.map(key => {
          const { label } = COLOR_SPEC[key]
          const hex = appearance.color[key]
          return <div key={key} className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-2">
            <label htmlFor={`appearance-color-${key}`}>{label}</label>
            <input id={`appearance-color-${key}`} className="h-8 w-10 rounded-md border border-line bg-sunken p-1"
              type="color" value={hex}
              onChange={event => updateColor(key, event.currentTarget.value)} />
            <DraftInput className="w-23 font-mono" aria-label={`${label}颜色 HEX`}
              type="text" maxLength={7} value={hex} spellCheck={false}
              onCommit={draft => updateColor(key, draft)} />
          </div>
        })}
      </fieldset>
    </div>
    <div className="markdown min-w-0 rounded-md border border-line bg-sunken p-3">
      <h1 id="appearance-preview">实时预览</h1>
      <h2>协作记录</h2>
      <h3>验证结果</h3>
      <p>用 <code>npm run build</code> 生成产物。<a href="#appearance-preview">返回预览标题</a></p>
      <div className="code-block">
        <div className="code-tools">命令输出</div>
        <pre tabIndex={0}><code>Build complete</code></pre>
      </div>
    </div>
  </Card>
}
