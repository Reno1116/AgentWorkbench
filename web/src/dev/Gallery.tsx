import { useState } from 'react'
import { Layers, Plus } from 'lucide-react'
import { Icon, listIconNames } from '@/components/Icon'
import { ModelShowcase } from './ModelShowcase'
import './gallery.css'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { CollapsibleCard } from '@/components/ui/collapsible-card'
import { Dialog, DialogBody, DialogFooter, DialogHeader } from '@/components/ui/dialog'
import { Drawer } from '@/components/ui/drawer'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { EmptyState } from '@/components/ui/empty-state'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { ListRow } from '@/components/ui/list-row'
import { RingProgress } from '@/components/ui/ring-progress'
import { Progress } from '@/components/ui/progress'
import { Segmented } from '@/components/ui/segmented'
import { Separator } from '@/components/ui/separator'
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

const typography = ['title-lg', 'title-md', 'title-sm', 'body', 'caption']
const destinations = [
  ['marks', '模型与房间'], ['colors', '设计基础'], ['controls', '基础控件'],
  ['pattern-primitives', '列表与表单'], ['patterns', '浮层与空态'],
]

const buttonVariants = ['primary', 'secondary', 'ghost', 'danger', 'outline'] as const
const buttonSizes = ['sm', 'md', 'lg', 'icon'] as const
const badgeVariants = ['neutral', 'ok', 'warn', 'danger', 'info'] as const
const emptyVariants = ['no-workspace', 'no-rooms', 'no-room-selected', 'no-messages', 'error'] as const
const dialogSizes = ['sm', 'md', 'lg'] as const
type DialogSize = typeof dialogSizes[number]
const segmentOptions = [{ value: 'all', label: '全部' }, { value: 'active', label: '进行中' }] as const

