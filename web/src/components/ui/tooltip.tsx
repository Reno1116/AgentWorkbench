import * as TooltipPrimitive from '@radix-ui/react-tooltip'
import type { ComponentProps } from 'react'
import { cn } from '@/lib/cn'

export const TooltipProvider = TooltipPrimitive.Provider
export const Tooltip = TooltipPrimitive.Root
export const TooltipTrigger = TooltipPrimitive.Trigger

export function TooltipContent({ className, sideOffset = 4, ...props }: ComponentProps<typeof TooltipPrimitive.Content>) {
  return <TooltipPrimitive.Portal>
    <TooltipPrimitive.Content sideOffset={sideOffset}
      className={cn('z-40 rounded-sm border border-line bg-raised px-2 py-1 wb-caption text-t1 shadow-[inset_0_1px_0_var(--color-line-hi)]', className)} {...props} />
  </TooltipPrimitive.Portal>
}
