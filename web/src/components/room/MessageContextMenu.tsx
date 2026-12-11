import { useLayoutEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { clampToViewport } from '../../lib/message-menu'
import type { DisplayMessage, MessageHandlers } from './MessageRow'

export type MessageMenuRequest = {
  target: DisplayMessage
  row: HTMLElement
  x: number
  y: number
  selectedText: string
  selectionInMessage: boolean
}

export function MessageContextMenu({ request, onQuote, onCopy, onClose }: Pick<MessageHandlers, 'onQuote'> & {
  request: MessageMenuRequest
  onCopy: (text: string) => void
  onClose: () => void
}) {
  const menu = useRef<HTMLDivElement>(null)
  const { target, selectedText, selectionInMessage } = request
  const quote = target.role === 'member' ? onQuote : undefined

  useLayoutEffect(() => {
    const element = menu.current
    if (!element) return
    const viewport = window.visualViewport
    const width = viewport?.width ?? window.innerWidth
    const height = viewport?.height ?? window.innerHeight
    const left = viewport?.offsetLeft ?? 0
    const top = viewport?.offsetTop ?? 0
    const padding = 8
    element.style.maxWidth = `${Math.max(width / 2, width - 2 * padding)}px`
    element.style.maxHeight = `${Math.max(height / 2, height - 2 * padding)}px`
    const bounds = element.getBoundingClientRect()
    const position = clampToViewport(request.x - left, request.y - top, bounds.width, bounds.height, width, height, padding)
    element.style.left = `${position.x + left}px`
    element.style.top = `${position.y + top}px`
    element.style.visibility = 'visible'
    element.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus({ preventScroll: true })

    function close() {
      if (element?.contains(document.activeElement)) request.row.focus({ preventScroll: true })
      onClose()
    }
    function outside(event: PointerEvent) {
      if (event.button === 2 || (event.button === 0 && event.ctrlKey)) return
      if (!(event.target instanceof Node) || !element?.contains(event.target)) close()
    }
    function scroll(event: Event) {
      if (event.target instanceof Node && element?.contains(event.target)) return
      close()
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      request.row.focus({ preventScroll: true })
      onClose()
    }
    function nativeContextMenu(event: MouseEvent) {
      if (!event.defaultPrevented) close()
    }
    window.addEventListener('pointerdown', outside, true)
    window.addEventListener('keydown', escape, true)
    window.addEventListener('scroll', scroll, true)
    window.addEventListener('resize', close)
    window.addEventListener('blur', close)
    window.addEventListener('contextmenu', nativeContextMenu)
    viewport?.addEventListener('resize', close)
    viewport?.addEventListener('scroll', close)
    return () => {
      window.removeEventListener('pointerdown', outside, true)
      window.removeEventListener('keydown', escape, true)
      window.removeEventListener('scroll', scroll, true)
      window.removeEventListener('resize', close)
      window.removeEventListener('blur', close)
      window.removeEventListener('contextmenu', nativeContextMenu)
      viewport?.removeEventListener('resize', close)
      viewport?.removeEventListener('scroll', close)
    }
  }, [onClose, request])

  function run(action: () => void) {
    request.row.focus({ preventScroll: true })
    onClose()
    action()
  }

  return createPortal(
    <div ref={menu} className="context-menu" role="menu" aria-label="消息操作"
      onContextMenu={event => {
        event.preventDefault()
        request.row.focus({ preventScroll: true })
        onClose()
      }}
      onKeyDown={event => {
        if (event.key === 'Tab') {
          request.row.focus({ preventScroll: true })
          onClose()
          return
        }
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
        event.preventDefault()
        const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
        const current = items.indexOf(document.activeElement as HTMLButtonElement)
        const next = event.key === 'ArrowDown' ? current + 1 : current < 0 ? items.length - 1 : current - 1
        items[(next + items.length) % items.length]?.focus()
      }}>
      {selectedText && <>
        <button type="button" className="context-menu__item" role="menuitem" tabIndex={-1}
          onClick={() => run(() => onCopy(selectedText))}>复制选中内容</button>
        {quote && selectionInMessage && <button type="button" className="context-menu__item" role="menuitem" tabIndex={-1}
          onClick={() => run(() => quote(target, selectedText))}>引用选中内容</button>}
        <div className="context-menu__separator" role="separator" />
      </>}
      {quote && <button type="button" className="context-menu__item" role="menuitem" tabIndex={-1}
        onClick={() => run(() => quote(target))}>引用整条消息</button>}
      <button type="button" className="context-menu__item" role="menuitem" tabIndex={-1}
        onClick={() => run(() => onCopy(target.text))}>复制全文</button>
    </div>,
    document.body,
  )
}
