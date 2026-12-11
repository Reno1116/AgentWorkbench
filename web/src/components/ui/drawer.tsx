import { useEffect, useLayoutEffect, useRef, type ComponentPropsWithoutRef } from 'react'
import { cn } from '@/lib/cn'

export function Drawer({ open, onDismiss, side = 'right', className, children, ...props }: ComponentPropsWithoutRef<'aside'> & {
  open: boolean; onDismiss: () => void; side?: 'left' | 'right'
}) {
  const ref = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    const drawer = ref.current
    if (!open || !drawer) return
    const trigger = document.activeElement
    const initial = drawer.querySelector<HTMLElement>('[data-drawer-focus]') ?? drawer
    initial.focus({ preventScroll: true })
    return () => {
      if (trigger instanceof HTMLElement && trigger.isConnected
        && (drawer.contains(document.activeElement) || document.activeElement === document.body)) {
        trigger.focus({ preventScroll: true })
      }
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    function onKey(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('dialog[open]')) return
      event.preventDefault()
      onDismiss()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onDismiss])

  return <aside {...props} ref={ref} tabIndex={-1} data-open={open} data-side={side} inert={!open} aria-hidden={!open}
    className={cn('wb-drawer absolute inset-y-0 z-20 flex max-w-[calc(100vw_-_32px)] flex-col overflow-hidden border-line text-t1 shadow-[inset_0_1px_0_var(--color-line-hi)]',
      side === 'right' ? 'right-0 w-[320px] border-l bg-raised' : 'left-0 w-[260px] border-r bg-sidebar', className)}>{children}</aside>
}
