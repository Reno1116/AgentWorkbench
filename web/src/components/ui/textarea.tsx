import { forwardRef, type ComponentPropsWithoutRef } from 'react'
import { cn } from '@/lib/cn'

export const Textarea = forwardRef<HTMLTextAreaElement, ComponentPropsWithoutRef<'textarea'>>(function Textarea({ className, ...props }, ref) {
  return <textarea ref={ref} className={cn('min-h-8 w-full min-w-0 resize-y rounded-md border border-line bg-sunken px-2 py-1 wb-body text-t1 placeholder:text-t3 disabled:opacity-50', className)} {...props} />
})
