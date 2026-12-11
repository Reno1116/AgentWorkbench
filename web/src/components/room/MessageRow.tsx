import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { ChatMessage, Member, MessageRead } from '../../types'
import { formatCount, formatTime } from '../../lib/format'
import { AccountBadge, Avatar, DegradedBadge, memberName } from '../Identity'
import { Markdown } from '../Markdown'
import { Icon } from '../Icon'

export type DisplayMessage = Pick<ChatMessage, 'id' | 'role' | 'text' | 'replyTo' | 'routed' | 'partial' | 'reads' | 'guest' | 'memberId'> & {
  at: string | null; kind?: string; from?: string; to?: string; member?: Member
  round?: number; timeLabel?: string; vendor?: string; roomRole?: string
}

export type MessageHandlers = {
  onQuote?: (message: DisplayMessage) => void
  onForward?: (memberId: string, message: DisplayMessage) => void
}

function Receipts({ reads, directory }: { reads: MessageRead[]; directory: Map<string, Member> }) {
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const details = useRef<HTMLUListElement>(null)
  const [hovered, setHovered] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const open = hovered || expanded

  useLayoutEffect(() => {
    const button = trigger.current
    const list = details.current
    const viewport = button?.closest('.timeline')
    if (!open || !button || !list || !viewport) return
    const place = () => {
      const anchor = button.getBoundingClientRect()
      const bounds = viewport.getBoundingClientRect()
      const above = anchor.top - bounds.top
      const below = bounds.bottom - anchor.bottom
      const up = below < Math.min(list.scrollHeight + 2, 192) && above > below
      list.dataset.side = up ? 'above' : 'below'
      list.style.maxHeight = `${Math.max(24, Math.min(192, up ? above : below))}px`
    }
    place()
    viewport.addEventListener('scroll', place)
    const observer = new ResizeObserver(place)
    observer.observe(viewport)
    return () => {
      viewport.removeEventListener('scroll', place)
      observer.disconnect()
    }
  }, [open, reads.length])

  return <div className="read-receipts" onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setExpanded(false) }}
    onKeyDown={event => {
      if (event.key === 'Escape' && open) {
        event.preventDefault()
        trigger.current?.focus({ preventScroll: true })
        setHovered(false)
        setExpanded(false)
      }
    }}>
    <button ref={trigger} type="button" className="quiet-button" aria-controls={id} aria-expanded={open}
      aria-label={`查看 ${formatCount(reads.length)} 名已阅成员`} onClick={() => {
        if (expanded) setHovered(false)
        setExpanded(!expanded)
      }}>
      {reads.slice(0, 3).map(({ memberId, state }) => <span key={memberId} data-state={state}>
        <Avatar id={memberId} accountKind={directory.get(memberId)?.accountKind} vendor={directory.get(memberId)?.vendor} src={directory.get(memberId)?.avatar} small />
      </span>)}
      {reads.length > 3 && <span>+{formatCount(reads.length - 3)}</span>}
    </button>
    <ul ref={details} id={id} hidden={!open} tabIndex={expanded ? 0 : undefined} className="read-details" aria-label="已阅明细">
      {reads.map(({ memberId, state }) => <li key={memberId}>
        <Avatar id={memberId} accountKind={directory.get(memberId)?.accountKind} vendor={directory.get(memberId)?.vendor} src={directory.get(memberId)?.avatar} small />
        <span>{memberName(directory.get(memberId), memberId)} <AccountBadge kind={directory.get(memberId)?.accountKind} /> · {state === 'silent' ? '已阅未回复' : '已阅'}</span>
      </li>)}
    </ul>
  </div>
}

function CopyMessage({ text }: { text: string }) {
  const [feedback, setFeedback] = useState<{ label: string }>()

  useEffect(() => {
    if (!feedback) return
    const timer = window.setTimeout(() => setFeedback(undefined), 1500)
    return () => window.clearTimeout(timer)
  }, [feedback])

  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
      setFeedback({ label: '已复制' })
    } catch {
      setFeedback({ label: '复制失败' })
    }
  }

  return <button type="button" className="quiet-button" onClick={() => void copy()}>
    <Icon name="copy" size={14} /><span aria-live="polite">{feedback?.label ?? '复制'}</span>
  </button>
}

export function MessageRow({ message, quoted, roster, directory, history, onForward, onQuote }: MessageHandlers & {
  message: DisplayMessage; quoted?: DisplayMessage; roster: Member[]; directory: Map<string, Member>; history: boolean
}) {
  const stamp = formatTime(message.at)
  const timestamp = stamp ? <time dateTime={message.at ?? undefined}>{stamp}</time>
    : history && message.timeLabel && <span className="message-time-label">{message.timeLabel}</span>
  const [expanded, setExpanded] = useState(false)
  const replyId = useId()
  if (message.role === 'system') return <div className="system-line">
    <span>{message.text}{timestamp}</span>
  </div>

  const suggestionIds = message.role === 'member' && onForward
    ? new Set(Array.from(message.text.matchAll(/(?:^|[^A-Za-z0-9_@.%+\-])@([a-z0-9-]+)/gi), match => match[1])) : new Set<string>()
  const suggestions = roster.filter(member => member.available && member.id !== message.member?.id && suggestionIds.has(member.id))
  const destination = message.routed?.map(id => memberName(directory.get(id), id)).join('、')
  const foldable = history && message.role === 'member' &&
    (message.text.length > 4000 || message.text.split(/\r\n?|\n/, 41).length > 40)
  const collapsed = foldable && !expanded

  return <article className={`message message-${message.role}`} data-vendor={message.member?.vendor ?? message.vendor}>
    {message.role === 'member' && <Avatar id={message.member?.id ?? message.memberId} accountKind={message.member?.accountKind} vendor={message.member?.vendor} src={message.member?.avatar} />}
    <div className="message-content">
      <div className="message-byline">
        <strong>{message.member?.displayName || message.from || memberName(message.member) || (history && message.role === 'member' ? '回复' : '你')}</strong>
        {message.role === 'member' && <AccountBadge kind={message.member?.accountKind} />}
        {message.role === 'member' && <DegradedBadge degraded={message.member?.degraded} />}
        {message.roomRole && <span className="message-role">{message.roomRole}</span>}
        {message.guest && <span className="guest-badge">客串</span>}
        {message.to && <span className="message-to">→ {message.to}</span>}
        {timestamp}
        <div className="message-actions">
          <CopyMessage text={message.text} />
          {message.role === 'member' && onQuote && <button className="quiet-button" onClick={() => onQuote(message)}><Icon name="reply" size={15} />引用</button>}
          {suggestions.map(member => <button className="quiet-button" key={member.id} onClick={() => onForward?.(member.id, message)}>转派给 {memberName(member)}<AccountBadge kind={member.accountKind} /></button>)}
        </div>
      </div>
      <div className="message-body">
        {quoted && <div className="message-reference"><Icon name="reply" size={15} /><span>{quoted.text}</span></div>}
        {message.role === 'user' && !history ? <div className="plain-message">{message.text}</div>
          : <div id={replyId} className={collapsed ? 'message-preview' : undefined} inert={collapsed}>
            <Markdown text={message.text} />
          </div>}
        {foldable && <button type="button" className="quiet-button message-expand"
          aria-controls={replyId} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? '收起' : '展开全文'}
        </button>}
        {!!message.reads?.length && <Receipts reads={message.reads} directory={directory} />}
      </div>
      {destination && <div className="message-destination">派给 {destination}</div>}
      {message.partial && <div className="message-destination">部分回复</div>}
    </div>
  </article>
}
