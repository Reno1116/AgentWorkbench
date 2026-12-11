// 适用场景：为相关设置提供统一标题与单层分隔的设置行。
// 禁止用途：把独立卡片或普通内容列表拼成设置区。
import type { ReactNode } from 'react'
import { cn } from '@/lib/cn'

type SettingsSectionProps = {
  title: ReactNode
  description?: ReactNode
  action?: ReactNode
  className?: string
  children: ReactNode
}

type SettingsRowProps = {
  title: ReactNode
  description?: ReactNode
  control?: ReactNode
  className?: string
  children?: ReactNode
}

export function SettingsSection({ title, description, action, className, children }: SettingsSectionProps) {
  return <section className={cn('grid min-w-0 gap-2', className)}>
    <header className="flex items-start justify-between gap-2">
      <div className="min-w-0">
        <div className="text-title-md text-t1">{title}</div>
        {description && <div className="text-caption text-t2">{description}</div>}
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </header>
    <div className="divide-y divide-line rounded-lg border border-line bg-raised">{children}</div>
  </section>
}

export function SettingsRow({ title, description, control, className, children }: SettingsRowProps) {
  return <div className={cn('grid min-w-0 gap-2 px-3 py-2', className)}>
    <div className="flex items-center justify-between gap-2">
      <div className="min-w-0">
        <div className="text-body text-t1">{title}</div>
        {description && <div className="text-caption text-t2">{description}</div>}
      </div>
      {control && <div className="shrink-0">{control}</div>}
    </div>
    {children}
  </div>
}
