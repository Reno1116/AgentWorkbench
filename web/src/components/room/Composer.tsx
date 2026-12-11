import { Check, ChevronDown, ImagePlus, LoaderCircle, Shield, ShieldAlert } from 'lucide-react'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../ui/dropdown-menu'
import { GalaxTray, useGalaxTray } from './GalaxTray'
import { GalaxStudioDrawer } from '../panels/GalaxStudioDrawer'
import { Switch } from '../ui/switch'
/* Mention menu interaction adapted from Antumi v0.23.0 ChatMentionMenu, Apache-2.0. */
import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { AccountBadge, Avatar, memberName, statusText } from '../Identity'
import { Icon } from '../Icon'
import { Button } from '../ui/button'
import { formatCount } from '../../lib/format'
import { sendRoomMessage, uploadRoomImage } from '../../api'
import type { ApprovalTier, GalaxSendOptions, Member, Room } from '../../types'

export type Quote = { id: string; text: string }

type Entry = { id: string; label: string; member?: Member; guest?: boolean }
type PermissionPatch = Pick<Room, 'allowMemberWrite' | 'approvalTier' | 'discussion'>
type ImageDraft = { file: File; preview: string; status: 'uploading' | 'ready' | 'error'; id?: string }
const imageTypes = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

const APPROVAL_OPTIONS: { value: ApprovalTier; label: string; description: string; icon: typeof Shield }[] = [
  { value: 'auto', label: '自动批准', description: '安全操作自动放行，高风险写入或命令弹窗确认。', icon: Shield },
  { value: 'full', label: '完整权限', description: '自动批准所有工作区操作，仅保留硬安全红线。', icon: ShieldAlert },
]

