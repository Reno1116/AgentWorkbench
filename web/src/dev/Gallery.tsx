import { useState } from 'react'
import { Plus } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Dialog, DialogBody, DialogFooter, DialogHeader } from '@/components/ui/dialog'
import { Drawer } from '@/components/ui/drawer'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { EmptyState } from '@/components/ui/empty-state'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { ListRow } from '@/components/ui/list-row'
import { Progress } from '@/components/ui/progress'
import { Segmented } from '@/components/ui/segmented'
import { Select } from '@/components/ui/select'
import { SettingsSection, SettingsRow } from '@/components/ui/settings-section'
import { Skeleton } from '@/components/ui/skeleton'
import { StatusPill } from '@/components/ui/status-pill'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'

const colors = [
  { label: '表面与分隔', samples: ['win', 'sidebar', 'canvas', 'raised', 'sunken', 'hover', 'active', 'line', 'line-hi'] },
  { label: '文字', samples: ['t1', 't2', 't3'] },
  { label: '强调', samples: ['accent', 'accent-hi', 'accent-soft'] },
  { label: '状态', samples: ['ok', 'ok-soft', 'warn', 'warn-soft', 'danger', 'danger-soft', 'info', 'info-soft'] },
]

const typography = [
  ['title-lg', '15 / 20'],
  ['title-md', '13 / 18'],
  ['title-sm', '11 / 14'],
  ['body', '13 / 20'],
  ['caption', '11 / 16'],
]

const buttonVariants = ['primary', 'secondary', 'ghost', 'danger', 'outline'] as const
const buttonSizes = ['sm', 'md', 'lg', 'icon'] as const
const badgeVariants = ['neutral', 'ok', 'warn', 'danger', 'info'] as const
const emptyVariants = ['no-rooms', 'no-room-selected', 'no-messages', 'error'] as const
const dialogSizes = ['sm', 'md', 'lg'] as const
type DialogSize = typeof dialogSizes[number]
const segmentOptions = [{ value: 'all', label: '全部' }, { value: 'active', label: '进行中' }] as const

// Tailwind excludes dev/ from source discovery. Gallery layout styles load with this module.
const galleryStyles = `
  .gallery {
    min-height: 100dvh;
    padding: var(--space-6) var(--space-4);
    background: var(--color-canvas);
    color: var(--color-t1);
    font: var(--text-body--font-weight) var(--text-body)/var(--text-body--line-height) var(--font-sans);
  }
  .gallery .gallery-content { display: grid; gap: var(--space-6); max-width: var(--width-reading); margin-inline: auto; }
  .gallery .gallery-row { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-2); }
  .gallery .gallery-heading { justify-content: space-between; border-bottom: 1px solid var(--color-line); padding-bottom: var(--space-4); }
  .gallery .gallery-grid { display: grid; align-content: start; gap: var(--space-3); }
  .gallery .gallery-spaced { gap: var(--space-4); }
  .gallery .gallery-tight { gap: var(--space-2); }
  .gallery .gallery-field, .gallery .gallery-swatch-wrap { display: grid; gap: var(--space-1); }
  .gallery .gallery-swatch-wrap, .gallery .gallery-button-label { inline-size: calc(var(--space-5) * 4); }
  .gallery .gallery-swatch { block-size: var(--space-6); border: 1px solid var(--color-line); border-radius: var(--radius-sm); }
  .gallery .gallery-title-lg { font-size: var(--text-title-lg); line-height: var(--text-title-lg--line-height); font-weight: var(--text-title-lg--font-weight); }
  .gallery .gallery-title-md { font-size: var(--text-title-md); line-height: var(--text-title-md--line-height); font-weight: var(--text-title-md--font-weight); }
  .gallery .gallery-title-sm { font-size: var(--text-title-sm); line-height: var(--text-title-sm--line-height); font-weight: var(--text-title-sm--font-weight); letter-spacing: var(--text-title-sm--letter-spacing); }
  .gallery .gallery-caption, .gallery .gallery-swatch-wrap { font-size: var(--text-caption); line-height: var(--text-caption--line-height); font-weight: var(--text-caption--font-weight); }
  .gallery .gallery-muted { color: var(--color-t2); }
  .gallery .gallery-mono { font-family: var(--font-mono); }
  .gallery .gallery-measure { align-items: baseline; justify-content: space-between; }
  .gallery .gallery-skeleton { block-size: var(--space-6); }
  .gallery .gallery-drawer { position: fixed; gap: var(--space-3); padding: var(--space-4); }
  .gallery .gallery-drawer-close { align-self: flex-start; }
  @media (min-width: 40rem) {
    .gallery .gallery-columns { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }
`

