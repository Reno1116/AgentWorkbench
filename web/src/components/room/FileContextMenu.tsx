import { useLayoutEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { clampToViewport } from '../../lib/message-menu'
import type { FileTarget } from '../../types'

export type FileMenuRequest = { target: FileTarget; anchor: HTMLElement; x: number; y: number }
export type FileMenuAction = 'inspect' | 'open' | 'reveal' | 'copy-path' | 'copy-name'

const actions: { id: FileMenuAction; label: string }[] = [
  { id: 'inspect', label: '查看详情' },
  { id: 'open', label: '用默认应用打开' },
  { id: 'reveal', label: '打开所在路径' },
  { id: 'copy-path', label: '复制路径' },
  { id: 'copy-name', label: '复制文件名' },
]

export function FileContextMenu({ request, close, onAction }: {
  request: FileMenuRequest; close: () => void; onAction: (action: FileMenuAction) => void
}) {
  const menu = useRef<HTMLDivElement>(null)
  const restoreFocus = () => request.anchor.focus({ preventScroll: true })

  useLayoutEffect(() => {
    const element = menu.current
    if (!element) return
    const viewport = window.visualViewport
    const width = viewport?.width ?? window.innerWidth
    const height = viewport?.height ?? window.innerHeight
    const left = viewport?.offsetLeft ?? 0
    const top = viewport?.offsetTop ?? 0
    const padding = 8
    element.style.maxWidth = `${Math.max(0, width - padding * 2)}px`
    element.style.maxHeight = `${Math.max(0, height - padding * 2)}px`
    const bounds = element.getBoundingClientRect()
    const point = clampToViewport(request.x - left, request.y - top, bounds.width, bounds.height, width, height, padding)
    element.style.left = `${point.x + left}px`
    element.style.top = `${point.y + top}px`
    element.style.visibility = 'visible'
    element.querySelector('button')?.focus({ preventScroll: true })

    function outside(event: Event) {
      if (!(event.target instanceof Node) || !element?.contains(event.target)) close()
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      request.anchor.focus({ preventScroll: true })
      close()
    }
    window.addEventListener('pointerdown', outside, true)
    window.addEventListener('scroll', outside, true)
    window.addEventListener('keydown', escape, true)
    window.addEventListener('resize', close)
    window.addEventListener('blur', close)
    viewport?.addEventListener('resize', close)
    viewport?.addEventListener('scroll', close)
    return () => {
      window.removeEventListener('pointerdown', outside, true)
      window.removeEventListener('scroll', outside, true)
      window.removeEventListener('keydown', escape, true)
      window.removeEventListener('resize', close)
      window.removeEventListener('blur', close)
      viewport?.removeEventListener('resize', close)
      viewport?.removeEventListener('scroll', close)
    }
  }, [request, close])

  return createPortal(<div ref={menu} className="context-menu" role="menu" aria-label="文件操作"
    onContextMenu={event => { event.preventDefault(); event.stopPropagation(); restoreFocus(); close() }}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) close() }}
    onKeyDown={event => {
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
      event.preventDefault()
      const items = Array.from(event.currentTarget.querySelectorAll('button'))
      const step = event.key === 'ArrowDown' ? 1 : -1
      const index = items.indexOf(document.activeElement as HTMLButtonElement)
      items[(index + step + items.length) % items.length]?.focus()
    }}>
    {actions.map(({ id, label }) => <button key={id} type="button" role="menuitem" tabIndex={-1}
      className="context-menu__item" onClick={() => { restoreFocus(); close(); onAction(id) }}>{label}</button>)}
  </div>, document.body)
}