export function Gallery({ comparisonLink }: { comparisonLink?: string } = {}) {
  const [action, setAction] = useState('点击按钮查看反馈')
  const [workspace, setWorkspace] = useState('')
  const [iconSize, setIconSize] = useState('20')
  const tokens = getComputedStyle(document.documentElement)
  const measure = (key: string) => tokens.getPropertyValue('--' + key).trim()
  const [dialogSize, setDialogSize] = useState<DialogSize | null>(null)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [segment, setSegment] = useState<'all' | 'active'>('all')
  const [progress, setProgress] = useState(60)
  const [selectedRow, setSelectedRow] = useState('second')
  const [refreshes, setRefreshes] = useState(0)
  const [previewOpen, setPreviewOpen] = useState(true)

  return <TooltipProvider>
    <main className="gallery">
      <header className="gallery-top">
        <div className="gallery-row"><Layers size={21} /><strong>AgentWorkbench</strong><Separator orientation="vertical" />界面规范</div>
        <nav aria-label="样板目录">{destinations.map(([id, name]) => <a key={id} href={'#gallery-' + id}>{name}</a>)}</nav>
        <Button asChild variant="ghost"><a href={comparisonLink || '/'}>{comparisonLink ? '对比旧方案' : '返回工作台'}</a></Button>
      </header>
      <div className="gallery-content">
        <div className="gallery-heading gallery-row">
          <h1>雾蓝 <span>·</span> 紧凑</h1>
          <span className="gallery-caption gallery-muted">消息 30 px　/　成员 20 px　/　已读 16 px</span>
        </div>
        <ModelShowcase />

        <section className="gallery-grid" aria-labelledby="gallery-colors">
          <h2 id="gallery-colors" className="gallery-title-lg">色彩系统</h2>
          <Card className="gallery-grid gallery-spaced">
            {colors.map(({ label, samples }) => <div key={label} className="gallery-grid gallery-tight">
              <h3 className="gallery-title-sm gallery-muted">{label}</h3>
              <ul className="gallery-row">
                {samples.map(name => <li key={name} className="gallery-swatch-wrap">
                  <span className="gallery-swatch" style={{ backgroundColor: `var(--color-${name})` }} />
                  <span className="gallery-mono gallery-muted">{name}</span>
                  <code>{measure('color-' + name)}</code>
                </li>)}
              </ul>
            </div>)}
          </Card>
        </section>

        <section className="gallery-grid" aria-labelledby="gallery-typography">
          <h2 id="gallery-typography" className="gallery-title-lg">文字与尺寸</h2>
          <div className="gallery-grid gallery-columns">
            <Card className="gallery-grid gallery-tight">
              <h3 className="gallery-title-md">固定 UI 字号</h3>
              {typography.map(name => <div key={name} className="gallery-row gallery-measure">
                <span style={{ fontSize: `var(--text-${name})`, lineHeight: `var(--text-${name}--line-height)`,
                  fontWeight: `var(--text-${name}--font-weight)`, letterSpacing: `var(--text-${name}--letter-spacing, normal)` }}>{name}</span>
                <span className="gallery-mono gallery-caption gallery-muted">{measure('text-' + name)} / {measure('text-' + name + '--line-height')}</span>
              </div>)}
            </Card>
            <Card className="gallery-grid gallery-tight">
              <h3 className="gallery-title-md">阅读区 · <code>--aw-*</code></h3>
              <div className="markdown">
                <h1>阅读区标题</h1>
                <p>正文跟随外观设置，支持 <code>行内代码</code>。</p>
              </div>
              <Separator />
              <span>间距　{Array.from({ length: 8 }, (_, i) => measure('space-' + (i + 1))).join(' · ')}</span>
              <span>圆角　{['sm', 'md', 'lg'].map(s => measure('radius-' + s)).join(' · ')}</span>
            </Card>
          </div>
          <div className="gallery-row gallery-between">
            <h3 className="gallery-title-md">功能图标</h3>
            <Segmented label="功能图标尺寸" value={iconSize} onChange={setIconSize}
              options={['16', '20', '24'].map(value => ({ value, label: value + ' px' }))} />
          </div>
          <Card className="gallery-icons">
            {listIconNames().map(name => <div key={name}><Icon name={name} size={Number(iconSize)} /><code>{name}</code></div>)}
          </Card>
        </section>

        <section className="gallery-grid" aria-labelledby="gallery-controls">
          <h2 id="gallery-controls" className="gallery-title-lg">基础控件</h2>
          <Card className="gallery-grid">
            <div className="gallery-row gallery-between"><h3 className="gallery-title-md">按钮 · Button</h3>
              <span role="status" className="gallery-caption gallery-muted">{action}</span></div>
            {buttonVariants.map(variant => <div key={variant} className="gallery-row">
              <span className="gallery-button-label gallery-mono gallery-caption gallery-muted">{variant}</span>
              {buttonSizes.map(size => <Button key={size} variant={variant} size={size} aria-label={variant + ' ' + size}
                onClick={() => setAction('已点击 ' + variant + ' / ' + size)}>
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
              <div className="flex gap-2">
                <RingProgress label="单环" outer={1} />
                <RingProgress label="双环" outer={progress / 100} inner={.25} />
                <RingProgress label="耗尽与未知" outer={0} inner={null} />
                <RingProgress label="未知" outer={null} />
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
          <h2 id="gallery-pattern-primitives" className="gallery-title-lg">列表与表单</h2>
          <h3 className="gallery-title-md">折叠卡片 · CollapsibleCard</h3>
          <CollapsibleCard title="默认展开">
            聚焦标题后按 Enter 或空格键收起正文。
          </CollapsibleCard>
          <CollapsibleCard title="默认收起" defaultOpen={false} summary="3 名成员">
            成员甲、成员乙、成员丙
          </CollapsibleCard>
          <CollapsibleCard title="独立操作" open={previewOpen} onOpenChange={setPreviewOpen}
            action={<Button size="sm" variant="ghost" onClick={() => setRefreshes(n => n + 1)}>刷新示例（{refreshes}）</Button>}>
            <Button size="sm" onClick={() => setRefreshes(0)}>重置计数</Button>
          </CollapsibleCard>
          <div className="gallery-grid gallery-columns">
            <Card className="gallery-grid">
              <h3 className="gallery-title-md">Select / Field</h3>
              <Field label="界面语言 · md" htmlFor="gallery-language" hint="用于工作台界面" required>
                <Select id="gallery-language" aria-describedby="gallery-language-hint" required>
                  <option>简体中文</option>
                  <option>English</option>
                </Select>
              </Field>
              <Field label="工作区 · sm" htmlFor="gallery-workspace" error={!workspace && '请选择工作区'}>
                <Select id="gallery-workspace" size="sm" aria-invalid={!workspace} value={workspace} onChange={e => setWorkspace(e.target.value)}
                  aria-describedby={workspace ? undefined : 'gallery-workspace-error'}>
                  <option value="">请选择</option>
                  <option value="local">示例工作区</option>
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
          <h2 id="gallery-patterns" className="gallery-title-lg">浮层与空态</h2>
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
