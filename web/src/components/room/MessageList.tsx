import { Fragment, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ChatMessage, HistoryRecord, Member, Room } from '../../types'
import { collapseDispatchLines } from '../../lib/message-filter'
import { Icon } from '../Icon'
import { Button } from '../ui/button'
import { MessageRow, type DisplayMessage, type MessageHandlers } from './MessageRow'

function MessageList({ messages, children, history = false, roster, directory, onForward, onQuote }: MessageHandlers & {
  messages: DisplayMessage[]; children?: ReactNode; history?: boolean; roster: Member[]; directory: Map<string, Member>
}) {
  const list = useRef<HTMLDivElement>(null)
  const inner = useRef<HTMLDivElement>(null)
  const following = useRef(true)
  const [nearBottom, setNearBottom] = useState(true)
  const byId = useMemo(() => new Map(messages.map(message => [message.id, message])), [messages])
  const visibleMessages = useMemo(() => collapseDispatchLines(messages), [messages])

  function scrollToLatest() {
    const view = list.current
    if (view) view.scrollTop = view.scrollHeight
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
    <div className="timeline" ref={list} onScroll={event => {
      const view = event.currentTarget
      following.current = view.scrollHeight - view.clientHeight - view.scrollTop < 72
      setNearBottom(following.current)
    }} aria-label={history ? '历史消息' : '房间消息'} role={history ? 'region' : 'log'}>
      <div className="reading-width timeline-inner" ref={inner}>
        {children}
        {visibleMessages.map(message => {
          const round = history ? message.round : undefined
          const startsRound = round !== undefined && round !== previousRound
          if (round !== undefined) previousRound = round
          return <Fragment key={message.id}>
            {startsRound && <div className="system-line message-round" role="heading" aria-level={3}><span>第 {round} 轮</span></div>}
            <MessageRow message={message} roster={roster} directory={directory} history={history}
              quoted={message.role === 'user' && message.replyTo ? byId.get(message.replyTo) : undefined}
              onQuote={onQuote} onForward={onForward} />
          </Fragment>
        })}
      </div>
    </div>
    {!history && !nearBottom && <Button className="latest-button" onClick={scrollToLatest}><Icon name="chevron" size={15} />回到最新</Button>}
  </div>
}

export function RoomMessages({ messages, members, allMembers, chair, seats, children, ...handlers }: MessageHandlers & {
  messages: ChatMessage[]; members: Member[]; allMembers: Member[]; children?: ReactNode
  chair: Room['chair']; seats?: Room['roster']
}) {
  const directory = useMemo(() => new Map([...allMembers, ...members].map(member => [member.id, member])), [allMembers, members])
  const display = useMemo(() => messages.map(message => {
    const member = message.memberId ? directory.get(message.memberId) : undefined
    const memberId = message.memberId
    const roomRole = message.role === 'member' && !message.guest && memberId
      ? memberId === chair ? '总控' : seats?.[memberId]?.tier === 2 ? '开发' : '策划'
      : undefined
    return { ...message, member, roomRole, from: message.role === 'member' && !member ? memberId : undefined }
  }), [chair, directory, messages, seats])
  return <MessageList messages={display} roster={members} directory={directory} {...handlers}>{children}</MessageList>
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
