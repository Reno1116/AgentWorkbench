import { useRef, useState } from 'react'
import { ArrowUp, AtSign, Check, RotateCcw, X } from 'lucide-react'
import { AccountBadge, Avatar, MemberStatusLabel } from '@/components/Identity'
import { MessageRow, type DisplayMessage } from '@/components/room/MessageRow'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { ListRow } from '@/components/ui/list-row'
import { Segmented } from '@/components/ui/segmented'
import { StatusPill } from '@/components/ui/status-pill'
import { Textarea } from '@/components/ui/textarea'
import type { Member } from '@/types'

function sample(id: string, vendor: string, label: string, accountKind: Member['accountKind'] = 'third-party'): Member {
  return { id, vendor, label, accountKind, available: true, status: 'idle', supportedModels: [],
    supportedEfforts: [], allowCustomModel: false }
}

const marks = [
  sample('claude-gala', 'claude', 'Claude', 'company'),
  sample('codex-me', 'codex', 'Codex', 'personal'),
  sample('deepseek', 'deepseek', 'DeepSeek'),
  sample('gemini', 'gemini', 'Gemini'),
  sample('glm', 'glm', 'GLM'),
  sample('gala', 'gateway', 'Gala 网关', 'company'),
  sample('galax', 'galax', 'Galax', 'company'),
  sample('sample-custom', 'custom', '自定义'),
]
const seats = [...marks.slice(0, -1), sample('claude-me', 'claude', 'Claude', 'personal'),
  sample('codex-gala', 'codex', 'Codex', 'company')]
const directory = new Map(seats.map(m => [m.id, m]))
const surfaces = [{ value: 'canvas', label: '画布' }, { value: 'sidebar', label: '侧栏' }, { value: 'raised', label: '面板' }]
const sizes = ['16', '20', '30', '48'].map(value => ({ value, label: value + ' px' }))
const messages: DisplayMessage[] = [
  { id: 'question', role: 'user', text: '新界面还有哪些细节需要确认？', at: null,
    reads: seats.slice(0, 3).map(m => ({ memberId: m.id, state: 'read' })) },
  { id: 'plan', role: 'member', member: seats[0], at: null,
    text: '请看一下 **模型标志** 在成员列表和已读回执里是否清晰。' },
]

