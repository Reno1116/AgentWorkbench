// 适用场景：为单个表单控件配上标签、辅助操作和提示或错误。
// 禁止用途：整组表单控件的分区标题。
import type { ReactNode } from 'react'
import { cn } from '@/lib/cn'

type FieldProps = {
  label: ReactNode
  htmlFor?: string
  hint?: ReactNode
  error?: ReactNode
  required?: boolean
  action?: ReactNode
  className?: string
  children: ReactNode
}

export function Field({ label, htmlFor, hint, error, required, action, className, children }: FieldProps) {
  return <div className={cn('grid min-w-0 gap-1', className)}>
    <div className="flex items-center justify-between gap-2">
      <label htmlFor={htmlFor} className="min-w-0 text-body font-medium text-t1">
        {label}
        {required && <span className="ml-1 text-danger" aria-hidden="true">*</span>}
      </label>
      {action && <div className="shrink-0">{action}</div>}
    </div>
    {children}
    {error
      ? <div id={htmlFor && `${htmlFor}-error`} role="alert" className="text-caption text-danger">{error}</div>
      : hint && <div id={htmlFor && `${htmlFor}-hint`} className="text-caption text-t2">{hint}</div>}
  </div>
}
