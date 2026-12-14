// 适用场景：面板内可独立展开、收起的内容分组。
// 禁止用途：手风琴导航、分步表单或替代弹窗。
import { useId, useState, type ReactNode } from 'react'
import { ChevronRight } from 'lucide-react'
import { cn } from '@/lib/cn'
import { Card } from './card'

type CollapsibleCardProps = {
  title: ReactNode
  summary?: ReactNode
  action?: ReactNode
  defaultOpen?: boolean
  open?: boolean
  onOpenChange?: (open: boolean) => void
  storageKey?: string
  keepMounted?: boolean
  className?: string
  contentClassName?: string
  id?: string
  children: ReactNode
}

function readCardOpen(key: string, fallback: boolean) {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(`wb.card.${key}`) ?? 'null')
    return typeof value === 'boolean' ? value : fallback
  } catch { return fallback }
}

export function writeCardOpen(key: string, open: boolean) {
  try { localStorage.setItem(`wb.card.${key}`, JSON.stringify(open)) }
  catch { /* 存储不可用时仍允许在当前页面切换。 */ }
}

export function CollapsibleCard({
  title, summary, action, defaultOpen = true, open, onOpenChange, storageKey,
  keepMounted = false, className, contentClassName, id, children,
}: CollapsibleCardProps) {
  const generatedId = useId()
  const base = id ?? generatedId
  const triggerId = `${base}-trigger`
  const panelId = `${base}-panel`
  const [localOpen, setLocalOpen] = useState(() =>
    open ?? (storageKey ? readCardOpen(storageKey, defaultOpen) : defaultOpen))
  const isOpen = open ?? localOpen
  const mounted = isOpen || keepMounted

  function toggle() {
    const next = !isOpen
    if (open === undefined) setLocalOpen(next)
    if (storageKey) writeCardOpen(storageKey, next)
    onOpenChange?.(next)
  }

  return <Card id={id} className={cn('p-0', className)}>
    <header className="flex items-center gap-2 px-3 py-2">
      <button type="button" id={triggerId} aria-expanded={isOpen}
        aria-controls={mounted ? panelId : undefined} onClick={toggle}
        className="flex min-w-0 items-center gap-1 rounded-sm wb-body font-medium hover:text-accent">
        <ChevronRight aria-hidden="true" className={cn('size-4 shrink-0', isOpen && 'rotate-90')} />
        <span className="truncate">{title}</span>
      </button>
      {!isOpen && summary != null && <span className="truncate wb-caption text-t2">{summary}</span>}
      {action != null && <div className="ml-auto shrink-0">{action}</div>}
    </header>
    {mounted && <div id={panelId} role="region" aria-labelledby={triggerId} hidden={!isOpen}
      className={cn('border-t border-line p-3', contentClassName)}>
      {children}
    </div>}
  </Card>
}
