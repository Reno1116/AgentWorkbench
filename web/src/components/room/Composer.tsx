import { Segmented } from '../ui/segmented'
import { Switch } from '../ui/switch'
/* Mention menu interaction adapted from Antumi v0.23.0 ChatMentionMenu, Apache-2.0. */
import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { AccountBadge, Avatar, memberName, statusText } from '../Identity'
import { Icon } from '../Icon'
import { Button } from '../ui/button'
import { formatCount } from '../../lib/format'
import type { Member, Room } from '../../types'

export type Quote = { id: string; text: string }

type Entry = { id: string; label: string; member?: Member; guest?: boolean }
type PermissionPatch = Pick<Room, 'allowMemberWrite' | 'approvalTier' | 'discussion'>

export function Composer({ text, setText, members, allMembers, recipient, running, runningMembers, reply, clearReply, send, error, sending, blocked, focusSignal, room, onUpdatePermissions }: {
  text: string; setText: (text: string) => void; members: Member[]; allMembers: Member[]; recipient: string; running: boolean
  runningMembers: Member[]
  room: Room; onUpdatePermissions: (patch: PermissionPatch) => Promise<void>
  reply?: Quote; clearReply: () => void
  send: () => void; error: string; sending: boolean; blocked: boolean; focusSignal: number
}) {
  const [pendingPermissions, setPendingPermissions] = useState<PermissionPatch>()
  const allowMemberWrite = pendingPermissions?.allowMemberWrite ?? room.allowMemberWrite ?? false
  const approvalTier = pendingPermissions?.approvalTier ?? room.approvalTier ?? 'auto'
  const discussion = pendingPermissions?.discussion ?? room.discussion ?? false
  const permissionsDisabled = room.archived || blocked || Boolean(pendingPermissions)
  async function changePermissions(patch: PermissionPatch) {
    if (permissionsDisabled) return
    setPendingPermissions(patch)
    try { await onUpdatePermissions(patch) }
    finally { setPendingPermissions(undefined) }
  }

  const area = useRef<HTMLTextAreaElement>(null)
  const menu = useRef<HTMLUListElement>(null)
  const listId = useId()
  const recipientId = useId()
  const sendLocked = blocked || sending || Boolean(pendingPermissions)
  const mentions = new Set(Array.from(text.matchAll(/(?:^|[^A-Za-z0-9_@.%+\-])@([\p{L}\p{N}_-]+)/gu), match => match[1]))
  const interjectHits = new Set(runningMembers.filter(member => mentions.has(member.id)).map(member => member.id))
  const runningLabel = runningMembers.map(member => `@${member.id}`).join('、')
  const [focus, setFocus] = useState(false)
  const [cursor, setCursor] = useState(0)
  const [activeIndex, setActiveIndex] = useState(0)
  const [dismissed, setDismissed] = useState('')
  const trigger = /(?:^|[^A-Za-z0-9_@.%+\-])@([^@\s]{0,48})$/u.exec(text.slice(0, cursor))
  const key = trigger ? `${cursor}:${trigger[1]}` : ''
  const placedKey = trigger && text[cursor] === ' ' ? `${cursor + 1}:${trigger[1]} ` : ''
  const entries: Entry[] = [
    { id: 'all', label: '所有可用房间成员' },
    ...members.map(member => ({ id: member.id, label: member.label, member })),
    ...allMembers.filter(member => member.available && !members.some(item => item.id === member.id))
      .map(member => ({ id: member.id, label: member.label, member, guest: true })),
  ]
  const search = trigger?.[1].toLowerCase() ?? ''
  const options = entries.filter(entry => [entry.id, entry.member?.displayName, /\s/u.test(search) ? undefined : entry.label]
    .some(value => value?.toLowerCase().includes(search)))
  const open = Boolean(focus && trigger && dismissed !== key && (!placedKey || dismissed !== placedKey) && (options.length || /^[a-z0-9-]*$/i.test(search)))
  const active = Math.min(activeIndex, Math.max(0, options.length - 1))

  useLayoutEffect(() => {
    const input = area.current
    if (!input) return
    const fit = () => {
      input.style.height = 'auto'
      input.style.height = Math.min(input.scrollHeight, 132) + 'px'
    }
    fit()
    const parent = input.parentElement
    if (!parent) return
    let width = parent.clientWidth
    const observer = new ResizeObserver(() => {
      if (parent.clientWidth === width) return
      width = parent.clientWidth
      fit()
    })
    observer.observe(parent)
    return () => observer.disconnect()
  }, [text])

  useEffect(() => {
    if (focusSignal) {
      area.current?.focus()
      area.current?.setSelectionRange(text.length, text.length)
      setCursor(text.length)
    }
    // The parent changes focusSignal only when inserting a quote or a suggested recipient.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusSignal])
  useEffect(() => {
    const list = menu.current
    const option = list?.children[active]
    if (open && list && option) {
      const viewport = list.getBoundingClientRect()
      const row = option.getBoundingClientRect()
      if (row.top < viewport.top) list.scrollTop += row.top - viewport.top
      if (row.bottom > viewport.bottom) list.scrollTop += row.bottom - viewport.bottom
    }
  }, [open, active])

  function place(next: string, at: number, dismissedKey = '') {
    setText(next)
    setCursor(at)
    setDismissed(dismissedKey)
    requestAnimationFrame(() => {
      area.current?.focus()
      area.current?.setSelectionRange(at, at)
    })
  }

  function pick(option: Entry) {
    if (!trigger || option.member?.available === false) return
    const start = cursor - trigger[1].length - 1
    const suffix = text.slice(cursor).replace(/^[a-z0-9-]*/i, '')
    const prefix = `${text.slice(0, start)}@${option.id} `
    place(prefix + suffix, prefix.length, `${prefix.length}:${option.id} `)
  }

  function insertMention() {
    if (open) { setDismissed(key); area.current?.focus(); return }
    const start = area.current?.selectionStart ?? text.length
    const end = area.current?.selectionEnd ?? start
    const prefix = text.slice(0, start)
    const insert = prefix && !/\s$/.test(prefix) ? ' @' : '@'
    setActiveIndex(0)
    place(prefix + insert + text.slice(end), prefix.length + insert.length)
  }

  function handleKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (open && event.key === 'Escape') {
      event.preventDefault()
      setDismissed(key)
      return
    }
    if (open && options.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault()
      setActiveIndex((active + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length)
      return
    }
    if (open && !event.shiftKey && (event.key === 'Enter' || (event.key === 'Tab' && options.length))) {
      event.preventDefault()
      if (options[active]) pick(options[active])
      return
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      if (text.trim() && !sendLocked) send()
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    if (text.trim() && !sendLocked) send()
  }

  return <div className="composer-dock"><div className="reading-width">
    {error && <p className="inline-error composer-error" role="alert">{error}</p>}
    <form className="composer" data-mode={interjectHits.size ? 'interject' : running ? 'side' : 'compose'} onSubmit={submit}>
      <div id={recipientId} className="composer-recipient">
        <span className="min-w-0 truncate" title={recipient}>默认收件人 <strong>{recipient}</strong></span>
        {runningLabel && <span className="min-w-0 truncate text-t2" title={runningLabel}>{runningLabel} 运行中</span>}
      </div>
      {running && <p className="composer-recipient">单独 @ 运行中成员可纠偏，@ 空闲成员可并行提问</p>}
      {reply && <div className="composer-quote"><Icon name="reply" size={15} /><span>{reply.text}</span>
        <button className="icon-button" type="button" onClick={clearReply} aria-label="取消引用"><Icon name="close" size={15} /></button>
      </div>}
      <textarea ref={area} value={text} onFocus={() => setFocus(true)} onBlur={() => setFocus(false)} onChange={event => {
        setText(event.target.value)
        setCursor(event.target.selectionStart)
        setActiveIndex(0)
        setDismissed('')
      }} onSelect={event => setCursor(event.currentTarget.selectionStart)} onKeyDown={handleKey} aria-label="消息"
        aria-autocomplete="list" aria-controls={open ? listId : undefined}
        aria-activedescendant={open && options.length ? `${listId}-${active}` : undefined}
        aria-describedby={recipientId} placeholder={running ? '写消息；默认发给总控，@ 成员点名或纠偏' : '写消息，或用 @ 点名'} rows={1} />
      <div className="composer-actions" style={{ flexWrap: 'wrap' }}>
        <button type="button" className="quiet-button mention-trigger" onMouseDown={event => event.preventDefault()} onClick={insertMention} aria-expanded={open} aria-controls={open ? listId : undefined}><span aria-hidden="true">@</span>点名</button>
        <span className="composer-keys"><kbd>Enter</kbd> 发送 <kbd>Shift + Enter</kbd> 换行</span>
        <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
          <div className="flex flex-wrap items-center justify-end gap-2 wb-caption text-t2">
            <label className="inline-flex items-center gap-1.5 whitespace-nowrap text-t1">
              <Switch checked={discussion} disabled={permissionsDisabled || running} aria-label="互相讨论"
                onCheckedChange={checked => void changePermissions({ discussion: checked })} />
              互相讨论
              <span className={discussion ? 'text-t2' : 'invisible'}>{room.discussionMaxRounds ?? 3}轮</span>
            </label>
            <label className="inline-flex items-center gap-1.5 whitespace-nowrap text-t1">
              <Switch checked={allowMemberWrite} disabled={permissionsDisabled} aria-label="允许改代码"
                onCheckedChange={checked => void changePermissions({ allowMemberWrite: checked })} />
              允许改代码
            </label>
            <Segmented label="审批模式" value={approvalTier} disabled={permissionsDisabled || !allowMemberWrite}
              options={[{ value: 'auto', label: '自动批准' }, { value: 'full', label: '完整权限' }]}
              onChange={tier => { if (tier !== approvalTier) void changePermissions({ approvalTier: tier }) }} />
          </div>
          <Button variant="primary" size="lg" className="send-button shrink-0" type="submit" disabled={sendLocked || !text.trim()}>
            {sending ? '发送中' : interjectHits.size ? '插话' : '发送'}<Icon name="send" size={15} />
          </Button>
        </div>
      </div>
      {open && <div className="chat-mention-menu" aria-label="点名建议">
        <div className="chat-mention-title">点名成员 <span>{formatCount(options.length)}</span></div>
        <ul className="chat-mention-results" id={listId} role="listbox" aria-label="成员" ref={menu}>
          {options.map((option, index) => <li key={option.id} id={`${listId}-${index}`} role="option" aria-selected={active === index}
            aria-disabled={option.member?.available === false || undefined} className="chat-mention-option"
            onMouseDown={event => event.preventDefault()} onMouseMove={event => {
              if (event.movementX !== 0 || event.movementY !== 0) setActiveIndex(index)
            }} onClick={() => pick(option)}>
            <Avatar id={option.id} accountKind={option.member?.accountKind} vendor={option.member?.vendor} src={option.member?.avatar} small />
            <span className="chat-mention-option-name">{option.member ? memberName(option.member) : option.label}<AccountBadge kind={option.member?.accountKind} />
              {option.guest && <span className="guest-badge">客串</span>}
            </span>
            <span className="chat-mention-option-description">@{option.id}{option.member?.available === false && ` · ${statusText[option.member.status]}`}</span>
          </li>)}
        </ul>
        {!options.length && <p className="chat-mention-empty">没有匹配的成员</p>}
        <div className="chat-mention-keys"><kbd>↑ ↓</kbd> 选择 <kbd>Enter / Tab</kbd> 确定 <kbd>Esc</kbd> 关闭</div>
      </div>}
    </form>
  </div></div>
}
