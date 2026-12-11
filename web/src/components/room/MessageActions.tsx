import { useEffect, useState } from 'react'
import type { Member } from '../../types'
import { AccountBadge, memberName } from '../Identity'
import { Icon } from '../Icon'
import type { DisplayMessage, MessageHandlers } from './MessageRow'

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

export function MessageActions({ variant, message, suggestions, onQuote, onForward }: MessageHandlers & {
  variant: 'byline' | 'footer'; message: DisplayMessage; suggestions: Member[]
}) {
  return <div className={variant === 'byline' ? 'message-actions' : 'message-actions-footer'}>
    <CopyMessage text={message.text} />
    {message.role === 'member' && onQuote && <button type="button" className="quiet-button" onClick={() => onQuote(message)}><Icon name="reply" size={15} />引用</button>}
    {suggestions.map(member => <button type="button" className="quiet-button" key={member.id} onClick={() => onForward?.(member.id, message)}>转派给 {memberName(member)}<AccountBadge kind={member.accountKind} /></button>)}
  </div>
}
