import { forwardRef, type ComponentPropsWithoutRef } from 'react'
import { cn } from '@/lib/cn'

export const Input = forwardRef<HTMLInputElement, ComponentPropsWithoutRef<'input'>>(function Input({ className, ...props }, ref) {
  return <input ref={ref} className={cn('h-8 w-full min-w-0 rounded-md border border-line bg-sunken px-2 wb-body text-t1 placeholder:text-t3 disabled:opacity-50', className)} {...props} />
})