export function Gallery() {
  const [dialogSize, setDialogSize] = useState<DialogSize | null>(null)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [segment, setSegment] = useState<'all' | 'active'>('all')
  const [progress, setProgress] = useState(60)
  const [selectedRow, setSelectedRow] = useState('second')

  return <TooltipProvider>
    <style>{galleryStyles}</style>
    <main className="gallery">
      <div className="gallery-content">
        <header className="gallery-heading gallery-row">
          <h1 className="gallery-title-lg">工作台原语总览</h1>
          <Button asChild variant="ghost"><a href="/">返回工作台</a></Button>
        </header>

        <section className="gallery-grid" aria-labelledby="gallery-colors">
          <h2 id="gallery-colors" className="gallery-title-lg">Color Tokens</h2>
          <Card className="gallery-grid gallery-spaced">
            {colors.map(({ label, samples }) => <div key={label} className="gallery-grid gallery-tight">
              <h3 className="gallery-title-sm gallery-muted">{label}</h3>
              <ul className="gallery-row">
                {samples.map(name => <li key={name} className="gallery-swatch-wrap">
                  <span className="gallery-swatch" style={{ backgroundColor: `var(--color-${name})` }} />
                  <span className="gallery-mono gallery-muted">{name}</span>
                </li>)}
              </ul>
            </div>)}
          </Card>
        </section>

        <section className="gallery-grid" aria-labelledby="gallery-typography">
          <h2 id="gallery-typography" className="gallery-title-lg">Typography</h2>
          <div className="gallery-grid gallery-columns">
            <Card className="gallery-grid gallery-tight">
              <h3 className="gallery-title-md">固定 UI 字号</h3>
              {typography.map(([name, measure]) => <div key={name} className="gallery-row gallery-measure">
                <span style={{ fontSize: `var(--text-${name})`, lineHeight: `var(--text-${name}--line-height)`,
                  fontWeight: `var(--text-${name}--font-weight)`, letterSpacing: `var(--text-${name}--letter-spacing, normal)` }}>{name}</span>
                <span className="gallery-mono gallery-caption gallery-muted">{measure} px</span>
              </div>)}
            </Card>
            <Card className="gallery-grid gallery-tight">
              <h3 className="gallery-title-md">阅读区 · <code>--aw-*</code></h3>
              <div className="markdown">
                <h1>阅读区标题</h1>
                <p>正文跟随外观设置，支持 <code>行内代码</code>。</p>
              </div>
            </Card>
          </div>
        </section>

        <section className="gallery-grid" aria-labelledby="gallery-controls">
          <h2 id="gallery-controls" className="gallery-title-lg">Controls</h2>
          <Card className="gallery-grid">
            <h3 className="gallery-title-md">Button</h3>
            {buttonVariants.map(variant => <div key={variant} className="gallery-row">
              <span className="gallery-button-label gallery-mono gallery-caption gallery-muted">{variant}</span>
              {buttonSizes.map(size => <Button key={size} variant={variant} size={size} aria-label={variant + ' ' + size}>
                {size === 'icon' ? <Plus size={15} strokeWidth={1.5} /> : size}
              </Button>)}
              <Button variant={variant} disabled>禁用</Button>
            </div>)}
          </Card>
          <div className="gallery-grid gallery-columns">
            <Card className="gallery-grid">
              <label className="gallery-field gallery-caption gallery-muted">Input<Input placeholder="工作区名称" /></label>
              <label className="gallery-field gallery-caption gallery-muted">Textarea<Textarea placeholder="工作区说明" rows={2} /></label>
              <label className="gallery-row gallery-caption gallery-muted"><Switch defaultChecked />Switch</label>
              <Segmented label="状态筛选" value={segment} options={segmentOptions} onChange={setSegment} />
            </Card>
            <Card className="gallery-grid">
              <div className="gallery-row">
                {badgeVariants.map(variant => <Badge key={variant} variant={variant}>{variant}</Badge>)}
              </div>
              <Progress aria-label="示例进度" value={progress} />
              <Skeleton className="gallery-skeleton" />
              <div className="gallery-row">
                <Tooltip>
                  <TooltipTrigger asChild><Button>Tooltip</Button></TooltipTrigger>
                  <TooltipContent>悬停或聚焦时展示</TooltipContent>
                </Tooltip>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild><Button>DropdownMenu</Button></DropdownMenuTrigger>
                  <DropdownMenuContent>
                    <DropdownMenuItem onSelect={() => setProgress(100)}>完成示例进度</DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setProgress(60)}>重置示例进度</DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </Card>
          </div>
        </section>

        <section className="gallery-grid" aria-labelledby="gallery-pattern-primitives">
          <h2 id="gallery-pattern-primitives" className="gallery-title-lg">Pattern Primitives</h2>
          <div className="gallery-grid gallery-columns">
            <Card className="gallery-grid">
              <h3 className="gallery-title-md">Select / Field</h3>
              <Field label="界面语言 · md" htmlFor="gallery-language" hint="用于工作台界面" required>
                <Select id="gallery-language" aria-describedby="gallery-language-hint" required>
                  <option>简体中文</option>
                  <option>English</option>
                </Select>
              </Field>
              <Field label="工作区 · sm" htmlFor="gallery-workspace" error="请选择工作区">
                <Select id="gallery-workspace" size="sm" aria-invalid="true" aria-describedby="gallery-workspace-error">
                  <option value="">请选择</option>
                  <option value="demo">示例工作区</option>
                </Select>
              </Field>
              <Field label="只读工作区 · disabled" htmlFor="gallery-disabled-select">
                <Select id="gallery-disabled-select" disabled><option>示例工作区</option></Select>
              </Field>
            </Card>
            <Card className="gallery-grid">
              <SettingsSection title="设置分组" description="通知与列表显示">
                <SettingsRow title="桌面通知" description="任务结束时提醒"
                  control={<Switch aria-label="桌面通知" defaultChecked />} />
                <SettingsRow title="列表密度" control={<Select aria-label="列表密度" size="sm">
                  <option>默认</option>
                  <option>紧凑</option>
                </Select>} />
              </SettingsSection>
            </Card>
            <Card className="gallery-grid gallery-tight">
              <h3 className="gallery-title-md">ListRow</h3>
              <ListRow title="第一项" subtitle="点击选择" selected={selectedRow === 'first'}
                onClick={() => setSelectedRow('first')} />
              <ListRow title="第二项" selected={selectedRow === 'second'} onClick={() => setSelectedRow('second')} />
              <ListRow title="禁用项" disabled onClick={() => setSelectedRow('disabled')} />
              <ListRow title="紧凑行" density="compact" trailing={<StatusPill tone="ok">已完成</StatusPill>} />
            </Card>
            <Card className="gallery-grid">
              <h3 className="gallery-title-md">StatusPill</h3>
              {(['soft', 'plain'] as const).map(surface => <div key={surface} className="gallery-grid gallery-tight">
                <span className="gallery-caption gallery-muted">{surface}</span>
                <div className="gallery-row">
                  {badgeVariants.map(tone => <StatusPill key={tone} tone={tone} surface={surface}>{tone}</StatusPill>)}
                </div>
              </div>)}
            </Card>
          </div>
        </section>

        <section className="gallery-grid" aria-labelledby="gallery-patterns">
          <h2 id="gallery-patterns" className="gallery-title-lg">Containers &amp; Patterns</h2>
          <Card className="gallery-row">
            <h3 className="gallery-title-md">Card</h3>
            {dialogSizes.map(size => <Button key={size} onClick={() => setDialogSize(size)}>Dialog {size}</Button>)}
            <Button onClick={() => setDrawerOpen(open => !open)} aria-expanded={drawerOpen} aria-controls="gallery-drawer">Drawer</Button>
          </Card>
          <div className="gallery-grid gallery-columns">
            {emptyVariants.map(variant => <Card key={variant}>
              <span className="gallery-mono gallery-caption gallery-muted">{variant}</span>
              <EmptyState variant={variant} />
            </Card>)}
          </div>
        </section>
      </div>

      <Drawer id="gallery-drawer" open={drawerOpen} onDismiss={() => setDrawerOpen(false)}
        aria-label="抽屉预览" className="gallery-drawer">
        <h2 className="gallery-title-lg">Drawer</h2>
        <p className="gallery-muted">覆盖式侧栏，可用 Escape 关闭。</p>
        <Button data-drawer-focus className="gallery-drawer-close" onClick={() => setDrawerOpen(false)}>关闭抽屉</Button>
      </Drawer>
      {dialogSize && <Dialog size={dialogSize} label={'Dialog ' + dialogSize} onDismiss={() => setDialogSize(null)}>
        <DialogHeader><h2>Dialog {dialogSize}</h2></DialogHeader>
        <DialogBody>使用 <code>--size-dialog-{dialogSize}</code>，小窗口内随可用空间收窄。</DialogBody>
        <DialogFooter><Button variant="primary" onClick={() => setDialogSize(null)}>关闭预览</Button></DialogFooter>
      </Dialog>}
    </main>
  </TooltipProvider>
}
