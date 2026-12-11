import { cva, type VariantProps } from 'class-variance-authority'
import type { ComponentProps } from 'react'
import { cn } from '@/lib/cn'

const badgeVariants = cva('inline-flex items-center rounded-sm bg-hover px-1 wb-caption tabular-nums', {
  variants: { variant: { neutral: 'text-t2', ok: 'text-ok', warn: 'text-warn', danger: 'text-danger', info: 'text-info' } },
  defaultVariants: { variant: 'neutral' },
})

export function Badge({ className, variant, ...props }: ComponentProps<'span'> & VariantProps<typeof badgeVariants>) {
  return <span className={cn(badgeVariants({ variant }), className)} {...props} />
}
