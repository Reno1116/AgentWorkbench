// 适用场景：显示简短的状态文字，按需加色点或浅底。
// 禁止用途：把胶囊当作按钮、筛选项或仅凭颜色传达状态。
import { cva } from 'class-variance-authority'
import type { ReactNode } from 'react'
import { cn } from '@/lib/cn'

type StatusPillProps = {
  tone?: 'neutral' | 'ok' | 'warn' | 'danger' | 'info'
  surface?: 'soft' | 'plain'
  dot?: boolean
  className?: string
  children: ReactNode
}

const statusPillVariants = cva('inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 tabular-nums', {
  variants: {
    tone: { neutral: 'text-t2', ok: 'text-ok', warn: 'text-warn', danger: 'text-danger', info: 'text-info' },
    surface: { soft: '', plain: '' },
  },
  compoundVariants: [
    { surface: 'soft', tone: 'neutral', className: 'bg-hover' },
    { surface: 'soft', tone: 'ok', className: 'bg-ok-soft' },
    { surface: 'soft', tone: 'warn', className: 'bg-warn-soft' },
    { surface: 'soft', tone: 'danger', className: 'bg-danger-soft' },
    { surface: 'soft', tone: 'info', className: 'bg-info-soft' },
  ],
  defaultVariants: { tone: 'neutral', surface: 'soft' },
})

export function StatusPill({ tone, surface, dot = true, className, children }: StatusPillProps) {
  return <span className={`text-caption ${cn(statusPillVariants({ tone, surface }), className)}`}>
    {dot && <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-current" />}
    {children}
  </span>
}
