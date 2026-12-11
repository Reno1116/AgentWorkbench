import { useLayoutEffect, useRef, type ComponentPropsWithoutRef } from 'react'
import { cn } from '@/lib/cn'

const dialogWidths = {
  sm: 'w-(--size-dialog-sm)',
  md: 'w-(--size-dialog-md)',
  lg: 'w-(--size-dialog-lg)',
}

export function Dialog({ label, onDismiss, returnFocus, size = 'md', className, ...props }: Omit<ComponentPropsWithoutRef<'dialog'>, 'open' | 'onClose' | 'onCancel'> & {
  label: string; onDismiss: () => void; returnFocus?: HTMLElement | null; size?: keyof typeof dialogWidths
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    const trigger = returnFocus ?? document.activeElement
    dialog.showModal()
    return () => {
      dialog.close()
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true })
    }
  }, [returnFocus])

  return <dialog {...props} ref={ref} aria-label={label} onClose={() => { if (ref.current && !ref.current.open) onDismiss() }}
    onCancel={event => { event.preventDefault(); onDismiss() }}
    className={cn('fixed inset-0 m-auto max-h-[calc(100dvh-32px)] max-w-[calc(100%_-_32px)] overflow-auto rounded-lg border border-line bg-raised text-t1 shadow-(--shadow-dialog) backdrop:bg-black/50', dialogWidths[size], className)} />
}

export function DialogHeader({ className, ...props }: ComponentPropsWithoutRef<'header'>) {
  return <header className={cn('border-b border-line px-(--space-4) py-(--space-3) text-title-lg', className)} {...props} />
}

export function DialogBody({ className, ...props }: ComponentPropsWithoutRef<'div'>) {
  return <div className={cn('p-(--space-4) text-body', className)} {...props} />
}

export function DialogFooter({ className, ...props }: ComponentPropsWithoutRef<'footer'>) {
  return <footer className={cn('flex flex-wrap justify-end gap-(--space-2) border-t border-line px-(--space-4) py-(--space-3)', className)} {...props} />
}
