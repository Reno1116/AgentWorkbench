import { Fragment, useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ChatMessage, HistoryRecord, Member, MemberTombstone, Room } from '../../types'
import { resolveMessageAuthor } from '../../lib/memberEligibility'
import { collapseDispatchLines } from '../../lib/message-filter'
import { Icon } from '../Icon'
import { Button } from '../ui/button'
import { MessageRow, type DisplayMessage, type MessageHandlers } from './MessageRow'
import { MessageContextMenu, type MessageMenuRequest } from './MessageContextMenu'
import type { ActivityFeed } from '../../lib/activity-feed'
import { ActiveRuns } from './RunActivity'

function MessageList({ messages, children, history = false, roster, directory, tombstones, onForward, onQuote, onUpgrade, activity }: MessageHandlers & {
  activity?: ActivityFeed
  messages: DisplayMessage[]; children?: ReactNode; history?: boolean; roster: Member[]; directory: Map<string, Member>
  tombstones?: Record<string, MemberTombstone>
}) {
  const list = useRef<HTMLDivElement>(null)
  const inner = useRef<HTMLDivElement>(null)
  const following = useRef(true)
  const [nearBottom, setNearBottom] = useState(true)
  const [menu, setMenu] = useState<MessageMenuRequest>()
  const [copyFeedback, setCopyFeedback] = useState('')
  const closeMenu = useCallback(() => setMenu(undefined), [])
  const byId = useMemo(() => new Map(messages.map(message => [message.id, message])), [messages])
  const visibleMessages = useMemo(() => collapseDispatchLines(messages), [messages])

  function openMenu(request: MessageMenuRequest) {
    if (menu) {
      menu.row.focus({ preventScroll: true })
      closeMenu()
      return
    }
    setMenu(request)
  }

  async function copy(text: string) {
    setCopyFeedback('')
    try {
      await navigator.clipboard.writeText(text)
      setCopyFeedback('已复制')
    } catch {
      setCopyFeedback('复制失败')
    }
  }

  function scrollToLatest() {
    following.current = true
    setNearBottom(true)
    const view = list.current
    if (view) view.scrollTop = view.scrollHeight
  }

  function updateFollowing(view: HTMLDivElement) {
    following.current = view.scrollHeight - view.clientHeight - view.scrollTop < 72
    setNearBottom(following.current)
  }

  useLayoutEffect(() => {
    if (history) return
    const follow = () => { if (following.current) scrollToLatest() }
    follow()
    // The viewport also resizes when the composer grows or a pending item appears.
    const observer = new ResizeObserver(follow)
    if (list.current) observer.observe(list.current)
    if (inner.current) observer.observe(inner.current)
    return () => observer.disconnect()
  }, [history])

  let previousRound: number | undefined
  return <div className="timeline-wrap">
    <div className="timeline" ref={list} onScroll={event => updateFollowing(event.currentTarget)}
      aria-label={history ? '历史消息' : '房间消息'} role={history ? 'region' : 'log'}>
      <div className="reading-width timeline-inner" ref={inner} onClickCapture={event => {
        // Expanding a long result is a deliberate pause to read it.
        if (event.target instanceof Element && event.target.closest('.run-trace > summary, .run-step summary')) {
          following.current = false
          requestAnimationFrame(() => { if (list.current) updateFollowing(list.current) })
        }
      }}>
        {children}
        {visibleMessages.map(message => {
          const round = history ? message.round : undefined
          const startsRound = round !== undefined && round !== previousRound
          if (round !== undefined) previousRound = round
          return <Fragment key={message.id}>
            {startsRound && <div className="system-line message-round" role="heading" aria-level={3}><span>第 {round} 轮</span></div>}
            <MessageRow message={message} roster={roster} directory={directory} tombstones={tombstones} history={history}
              quoted={message.role === 'user' && message.replyTo ? byId.get(message.replyTo) : undefined}
              onQuote={history ? undefined : onQuote} onForward={history ? undefined : onForward}
              onOpenMenu={history ? undefined : openMenu} onUpgrade={history ? undefined : onUpgrade} />
          </Fragment>
        })}
        {activity && <ActiveRuns feed={activity} directory={directory} />}
      </div>
    </div>
    {!history && <>
      <span className="sr-only" role="status">{copyFeedback}</span>
      {menu && <MessageContextMenu request={menu} onQuote={onQuote} onClose={closeMenu} onCopy={text => void copy(text)} />}
    </>}
    {!history && !nearBottom && <Button className="latest-button" onClick={scrollToLatest}><Icon name="chevron" size={15} />回到最新</Button>}
  </div>
}

export function RoomMessages({ messages, members, allMembers, chair, seats, tombstones, children, ...handlers }: MessageHandlers & {
  activity?: ActivityFeed
  messages: ChatMessage[]; members: Member[]; allMembers: Member[]; children?: ReactNode
  chair: Room['chair']; seats?: Room['roster']
  tombstones?: Record<string, MemberTombstone>
}) {
  const directory = useMemo(() => new Map([...allMembers, ...members].map(member => [member.id, member])), [allMembers, members])
  const display = useMemo(() => messages.map(message => {
    const member = message.memberId ? directory.get(message.memberId) : undefined
    const memberId = message.memberId
    const roomRole = message.role === 'member' && !message.guest && memberId
      ? memberId === chair ? '总控' : seats?.[memberId]?.tier === 2 ? '开发' : '策划'
      : undefined
    const { label: authorLabel, removed: memberRemoved } = resolveMessageAuthor(message, member, tombstones)
    return { ...message, member, roomRole, authorLabel, memberRemoved }
  }), [chair, directory, messages, seats, tombstones])
  return <MessageList messages={display} roster={members} directory={directory} tombstones={tombstones} {...handlers}>{children}</MessageList>
}

export function HistoryMessages({ record, members }: { record: HistoryRecord; members: Member[] }) {
  const directory = new Map(members.map(member => [member.id, member]))
  const vendor = record.worker?.toLowerCase().match(/^(claude|codex|deepseek|gemini|glm)(?:-|$)/)?.[1]
  return <MessageList history roster={members} directory={directory} messages={record.messages.map(message => ({
    ...message, role: message.kind === 'request' ? 'user' : message.kind === 'error' ? 'system' : 'member',
    member: message.kind === 'reply' && record.worker ? directory.get(record.worker) : undefined,
    vendor: message.kind === 'reply' ? vendor : undefined,
  }))} />
}
