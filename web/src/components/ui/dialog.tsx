import { useLayoutEffect, useRef, type ComponentPropsWithoutRef } from 'react'
import { cn } from '@/lib/cn'

export function Dialog({ label, onDismiss, returnFocus, className, ...props }: Omit<ComponentPropsWithoutRef<'dialog'>, 'open' | 'onClose' | 'onCancel'> & {
  label: string; onDismiss: () => void; returnFocus?: HTMLElement | null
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
    className={cn('fixed inset-0 m-auto max-h-[calc(100dvh-32px)] w-[508px] max-w-[calc(100%_-_32px)] overflow-auto rounded-[12px] border border-line bg-raised text-t1 shadow-[0_24px_64px_rgba(0,0,0,0.5)] backdrop:bg-black/50', className)} />
}