export function Composer({ text, setText, members, allMembers, recipient, running, runningMembers, reply, clearReply, send, error, sending, blocked, focusSignal, room, token, onUpdatePermissions }: {
  text: string; setText: (text: string) => void; members: Member[]; allMembers: Member[]; recipient: string; running: boolean
  runningMembers: Member[]
  room: Room; token: string; onUpdatePermissions: (patch: PermissionPatch) => Promise<void>
  reply?: Quote; clearReply: () => void
  send: (options?: GalaxSendOptions) => Promise<boolean>; error: string; sending: boolean; blocked: boolean; focusSignal: number
}) {
  const [pendingPermissions, setPendingPermissions] = useState<PermissionPatch>()
  const approvalTier = pendingPermissions?.approvalTier ?? room.approvalTier ?? 'auto'
  const discussion = pendingPermissions?.discussion ?? room.discussion ?? false
  const currentApproval = APPROVAL_OPTIONS.find(option => option.value === approvalTier) ?? APPROVAL_OPTIONS[0]
  const ApprovalIcon = currentApproval.icon
  const permissionsDisabled = room.archived || blocked || Boolean(pendingPermissions)
  async function changePermissions(patch: PermissionPatch) {
    if (permissionsDisabled) return
    setPendingPermissions(patch)
    try { await onUpdatePermissions(patch) }
    finally { setPendingPermissions(undefined) }
  }

  const area = useRef<HTMLTextAreaElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const drafts = useRef<ImageDraft[]>([])
  const [images, setImages] = useState<ImageDraft[]>([])
  const [imageError, setImageError] = useState('')
  const submitting = useRef(false)
  useEffect(() => () => {
    for (const image of drafts.current) URL.revokeObjectURL(image.preview)
    drafts.current = []
  }, [])

  function updateImages(next: ImageDraft[]) {
    drafts.current = next
    setImages(next)
  }

  async function upload(draft: ImageDraft) {
    const update = (status: ImageDraft['status'], id?: string) => {
      if (drafts.current.some(image => image.preview === draft.preview)) {
        updateImages(drafts.current.map(image => image.preview === draft.preview ? { ...image, status, id } : image))
      }
    }
    update('uploading')
    try {
      const result = await uploadRoomImage(room.id, token, draft.file)
      update('ready', result.id)
    } catch { update('error') }
  }

  function addFiles(files: File[]) {
    if (!files.length || sending || blocked || submitting.current) return
    if (files.some(file => !imageTypes.includes(file.type))) return setImageError('请选择 PNG、JPEG、WebP 或 GIF 图片')
    if (files.some(file => file.size > 20 * 1024 * 1024)) return setImageError('单张图片最多 20 MB')
    if (drafts.current.length + files.length > 4) return setImageError('每条消息最多添加 4 张图片')
    setImageError('')
    const next = files.map(file => ({ file, preview: URL.createObjectURL(file), status: 'uploading' as const }))
    updateImages([...drafts.current, ...next])
    for (const draft of next) void upload(draft)
  }

  function removeImage(draft: ImageDraft) {
    URL.revokeObjectURL(draft.preview)
    updateImages(drafts.current.filter(image => image.preview !== draft.preview))
    setImageError('')
  }
  const menu = useRef<HTMLUListElement>(null)
  const listId = useId()
  const recipientId = useId()
  const [studioOpen, setStudioOpen] = useState(false)
  const [studioSending, setStudioSending] = useState(false)
  const sendLocked = blocked || sending || studioSending || Boolean(pendingPermissions) || images.some(image => image.status !== 'ready')
  const attachments = images.flatMap(image => image.id ? [image.id] : [])
  const mentions = new Set(Array.from(text.matchAll(/(?:^|[^A-Za-z0-9_@.%+\-])@([\p{L}\p{N}_-]+)/gu), match =>
    match[1] === 'codex' && !allMembers.some(member => member.id === 'codex') ? 'codex-me' : match[1]))
  const [tray, setTray, capabilities, catalogFailed] = useGalaxTray()
  const otherMentions = [...mentions].filter(id => id !== 'galax' && (id === 'all' ||
    members.some(member => member.id === id) || allMembers.some(member => member.id === id)))
  const defaultGalax = tray.enabled && !otherMentions.length
  async function sendCurrent(studio?: { text: string; options: GalaxSendOptions }) {
    if (sendLocked || submitting.current || drafts.current.some(image => !image.id)) return false
    const submitted = drafts.current
    const options: GalaxSendOptions = submitted.length ? { attachments: submitted.map(image => image.id!) } : {}
    if (studio) Object.assign(options, studio.options)
    else if (otherMentions.length && mentions.has('galax')) options.mentions = otherMentions
    else if (defaultGalax || (!otherMentions.length && mentions.has('galax'))) {
      const model = tray.model ?? capabilities?.tabs.find(tab => tab.key === tray.modality)?.defaultModel ?? undefined
      options.mentions = ['galax']
      const { modality, mode } = tray
      options.galax = { modality, mode: modality === 'image' || modality === 'video' ? mode : 'draft', model,
        ...(modality === 'assets' && { intent: 'upload' }) }
    }
    submitting.current = true
    if (studio) setStudioSending(true)
    try {
      const sent = studio ? await sendStudioMessage(studio.text, options) : await send(options)
      if (sent && options.attachments?.length && drafts.current === submitted) {
        for (const image of submitted) URL.revokeObjectURL(image.preview)
        updateImages([])
        setImageError('')
      }
      return sent
    } finally { submitting.current = false; if (studio) setStudioSending(false) }
  }
  async function sendStudioMessage(text: string, options: GalaxSendOptions) {
    const receipt = await sendRoomMessage(room.id, token, { ...options, text })
    if (receipt.route === 'interject') {
      if (receipt.outcome === 'rejected' || receipt.outcome === 'uncertain') throw new Error(receipt.message)
    } else if (!receipt.routed.includes('galax')) throw new Error('Galax 暂未接单')
    return true
  }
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
      if (text.trim() && !sendLocked) sendCurrent()
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    if (text.trim() && !sendLocked) sendCurrent()
  }

  return <div className="composer-dock"><div className="reading-width">
    {error && <p className="inline-error composer-error" role="alert">{error}</p>}
    <form className="composer" data-mode={interjectHits.size ? 'interject' : running ? 'side' : 'compose'} onSubmit={submit}
      onDragOver={event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault() }}
      onDrop={event => {
        if (!event.dataTransfer.files.length) return
        event.preventDefault()
        addFiles(Array.from(event.dataTransfer.files))
      }}>
      <div id={recipientId} className="composer-recipient">
        <span className="min-w-0 truncate" title={defaultGalax ? 'galax' : recipient}>默认收件人 <strong>{defaultGalax ? 'galax' : recipient}</strong></span>
        {runningLabel && <span className="min-w-0 truncate text-t2" title={runningLabel}>{runningLabel} 运行中</span>}
      </div>
      {running && <p className="composer-recipient">单独 @ 运行中成员可纠偏，@ 空闲成员可并行提问</p>}
      {reply && <div className="composer-quote"><Icon name="reply" size={15} /><span>{reply.text}</span>
        <button className="icon-button" type="button" onClick={clearReply} aria-label="取消引用"><Icon name="close" size={15} /></button>
      </div>}
      <textarea ref={area} value={text} onFocus={() => setFocus(true)} onBlur={() => setFocus(false)}
        onPaste={event => {
          const files = Array.from(event.clipboardData.files)
          if (!files.length) return
          event.preventDefault()
          addFiles(files)
        }} onChange={event => {
        setText(event.target.value)
        setCursor(event.target.selectionStart)
        setActiveIndex(0)
        setDismissed('')
      }} onSelect={event => setCursor(event.currentTarget.selectionStart)} onKeyDown={handleKey} aria-label="消息"
        aria-autocomplete="list" aria-controls={open ? listId : undefined}
        aria-activedescendant={open && options.length ? `${listId}-${active}` : undefined}
        aria-describedby={recipientId} placeholder={defaultGalax ? '写消息，直接发给 Galax' : running ? '写消息；默认发给总控，@ 成员点名或纠偏' : '写消息，或用 @ 点名'} rows={1} />
      {!!images.length && <div className="flex flex-wrap gap-2 px-2 py-1" aria-label="图片附件">
        {images.map(image => <div key={image.preview} className="relative h-16 w-16" title={image.file.name}>
          <img src={image.preview} alt={image.file.name} className="h-full w-full rounded object-cover" />
          {image.status === 'uploading' && <span className="absolute inset-0 grid place-items-center rounded bg-black/50 text-white" role="status" aria-label="上传中">
            <LoaderCircle size={18} className="animate-spin" />
          </span>}
          {image.status === 'error' && <Button type="button" variant="ghost" size="sm" className="absolute inset-x-0 bottom-0 h-5 rounded bg-sunken/85 px-1 text-xs text-t1 hover:bg-sunken"
            disabled={sending || blocked} onClick={() => void upload(image)}>重试</Button>}
          <Button type="button" variant="ghost" size="icon" className="absolute right-0 top-0 size-5 rounded bg-sunken/85 text-t1 hover:bg-sunken" disabled={sending}
            aria-label={`移除 ${image.file.name}`} onClick={() => removeImage(image)}>×</Button>
        </div>)}
      </div>}
      {(imageError || images.some(image => image.status === 'error')) && <p className="px-2 wb-caption text-t2" role="status">
        {imageError || '图片暂未上传，请重试或移除后再发送'}
      </p>}
      <div className="composer-actions" style={{ flexWrap: 'wrap' }}>
        <input ref={fileInput} type="file" hidden multiple accept={imageTypes.join(',')} onChange={event => {
          addFiles(Array.from(event.currentTarget.files ?? []))
          event.currentTarget.value = ''
        }} />
        <Button type="button" variant="ghost" size="sm" className="mention-trigger" disabled={sending || blocked} onClick={() => fileInput.current?.click()}>
          <ImagePlus size={15} aria-hidden="true" />图片
        </Button>
        <GalaxTray value={tray} onChange={setTray} capabilities={capabilities} failed={catalogFailed} onOpenStudio={() => setStudioOpen(true)} />
        <Button variant="ghost" size="sm" className="quiet-button mention-trigger" onMouseDown={event => event.preventDefault()} onClick={insertMention} aria-expanded={open} aria-controls={open ? listId : undefined}><span aria-hidden="true">@</span>点名</Button>
        <span className="composer-keys"><kbd>Enter</kbd> 发送 <kbd>Shift + Enter</kbd> 换行</span>
        <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
          <div className="flex flex-wrap items-center justify-end gap-2 wb-caption text-t2">
            <label className="inline-flex items-center gap-1.5 whitespace-nowrap text-t1">
              <Switch checked={discussion} disabled={permissionsDisabled || running} aria-label="互相讨论"
                onCheckedChange={checked => void changePermissions({ discussion: checked })} />
              互相讨论
              <span className={discussion ? 'text-t2' : 'invisible'}>{room.discussionMaxRounds ?? 3}轮</span>
            </label>
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="sm" disabled={permissionsDisabled} aria-label={`审批权限，当前${currentApproval.label}`}
                  className="inline-flex h-7 items-center gap-1.5 rounded-sm px-2 wb-caption text-t1 transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent-hi disabled:pointer-events-none disabled:opacity-50">
                  <ApprovalIcon size={14} strokeWidth={1.6} className={approvalTier === 'full' ? 'text-warn' : 'text-t2'} />
                  <span>{currentApproval.label}</span>
                  <ChevronDown size={13} strokeWidth={1.6} className="text-t2" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent side="top" align="end" sideOffset={8} className="w-72 p-1.5">
                <div className="px-2 py-1 wb-caption font-medium text-t2">审批权限</div>
                {APPROVAL_OPTIONS.map(option => {
                  const OptionIcon = option.icon
                  const selected = option.value === approvalTier
                  return <DropdownMenuItem key={option.value} role="menuitemradio" aria-checked={selected}
                    className="items-start gap-2.5 rounded-sm px-2 py-2"
                    onSelect={() => {
                      if (option.value !== approvalTier || room.allowMemberWrite !== true) {
                        void changePermissions({ allowMemberWrite: true, approvalTier: option.value })
                      }
                    }}>
                    <OptionIcon size={16} strokeWidth={1.6} className={`mt-0.5 shrink-0 ${option.value === 'full' ? 'text-warn' : 'text-t2'}`} />
                    <div className="min-w-0 flex-1">
                      <div className="wb-body font-medium text-t1">{option.label}</div>
                      <div className="wb-caption text-t2">{option.description}</div>
                    </div>
                    <Check size={15} strokeWidth={1.75} className={`mt-0.5 shrink-0 text-accent ${selected ? 'opacity-100' : 'opacity-0'}`} />
                  </DropdownMenuItem>
                })}
              </DropdownMenuContent>
            </DropdownMenu>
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
            {!!images.length && option.member?.supportsVision === false && <span className="wb-caption text-t2">看不到图，仅文本</span>}
          </li>)}
        </ul>
        {!options.length && <p className="chat-mention-empty">没有匹配的成员</p>}
        <div className="chat-mention-keys"><kbd>↑ ↓</kbd> 选择 <kbd>Enter / Tab</kbd> 确定 <kbd>Esc</kbd> 关闭</div>
      </div>}
    </form>
    {studioOpen && <GalaxStudioDrawer open={studioOpen} onOpenChange={setStudioOpen} initial={tray} capabilities={capabilities}
      room={room} attachments={attachments} blocked={sendLocked} send={(text, options) => sendCurrent({ text, options })} />}
  </div></div>
}
