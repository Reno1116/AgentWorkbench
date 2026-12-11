import * as SwitchPrimitive from '@radix-ui/react-switch'
import type { ComponentProps } from 'react'
import { cn } from '@/lib/cn'

export function Switch({ className, ...props }: ComponentProps<typeof SwitchPrimitive.Root>) {
  return <SwitchPrimitive.Root className={cn('group inline-flex h-6 w-8 shrink-0 items-center rounded-sm disabled:opacity-50', className)} {...props}>
    <span className="flex h-4 w-full items-center rounded-full border border-line bg-sunken px-px group-data-[state=checked]:bg-accent">
      <SwitchPrimitive.Thumb className="size-3 rounded-full bg-t2 motion-safe:transition-transform data-[state=checked]:translate-x-4 data-[state=checked]:bg-win" />
    </span>
  </SwitchPrimitive.Root>
}
