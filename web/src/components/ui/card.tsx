import type { ComponentProps } from 'react'
import { cn } from '@/lib/cn'

export function Card({ className, ...props }: ComponentProps<'div'>) {
  return <div className={cn('min-w-0 rounded-lg border border-line bg-raised p-3 text-t1 shadow-[inset_0_1px_0_var(--color-line-hi)]', className)} {...props} />
}
