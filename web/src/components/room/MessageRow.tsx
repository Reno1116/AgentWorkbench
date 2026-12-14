import { useId, useLayoutEffect, useRef, useState, type MouseEvent } from 'react'
import type { ChatMessage, GalaxUpgrade, Member, MemberTombstone, MessageRead } from '../../types'
import { formatCount, formatTime } from '../../lib/format'
import { AccountBadge, Avatar, DegradedBadge, memberName } from '../Identity'
import { FileText, Markdown } from '../Markdown'
import { Icon } from '../Icon'
import { Badge } from '../ui/badge'
import { MessageActions } from './MessageActions'
import { GalaxArtifactCard } from './GalaxArtifactCard'
import type { MessageMenuRequest } from './MessageContextMenu'
import { CompletedSteps } from './RunActivity'

export type DisplayMessage = Pick<ChatMessage, 'id' | 'role' | 'text' | 'readOnly' | 'replyTo' | 'routed' | 'partial' | 'reads' | 'guest' | 'memberId' | 'galax' | 'attachments'> & {
  steps?: ChatMessage['steps']
  at: string | null; kind?: string; from?: string; to?: string; member?: Member
  round?: number; timeLabel?: string; vendor?: string; roomRole?: string
  authorLabel?: string; memberRemoved?: boolean
}

export type MessageHandlers = {
  onUpgrade?: GalaxUpgrade
  onQuote?: (message: DisplayMessage, snippet?: string) => void
  onForward?: (memberId: string, message: DisplayMessage) => void
}

function Receipts({ reads, directory, tombstones }: {
  reads: MessageRead[]; directory: Map<string, Member>; tombstones?: Record<string, MemberTombstone>
}) {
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
        <span>{memberName(directory.get(memberId), tombstones?.[memberId]?.label ?? memberId)} <AccountBadge kind={directory.get(memberId)?.accountKind} /> · {state === 'silent' ? '已阅未回复' : '已阅'}</span>
      </li>)}
    </ul>
  </div>
}

export function MessageRow({ message, quoted, roster, directory, tombstones, history, onForward, onQuote, onOpenMenu, onUpgrade }: MessageHandlers & {
  message: DisplayMessage; quoted?: DisplayMessage; roster: Member[]; directory: Map<string, Member>; history: boolean
  onOpenMenu?: (request: MessageMenuRequest) => void
  tombstones?: Record<string, MemberTombstone>
}) {
  const stamp = formatTime(message.at)
  const timestamp = stamp ? <time dateTime={message.at ?? undefined}>{stamp}</time>
    : history && message.timeLabel && <span className="message-time-label">{message.timeLabel}</span>
  const [expanded, setExpanded] = useState(false)
  const replyId = useId()
  function openMenu(event: MouseEvent<HTMLElement>) {
    if (!onOpenMenu || event.defaultPrevented || !(event.target instanceof Element)) return
    if (event.target.closest('input, textarea, [contenteditable], [data-aw-file], .run-trace')) return

    const selection = window.getSelection()
    const rawSelection = selection?.toString() ?? ''
    const selectedText = rawSelection.trim() ? rawSelection : ''
    if (!selectedText && event.target.closest('a[href]')) return

    const ancestor = selection?.rangeCount ? selection.getRangeAt(0).commonAncestorContainer : null
    const anchor = ancestor instanceof Element ? ancestor : ancestor?.parentElement
    const row = event.currentTarget
    event.preventDefault()
    onOpenMenu({
      target: message, row, x: event.clientX, y: event.clientY, selectedText,
      selectionInMessage: selection?.rangeCount === 1 && anchor?.closest('[data-message-id]') === row,
    })
  }

  const menuProps = {
    'data-message-id': message.id,
    tabIndex: onOpenMenu ? -1 : undefined,
    onContextMenu: onOpenMenu ? openMenu : undefined,
  }

  if (message.role === 'system') return <div className="system-line" {...menuProps}>
    <span><span className="markdown [font:inherit] [color:inherit]"><FileText text={message.text} /></span>{timestamp}</span>
  </div>

  const suggestionIds = message.role === 'member' && onForward
    ? new Set(Array.from(message.text.matchAll(/(?:^|[^A-Za-z0-9_@.%+\-])@([a-z0-9-]+)/gi), match => match[1])) : new Set<string>()
  const suggestions = roster.filter(member => member.available && member.id !== message.member?.id && suggestionIds.has(member.id))
  const actions = { message, suggestions, onQuote, onForward }
  const destination = message.routed?.map(id => memberName(directory.get(id), tombstones?.[id]?.label ?? id)).join('、')
  const foldable = history && message.role === 'member' &&
    (message.text.length > 4000 || message.text.split(/\r\n?|\n/, 41).length > 40)
  const collapsed = foldable && !expanded

  return <article {...menuProps} className={`message message-${message.role}`} data-vendor={message.member?.vendor ?? message.vendor}>
    {message.role === 'member' && <Avatar id={message.member?.id ?? message.memberId} accountKind={message.member?.accountKind} vendor={message.member?.vendor ?? message.vendor} src={message.member?.avatar} />}
    <div className="message-content">
      <div className="message-byline">
        <strong>{message.authorLabel || message.member?.displayName || message.from || memberName(message.member) || (history && message.role === 'member' ? '回复' : '你')}</strong>
        {message.role === 'member' && message.memberRemoved && <Badge className="shrink-0">已移除</Badge>}
        {message.role === 'member' && <AccountBadge kind={message.member?.accountKind} />}
        {message.role === 'member' && <DegradedBadge degraded={message.member?.degraded} />}
        {message.role === 'user' && message.readOnly && <Badge variant="info">只读</Badge>}
        {message.roomRole && <span className="message-role">{message.roomRole}</span>}
        {message.guest && <span className="guest-badge">客串</span>}
        {message.to && <span className="message-to">→ {message.to}</span>}
        {timestamp}
        <MessageActions variant="byline" {...actions} />
      </div>
      <div className="message-body">
        {!!message.steps?.length && <CompletedSteps steps={message.steps} />}
        {quoted && <div className="message-reference"><Icon name="reply" size={15} /><span>{quoted.text}</span></div>}
        {message.role === 'user' && !history ? <div className="plain-message markdown"><FileText text={message.text} /></div>
          : <div id={replyId} className={collapsed ? 'message-preview' : undefined} inert={collapsed}>
            <Markdown text={message.text} />
            {message.galax && (message.galax.artifacts.length > 0 || Boolean(message.galax.remoteAssetId)) && <GalaxArtifactCard result={message.galax} onUpgrade={onUpgrade} />}
          </div>}
        {!!message.attachments?.length && <div className="mt-2 grid w-fit grid-cols-2 gap-2">
          {message.attachments.map(image => <a key={image.id} href={image.url} target="_blank" rel="noopener" title={image.filename}>
            <img src={image.url} alt={image.filename} loading="lazy" className="aspect-square w-24 max-w-full rounded object-cover sm:w-32" />
          </a>)}
        </div>}
        {foldable && <button type="button" className="quiet-button message-expand"
          aria-controls={replyId} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? '收起' : '展开全文'}
        </button>}
        {!!message.reads?.length && <Receipts reads={message.reads} directory={directory} tombstones={tombstones} />}
      </div>
      {destination && <div className="message-destination">派给 {destination}</div>}
      {message.partial && <div className="message-destination">部分回复</div>}
      {message.role === 'member' && <MessageActions variant="footer" {...actions} />}
    </div>
  </article>
}
