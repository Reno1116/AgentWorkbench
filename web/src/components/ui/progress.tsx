import type { ComponentProps } from 'react'
import { cn } from '@/lib/cn'

export function Progress({ className, max = 100, ...props }: ComponentProps<'progress'>) {
  return <progress max={max} className={cn('wb-progress block h-1 w-full overflow-hidden rounded-full bg-hover', className)} {...props} />
}