export function ModelShowcase() {
  const [size, setSize] = useState('30')
  const [surface, setSurface] = useState('canvas')
  const [speaker, choose] = useState(seats[1])
  const [draft, setDraft] = useState('')
  const [quoted, setQuoted] = useState<DisplayMessage>()
  const [sent, setSent] = useState<{ message: DisplayMessage; quoted?: DisplayMessage }[]>([])
  const [approved, approve] = useState(false)
  const textarea = useRef<HTMLTextAreaElement>(null)
  const feed = useRef<HTMLDivElement>(null)
  const current: DisplayMessage = { id: 'review', role: 'member', member: speaker, at: null,
    text: '图标已经去掉了底板。切换上方的底色和尺寸，可以对照不同场景的效果。' }

  function send() {
    if (!draft.trim()) return
    setSent([...sent, { message: { id: 'local-' + sent.length, role: 'user', at: null,
      text: draft.trim(), replyTo: quoted?.id }, quoted }])
    setDraft('')
    setQuoted(undefined)
    textarea.current?.focus()
    requestAnimationFrame(() => feed.current?.scrollTo({ top: feed.current.scrollHeight }))
  }

  function reset() {
    setDraft('')
    setSent([])
    setQuoted(undefined)
    choose(seats[1])
    approve(false)
    setSize('30')
    setSurface('canvas')
    feed.current?.scrollTo({ top: 0 })
  }

  return <section id="gallery-marks" className="gallery-grid gallery-spaced" aria-labelledby="marks-title">
    <div className="gallery-row gallery-between">
      <h2 id="marks-title" className="gallery-title-lg">模型标志</h2>
      <div className="gallery-row">
        <Segmented label="标志背景" options={surfaces} value={surface} onChange={setSurface} />
        <Segmented label="标志尺寸" options={sizes} value={size} onChange={setSize} />
      </div>
    </div>
    <div className="model-strip" style={{ background: `var(--color-${surface})` }}>
      {marks.map(m => <div key={m.id}>
        <span className="mark-space" style={{ width: size + 'px' }}><Avatar id={m.id} vendor={m.vendor} /></span>
        <span>{m.label}</span>
      </div>)}
    </div>
    <div className="gallery-row gallery-between">
      <h2 className="gallery-title-lg">房间预览</h2>
      <div className="gallery-row">
        <span className="gallery-caption gallery-muted">本地演示 · 不会发起模型请求</span>
        <Button size="sm" variant="ghost" onClick={reset}><RotateCcw size={14} />重置</Button>
      </div>
    </div>
    <div className="demo-desk">
      <div className="demo-chat">
        <div className="gallery-row gallery-between demo-heading">
          <strong>工作台界面优化</strong>
          <StatusPill tone={approved ? 'ok' : 'warn'}>{approved ? '已确认' : '待确认'}</StatusPill>
        </div>
        <div className="timeline demo-feed" ref={feed}>
          <div className="timeline-inner">
            {[...messages, current].map(message => <MessageRow key={message.id} message={message}
              directory={directory} roster={seats} history={false} onQuote={m => {
                setQuoted(m)
                textarea.current?.focus()
              }} />)}
            <Card className="gallery-row gallery-between demo-approval">
              <span>{approved ? '已确认示例效果' : '确认图标显示效果'}</span>
              <Button variant={approved ? 'ghost' : 'primary'} size="sm" onClick={() => approve(!approved)}>
                {approved ? <><RotateCcw size={13} />撤销</> : <><Check size={14} />确认示例</>}
              </Button>
            </Card>
            {sent.map(entry => <MessageRow key={entry.message.id} {...entry} roster={seats} directory={directory} history={false} />)}
          </div>
        </div>
        <div className="composer demo-compose">
          {quoted && <div className="gallery-row gallery-between gallery-muted">
            <span>引用 {quoted.member?.label}</span>
            <Button variant="ghost" size="sm" aria-label="取消引用" onClick={() => setQuoted(undefined)}><X size={13} /></Button>
          </div>}
          <Textarea ref={textarea} aria-label="示例消息" value={draft} rows={1} placeholder="输入消息，在本页预览…"
            onChange={event => setDraft(event.target.value)} onKeyDown={event => {
              if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
              event.preventDefault()
              send()
            }} />
          <div className="gallery-row gallery-between">
            <DropdownMenu>
              <DropdownMenuTrigger asChild><Button size="icon" variant="ghost" aria-label="提及成员"><AtSign size={16} /></Button></DropdownMenuTrigger>
              <DropdownMenuContent aria-label="成员" align="start" onCloseAutoFocus={event => {
                event.preventDefault()
                textarea.current?.focus()
              }}>
                {seats.map(m => <DropdownMenuItem key={m.id} onSelect={() => setDraft(draft + '@' + m.id + ' ')}>
                  <Avatar small id={m.id} vendor={m.vendor} />{m.label}<AccountBadge kind={m.accountKind} />
                </DropdownMenuItem>)}
              </DropdownMenuContent>
            </DropdownMenu>
            <div className="gallery-row">
              <span className="gallery-caption gallery-muted">仅保留在当前页面</span>
              <Button size="icon" variant="primary" disabled={!draft.trim()} aria-label="发送示例消息" onClick={send}><ArrowUp size={16} /></Button>
            </div>
          </div>
        </div>
      </div>
      <aside className="demo-roster" aria-label="示例账号">
        <div className="gallery-row gallery-between demo-heading"><strong>可预览账号</strong><span className="gallery-muted">{seats.length} 个</span></div>
        <div className="demo-seats">
          {seats.map(m => <ListRow key={m.id} selected={speaker === m} onClick={() => choose(m)}
            leading={<Avatar small id={m.id} vendor={m.vendor} />}
            title={<span className="seat-title">{m.label}<AccountBadge kind={m.accountKind} /></span>}
            trailing={<MemberStatusLabel member={{ ...m, status: speaker === m ? 'working' : 'idle' }} />} />)}
        </div>
        <p className="gallery-caption gallery-muted">点选成员，预览发言样式。</p>
      </aside>
    </div>
  </section>
}
