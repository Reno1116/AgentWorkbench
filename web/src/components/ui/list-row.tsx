// 适用场景：展示或选择包含主副标题、图标和尾部信息的列表项。
// 禁止用途：整行可点击时，在行内嵌套任何交互控件。
import type { ReactNode } from 'react'
import { cn } from '@/lib/cn'

type ListRowProps = {
  leading?: ReactNode
  title: ReactNode
  subtitle?: ReactNode
  trailing?: ReactNode
  selected?: boolean
  disabled?: boolean
  density?: 'compact' | 'default'
  onClick?: () => void
  className?: string
  'aria-label'?: string
}

export function ListRow({
  leading, title, subtitle, trailing, selected, disabled, density = 'default',
  onClick, className, 'aria-label': ariaLabel,
}: ListRowProps) {
  const rowClassName = cn(
    'flex w-full min-w-0 items-center gap-2 rounded-sm px-2 py-1 text-left text-t1',
    density === 'compact' ? 'min-h-7' : 'min-h-8',
    selected ? 'bg-active' : !disabled && 'hover:bg-hover',
    disabled && 'opacity-50',
    className,
  )
  const content = <>
    {leading && <span className="shrink-0">{leading}</span>}
    <span className="flex min-w-0 flex-1 flex-col">
      <span className="truncate text-body">{title}</span>
      {subtitle && <span className="truncate text-caption text-t2">{subtitle}</span>}
    </span>
    {trailing && <span className="shrink-0">{trailing}</span>}
  </>

  if (onClick) {
    return <button type="button" className={rowClassName} onClick={onClick} disabled={disabled}
      aria-label={ariaLabel} aria-pressed={selected}>
      {content}
    </button>
  }

  return <div className={rowClassName} aria-label={ariaLabel} aria-disabled={disabled || undefined} data-selected={selected || undefined}>
    {content}
  </div>
}
