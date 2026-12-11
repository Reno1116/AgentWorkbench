import * as Menu from '@radix-ui/react-dropdown-menu'
import { Check } from 'lucide-react'
import type { ComponentProps } from 'react'
import { cn } from '@/lib/cn'

export const DropdownMenu = Menu.Root
export const DropdownMenuTrigger = Menu.Trigger
export const DropdownMenuRadioGroup = Menu.RadioGroup

export function DropdownMenuContent({ className, sideOffset = 4, ...props }: ComponentProps<typeof Menu.Content>) {
  return <Menu.Portal>
    <Menu.Content sideOffset={sideOffset}
      className={cn('z-40 min-w-32 max-w-[calc(100vw_-_32px)] max-h-[var(--radix-dropdown-menu-content-available-height)] overflow-auto rounded-md border border-line bg-raised p-1 wb-body text-t1 shadow-[inset_0_1px_0_var(--color-line-hi),0_8px_24px_rgba(0,0,0,0.35)]', className)} {...props} />
  </Menu.Portal>
}

const itemStyle = 'flex min-h-7 cursor-default select-none items-center gap-2 rounded-sm px-2 outline-none data-highlighted:bg-hover data-disabled:opacity-50'

export function DropdownMenuItem({ className, ...props }: ComponentProps<typeof Menu.Item>) {
  return <Menu.Item className={cn(itemStyle, className)} {...props} />
}

export function DropdownMenuRadioItem({ className, children, ...props }: ComponentProps<typeof Menu.RadioItem>) {
  return <Menu.RadioItem className={cn(itemStyle, 'relative pl-7', className)} {...props}>
    <Menu.ItemIndicator className="absolute left-2 text-accent"><Check size={15} strokeWidth={1.5} /></Menu.ItemIndicator>
    {children}
  </Menu.RadioItem>
}
